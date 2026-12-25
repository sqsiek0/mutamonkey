import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { compileFunction } from "node:vm";
import { InputError } from "./errors.ts";
import { toProjectPath } from "./project-path.ts";

export type JungleLiteral = {
  readonly value: string;
  readonly source?: string;
  readonly location?: JungleLocation;
};

type Qualifier = Readonly<Record<string, unknown>>;

type Reader = {
  process_jungles(files: string[], options: { sdkPath: string; connectIQPath: string }): Promise<{
    state: Record<string, unknown>;
    devices: Record<string, unknown>;
  }>;
  resolve_node_by_path(state: Record<string, unknown>, names: string[]): unknown;
  resolve_node(state: Record<string, unknown>, node: unknown): unknown;
  readManifest(path: string): Promise<{ body: Error | { children(name: string): { length(): number } } }>;
  manifestProducts(manifest: Awaited<ReturnType<Reader["readManifest"]>>): string[];
  manifestBarrels(manifest: Awaited<ReturnType<Reader["readManifest"]>>): string[];
};

export async function readEffectiveJungle(
  jungleFile: string,
  sdk: string,
  device: string,
  locateManifest: (literal: JungleLiteral) => Promise<string>,
): Promise<{
  readonly jungles: readonly string[];
  readonly sourcePath: readonly JungleLiteral[];
  readonly resourcePath: readonly JungleLiteral[];
  readonly excludeAnnotations: readonly string[];
}> {
  const root = dirname(jungleFile);
  const sdksDir = dirname(sdk);
  const connectIQPath = dirname(sdksDir);
  if (basename(sdksDir) !== "Sdks") {
    throw new InputError(
      `${sdk}: the SDK must be at <ConnectIQ>/Sdks/<sdk>, because device definitions are read from there (<ConnectIQ>/Devices)`,
    );
  }
  const devicesDir = join(connectIQPath, "Devices");
  if (!(await stat(devicesDir).catch(() => null))?.isDirectory()) {
    throw new InputError(`${devicesDir}: no device definitions. Install devices in the SDK Manager.`);
  }

  const reader = await loadReader(root);
  const jungles = [jungleFile];
  const barrelsJungle = join(root, "barrels.jungle");
  if ((await stat(barrelsJungle).catch(() => null))?.isFile()) jungles.push(barrelsJungle);

  try {
    const { state, devices } = await reader.process_jungles(jungles, { sdkPath: sdk, connectIQPath });
    state["square_watch"] = state["rectangle_watch"];
    const manifestNode = reader.resolve_node(state, reader.resolve_node_by_path(state, ["project", "manifest"]));
    const [manifestLiteral, ...otherManifests] = literalList(manifestNode, "project.manifest");
    if (manifestLiteral === undefined || otherManifests.length > 0) {
      throw new InputError(`monkey.jungle: reading the Jungle did not yield one application manifest`);
    }
    const manifest = await reader.readManifest(await locateManifest(manifestLiteral));
    if (manifest.body instanceof Error) throw manifest.body;
    if (reader.manifestBarrels(manifest).length > 0 || manifest.body.children("iq:barrel").length() > 0) {
      throw new InputError("monkey.jungle: the project uses barrels, which are not supported yet");
    }

    const targets = reader.manifestProducts(manifest).flatMap((product) => {
      const node = state[product];
      if (!isRecord(node)) return [];
      return Array.isArray(node["products"]) ? node["products"].filter((p): p is string => typeof p === "string") : [product];
    }).filter((product) => Object.hasOwn(devices, product));
    const matches = targets.filter((target) => target === device);
    if (matches.length === 0) {
      throw new InputError(
        `monkey.jungle: no target for device "${device}". ` +
          `Targets from the manifest and installed device definitions: ${targets.length > 0 ? targets.join(", ") : "none"}.`,
      );
    }
    if (matches.length > 1) {
      throw new InputError(`monkey.jungle: device "${device}" has ${matches.length} targets in the Jungle, so the scope is ambiguous`);
    }

    const qualifier = reader.resolve_node(state, state[device]);
    if (!isRecord(qualifier)) throw new InputError(`monkey.jungle: target "${device}" has no source qualifier`);
    const barrelPath = qualifier["barrelPath"];
    if ((Array.isArray(barrelPath) && barrelPath.length > 0) || isRecord(qualifier["barrelMap"])) {
      throw new InputError("monkey.jungle: the project uses barrels, which are not supported yet");
    }
    const languages = qualifier["lang"];
    return {
      jungles,
      sourcePath: literalList(qualifier["sourcePath"], "sourcePath"),
      resourcePath: [
        ...literalList(qualifier["resourcePath"], "resourcePath"),
        ...literalList(qualifier["personality"], "personality").filter((entry) => entry.source !== undefined || !entry.value.startsWith("/")),
        ...Object.entries(isRecord(languages) ? languages : {}).flatMap(([language, entries]) => literalList(entries, `lang.${language}`)),
      ],
      excludeAnnotations: [...new Set(literalList(qualifier["excludeAnnotations"], "excludeAnnotations").map((entry) => entry.value))],
    };
  } catch (error) {
    if (error instanceof InputError) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new InputError(`monkey.jungle: reading the Jungle failed: ${reason}`);
  }
}

function isRecord(value: unknown): value is Qualifier {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function literalList(value: unknown, field: string): readonly JungleLiteral[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`field ${field} is not a list of literals`);
  return value.flatMap((entry: unknown): readonly JungleLiteral[] => {
    if (isRecord(entry) && entry["type"] === "SubList") return literalList(entry["values"], field);
    if (!isRecord(entry) || entry["type"] !== "Literal" || typeof entry["value"] !== "string") {
      throw new Error(`field ${field} has an unresolved value`);
    }
    return [entry as JungleLiteral];
  });
}

// Keep the pinned grammar, default qualifiers and inheritance. The private module stops before the
// optimizer's path normalization, filesystem filtering, and resource-driven annotation exclusions.
async function loadReader(root: string): Promise<Reader> {
  const require = createRequire(import.meta.url);
  const bundle = require.resolve("@markw65/monkeyc-optimizer/chunk-7XIZ2GZT.js");
  let source = await readFile(bundle, "utf8");
  for (const [before, after] of JUNGLE_READER_EDITS) {
    if (source.indexOf(before) === -1 || source.indexOf(before) !== source.lastIndexOf(before)) {
      throw new Error("The pinned monkeyc-optimizer Jungle reader has changed");
    }
    source = source.replace(before, () => after);
  }
  const module = { exports: {} as { init_optimizer: () => void; jungleReader: Reader } };
  compileFunction(
    source + "\nmodule.exports.jungleReader = { process_jungles, resolve_node_by_path, resolve_node, readManifest, manifestProducts, manifestBarrels };",
    ["module", "require", "inspectJungle", "expandCompound"],
    { filename: bundle },
  )(module, createRequire(bundle), (text: string, assignments: readonly Assignment[]) => validateJungle(root, text, assignments), expandCompound);
  module.exports.init_optimizer();
  return module.exports.jungleReader;
}

type Compound = Extract<Value, { type: "Compound" }>;

// Each part is a list of alternatives. Keep unresolved qualified references while evaluating locals.
function expandCompound(compound: Compound, parts: readonly (readonly Value[])[]): Value[] {
  const combinations = parts.reduce<Value[][]>(
    (prefixes, values) => prefixes.flatMap((prefix) => values.map((value) => [...prefix, value])),
    [[]],
  );
  return combinations.map((values) => {
    if (values.every((value) => value.type === "Literal")) {
      return { ...compound, type: "Literal", value: values.map((value) => value.value).join("") };
    }
    return { ...compound, values };
  });
}

// The hooks are specific to @markw65/monkeyc-optimizer 1.2.7.
const JUNGLE_READER_EDITS = [
  [String.raw`var peg$r4 = /^[*.-\/:]/;`, String.raw`var peg$r4 = /^[*.-\/:~]/;`],
  ["return { ...node, source: location().source };", "const loc = location(); return { ...node, source: loc.source, location: loc };"],
  [
    'return tail.length ? { type: "Compound", values: [head, ...tail] } : head;',
    'return tail.length ? wrap2({ type: "Compound", values: [head, ...tail] }) : head;',
  ],
  [
    "          peg$parse__();\n          peg$savedPos = s0;\n          s0 = peg$f0(s1, s2);",
    `          const valueEnd = peg$computeLocation(peg$currPos, peg$currPos).start;
          peg$parse__();
          peg$savedPos = s0;
          s0 = { ...peg$f0(s1, s2), valueEnd };`,
  ],
  ["return evaluate_locals(assignments);", "inspectJungle(source.toString(), assignments); return evaluate_locals(assignments);"],
  [
    `          process_list(null, v.values);
          if (v.values.every((s) => s.type === "Literal")) {
            values[i] = {
              type: "Literal",
              value: v.values.map((s) => s.type === "Literal" ? s.value : "").join("")
            };
          }`,
    `          const parts = v.values.map((part) => {
            const alternatives = [part];
            process_list(null, alternatives);
            return alternatives;
          });
          values.splice(i, 1, ...expandCompound(v, parts));`,
  ],
  [
    `      const rep = resolve_node_list(state, v.values);
      if (!Array.isArray(rep)) {
        throw new Error("Failed to resolve a compound node");
      }
      if (rep.every(
        (v2) => typeof v2 === "string" || v2.type === "Literal"
      )) {
        list[i] = {
          type: "Literal",
          value: rep.map(
            (v2) => typeof v2 === "string" ? v2 : v2.type === "Literal" ? v2.value : ""
          ).join("")
        };
      } else {
        v.values = rep;
      }`,
    `      const parts = v.values.map((part) => resolve_node_list(state, [part]));
      if (parts.some((part) => !part.length || part.some((item) => item.type !== "Literal"))) {
        throw new Error("Unresolved part of a compound Jungle value");
      }
      list.splice(i, 1, ...expandCompound(v, parts));`,
  ],
] as const;

type JunglePosition = { readonly line: number; readonly offset: number };
type JungleLocation = { readonly source: string; readonly start: JunglePosition; readonly end: JunglePosition };
type Assignment = {
  readonly names: readonly string[];
  readonly values: readonly Value[];
  readonly location: JungleLocation;
  readonly valueEnd: JunglePosition;
};
type Value = { readonly location: JungleLocation } & (
  | { readonly type: "Literal"; readonly value: string }
  | { readonly type: "QualifiedName"; readonly names: readonly string[] }
  | { readonly type: "Compound"; readonly values: readonly Value[] }
  | { readonly type: "SubList"; readonly values: readonly Value[] }
);

function validateJungle(root: string, text: string, assignments: readonly Assignment[]): void {
  for (const [index, assignment] of assignments.entries()) {
    const target = assignment.names.join(".");
    if (target.endsWith(".sourceExcludes")) {
      throw new InputError(
        `${jungleLine(root, assignment.location)}: property "${target}" does not exist in the Jungle language; the SDK compiler rejects this file with a syntax error. ` +
          "To keep a file from being compiled, leave it out of sourcePath.",
      );
    }
    const tail = text.slice(assignment.valueEnd.offset, assignment.location.end.offset);
    if (index + 1 < assignments.length && /^[ \t]*#/.test(tail)) {
      throw new InputError(
        `${jungleLine(root, assignment.location, assignment.valueEnd.line)}: the SDK compiler rejects an inline comment after a value when another assignment follows.`,
      );
    }
    rejectStarShapes(root, text, assignment.values);
  }
}

// The Jungle parser in the SDK compiler accepts `*` only at the start of the last path segment that has a directory
// before it (`source/*.mc`, `.\**.mc`, `../**App.mc`): one or two, with a literal suffix without `*`. A star with no
// directory before it (`*.mc`, `**App.mc`, `*debug`) and any other shape in any assignment, also in another device's
// qualifier, in a variable or in quotes, is a syntax error of the whole file. Check the spelling before resolving values.
function rejectStarShapes(root: string, text: string, values: readonly Value[]): void {
  for (const value of values) {
    if (value.type === "SubList") {
      rejectStarShapes(root, text, value.values);
      continue;
    }
    const location = value.location;
    const spelling = text.slice(location.start.offset, location.end.offset).replace(/^"(.*)"$/, "$1");
    if (compilerAcceptsStars(spelling)) continue;
    throw new InputError(
      `${jungleLine(root, location)}: pattern "${spelling}" is not compatible with the SDK compiler: * may only stand at the start of ` +
        "the last segment (* or **), after a directory (e.g. source/*.mc or .\\**.mc), followed by a literal suffix without *. " +
        "The compiler rejects such a Jungle file with a syntax error.",
    );
  }
}

export function jungleLine(root: string, location: JungleLocation, line = location.start.line): string {
  return `${toProjectPath(root, location.source) ?? location.source}:${line}`;
}

export function compilerAcceptsStars(value: string): boolean {
  const segments = value.split(/[\\/]/);
  const last = segments.at(-1) ?? "";
  if (!last.includes("*")) return segments.every((segment) => !segment.includes("*"));
  const directories = segments.slice(0, -1);
  return directories.some((segment) => segment !== "") && directories.every((segment) => !segment.includes("*")) && /^\*{1,2}[^*]+$/.test(last);
}
