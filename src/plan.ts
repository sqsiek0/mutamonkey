import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { classifySources } from "./classify-sources.ts";
import { createRunDir, INPUT_DIR, MANIFEST_FILE, writeInputImage, type InputManifest } from "./input-image.ts";
import type { StudySettings } from "./invocation.ts";
import { readJungleSources } from "./jungle-adapter.ts";
import { catalogueFor, type CatalogueRule } from "./mutation/catalogue.ts";
import { planMutants } from "./mutation/planner.ts";
import {
  applyLimit,
  countMutants,
  SELECTION_ORDER,
  silence,
  type EquivalenceReport,
  type ExclusionReport,
  type PlanCounts,
  type PlannedMutant,
  type PlanWarning,
} from "./mutation/selection.ts";
import { sha256 } from "./mutation/source-text.ts";
import { readSdkVersion } from "./sdk-identity.ts";
import { isMutable, type ProjectSources, type SourceFile } from "./project-sources.ts";
import { configIdentity, type StudyIdentity } from "./study-identity.ts";

export const PLAN_SCHEMA_VERSION = 1;
const PLAN_FILE = "plan.json";

export type ProjectRead = {
  readonly runDir: string;
  // Project root with symbolic links resolved; source paths are relative to it.
  readonly root: string;
  readonly sources: ProjectSources;
  readonly manifest: InputManifest;
  readonly sdkVersion: string;
};

// Content of plan.json and of `plan --json` output: selected files, the active catalogue with version and hash, input and
// config identity, unique mutants with their disposition (Pending, Ignored, NotRun(limit)) and silencing entries with their effect.
export type MutationPlan = {
  readonly planSchemaVersion: typeof PLAN_SCHEMA_VERSION;
  readonly runDir: string;
  readonly device: string;
  // SDK version from the installation; part of the config identity.
  readonly sdkVersion: string;
  readonly jungleFile: string;
  readonly files: readonly SourceFile[];
  readonly excludeAnnotations: readonly string[];
  readonly buildSupport: readonly string[];
  readonly catalogue: {
    readonly version: string;
    readonly sha256: string;
    readonly rules: readonly CatalogueRule[];
  };
  readonly input: { readonly manifestSha256: string };
  // Values for `equivalent` entries. identity.input is input.manifestSha256.
  readonly identity: StudyIdentity;
  readonly limit: number | null;
  readonly selectionOrder: typeof SELECTION_ORDER;
  readonly counts: PlanCounts;
  readonly exclusions: readonly ExclusionReport[];
  readonly equivalences: readonly EquivalenceReport[];
  readonly warnings: readonly PlanWarning[];
  readonly mutants: readonly PlannedMutant[];
};

// Reads the project and builds the input image. The only writes go to a new run directory under --out.
// The image covers every file active in the build, tests included, because a mutant is built together with them.
export async function readProject(study: StudySettings): Promise<ProjectRead> {
  const jungle = await readJungleSources({ project: study.project, device: study.device, sdk: study.sdk, out: study.out });
  const sdkVersion = await readSdkVersion(study.sdk);
  const sources = classifySources(jungle, {
    device: study.device,
    testSources: study.tests.sources,
    testHelpers: study.tests.helpers,
    scope: study.scope,
    exclude: study.exclude,
  });
  const runDir = await createRunDir(study.out, new Date());
  const manifest = await writeInputImage(jungle.root, runDir, {
    sources: sources.files.map((file) => file.path),
    buildSupport: sources.buildSupport,
    links: sources.buildLinks,
    directories: sources.buildDirectories,
  });
  return { runDir, root: jungle.root, sources, manifest, sdkVersion };
}

// Planner pipeline from C5: active sources and file exclusions (readProject), candidate generation and deduplication
// (planMutants), silencing and equivalence (silence), limit (applyLimit). Shared by `plan` and `run`.
export async function buildPlan(study: StudySettings, read: ProjectRead): Promise<MutationPlan> {
  const catalogue = catalogueFor(study);
  const found = await planMutants(join(read.runDir, INPUT_DIR), read.sources, read.manifest, catalogue.rules);
  const manifestSha256 = sha256(await readFile(join(read.runDir, INPUT_DIR, MANIFEST_FILE)));
  const identity: StudyIdentity = { input: manifestSha256, config: configIdentity(study, read.sdkVersion) };
  const silenced = silence(found, { rules: catalogue.rules, exclude: study.exclude, equivalent: study.equivalent, identity, files: read.sources.files });
  const mutants = applyLimit(silenced.mutants, study.limit);
  return {
    planSchemaVersion: PLAN_SCHEMA_VERSION,
    runDir: read.runDir,
    device: read.sources.device,
    sdkVersion: read.sdkVersion,
    jungleFile: read.sources.jungleFile,
    files: read.sources.files,
    excludeAnnotations: read.sources.excludeAnnotations,
    buildSupport: read.sources.buildSupport,
    catalogue,
    input: { manifestSha256 },
    identity,
    limit: study.limit,
    selectionOrder: SELECTION_ORDER,
    counts: countMutants(mutants),
    exclusions: silenced.exclusions,
    equivalences: silenced.equivalences,
    warnings: silenced.warnings,
    mutants,
  };
}

export async function writePlan(plan: MutationPlan): Promise<void> {
  await writeFile(join(plan.runDir, PLAN_FILE), `${JSON.stringify(plan, null, 2)}\n`);
}

export function renderWarnings(warnings: readonly PlanWarning[]): string {
  return warnings.map((warning) => `mutamonkey: warning: ${warning.message}\n`).join("");
}

export function renderOutDirWarning(outDir: string, sourcePathEntry: string | null): string {
  if (sourcePathEntry === null) return "";
  return (
    `mutamonkey: warning: output directory ${outDir} lies inside Jungle sourcePath "${sourcePathEntry}"; ` +
    "saved input copies (*.mc) may break regular SDK builds (Redefinition). Pass --out outside sourcePath.\n"
  );
}

// The `plan` command: input image, plan with silencing and limit, and plan.json in the run directory.
// Does not run the SDK. Warnings go to stderr,
// so that stdout with --json stays pure JSON.
export async function planCommand(study: StudySettings, json: boolean): Promise<{ stdout: string; stderr: string }> {
  const read = await readProject(study);
  const plan = await buildPlan(study, read);
  await writePlan(plan);
  const stderr = renderOutDirWarning(study.out, read.sources.outInSourcePath) + renderWarnings(plan.warnings);
  return { stdout: renderPlan(plan, read.manifest, json), stderr };
}

function renderPlan(plan: MutationPlan, manifest: InputManifest, json: boolean): string {
  if (json) return `${JSON.stringify(plan, null, 2)}\n`;

  const mutable = plan.files.filter(isMutable).length;
  const lines = [
    `Device: ${plan.device}`,
    `SDK: ${plan.sdkVersion}`,
    `Jungle: ${plan.jungleFile}`,
    `Run directory: ${plan.runDir}`,
    `Input image: ${INPUT_DIR}/ (${manifest.files.length} sources and ${manifest.buildSupport.length} build files` +
      `${manifest.links.length > 0 ? `, ${manifest.links.length} symbolic links` : ""}, ${INPUT_DIR}/${MANIFEST_FILE})`,
    `Files to mutate: ${mutable} of ${plan.files.length}`,
    ...plan.files.map(renderFile),
    `Annotations skipped by the build: ${plan.excludeAnnotations.length > 0 ? plan.excludeAnnotations.join(", ") : "none"}`,
    ...renderCatalogue(plan.catalogue),
    `Mutants: ${plan.mutants.length} unique`,
    renderCounts(plan),
    ...renderExclusions(plan),
    ...renderEquivalences(plan),
    `Input identity: ${plan.identity.input}`,
    `Config identity: ${plan.identity.config}`,
  ];
  return `${lines.join("\n")}\n`;
}

function renderCounts({ counts, limit }: MutationPlan): string {
  const limited = limit === null ? "" : `, over limit ${counts.notRun} (limit ${limit}, order: ascending ID)`;
  return `  found ${counts.found}, excluded ${counts.ignored}, selected ${counts.selected}${limited}`;
}

function renderExclusions(plan: MutationPlan): string[] {
  if (plan.exclusions.length === 0) return [];
  return [
    "Exclusions:",
    ...plan.exclusions.map((entry) => {
      const scope = isFileTarget(entry)
        ? `files (${entry.files.length}): ${entry.files.join(", ")}; no candidates`
        : `mutants covered: ${entry.matched}`;
      return `  exclude[${entry.index}] ${entry.target} "${entry.value}"; ${scope}; reason: ${entry.reason}${staleMark(plan, "exclude", entry.index)}`;
    }),
  ];
}

const isFileTarget = (entry: ExclusionReport): boolean => entry.target === "file" || entry.target === "folder";

function renderEquivalences(plan: MutationPlan): string[] {
  if (plan.equivalences.length === 0) return [];
  return [
    "Manual equivalence:",
    ...plan.equivalences.map(
      (entry) => `  equivalent[${entry.index}] ${entry.mutantId.slice(0, 12)}; reason: ${entry.reason}${staleMark(plan, "equivalent", entry.index)}`,
    ),
  ];
}

const staleMark = (plan: MutationPlan, list: PlanWarning["list"], index: number): string =>
  plan.warnings.some((warning) => warning.list === list && warning.index === index) ? "  [STALE]" : "";

function renderFile(file: SourceFile): string {
  return `  ${file.role.padEnd(15)} ${file.path}${file.role === "mutable" ? "" : `  (${file.reason})`}`;
}

// Groups in catalogue order, one line per group: the active rules stay readable in a terminal without 21 lines.
function renderCatalogue(catalogue: MutationPlan["catalogue"]): string[] {
  const groups = new Map<string, CatalogueRule[]>();
  for (const rule of catalogue.rules) groups.set(rule.group, [...(groups.get(rule.group) ?? []), rule]);
  return [
    `Mutation catalogue: ${catalogue.version}, hash ${catalogue.sha256.slice(0, 12)}, ${catalogue.rules.length} replacements`,
    ...[...groups].map(([group, rules]) => `  ${group}: ${rules.map((rule) => `${rule.original} → ${rule.replacement}`).join(", ")}`),
  ];
}
