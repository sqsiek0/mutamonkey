import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ExitCode } from "./exit-codes.ts";
import { INPUT_DIR } from "./input-image.ts";
import type { PreviewInvocation } from "./invocation.ts";
import { sha256 } from "./mutation/source-text.ts";
import type { PlannedMutant } from "./mutation/selection.ts";
import { buildPlan, readProject, renderOutDirWarning, renderWarnings, writePlan } from "./plan.ts";
import { inlineSource } from "./report/format.ts";
import { compileImage } from "./run/attempt.ts";
import type { CompileEvidence } from "./run/evidence.ts";
import type { Output } from "./run/screen.ts";
import { DEFAULT_TIMEOUTS_SECONDS } from "./timeouts.ts";
import { createToolchain } from "./toolchain/index.ts";

type Comparison = {
  readonly id: string;
  readonly evidence: string;
  readonly sha256: string | null;
  readonly identicalTo: string | null;
};

export type Preview = {
  readonly previewSchemaVersion: 1;
  readonly runDir: string;
  readonly baselineSha256: string;
  readonly comparisons: readonly Comparison[];
  readonly potentialTestRunsSaved: number;
};

// Keep one file per distinct program on disk until the end of this preview. A hash lookup
// only selects a candidate. The comparison includes every byte, including paths and signatures.
class Programs {
  readonly #seen = new Map<string, { id: string; path: string }>();
  readonly #scratch: string;

  constructor(scratch: string) {
    this.#scratch = scratch;
  }

  async compare(id: string, hash: string, path: string): Promise<string | null> {
    const first = this.#seen.get(hash);
    if (first !== undefined) {
      const current = await readFile(path);
      if (sha256(current) !== hash || !(await readFile(first.path)).equals(current)) {
        throw new Error("PRG bytes are inconsistent with the recorded hashes");
      }
      return first.id;
    }
    const saved = join(this.#scratch, id + ".prg");
    await rename(path, saved);
    this.#seen.set(hash, { id, path: saved });
    return null;
  }

  async baselineDifference(originalHash: string, repeatHash: string, path: string): Promise<string | null> {
    const original = await readFile(join(this.#scratch, "baseline.prg"));
    const repeat = await readFile(path);
    if (sha256(original) !== originalHash || sha256(repeat) !== repeatHash) return "baseline PRG changed after compilation";
    if (original.equals(repeat)) return null;
    const offset = original.findIndex((byte, i) => byte !== repeat[i]);
    return `baseline PRGs differ at byte offset ${offset < 0 ? original.length : offset} (${original.length} vs ${repeat.length} bytes)`;
  }
}

function rejected(compile: CompileEvidence): boolean {
  if (compile.kind !== "ran") return false;
  const { termination, exitCode, signal } = compile.process;
  return termination === "process-exit" && signal === null && exitCode !== null && exitCode !== 0 && compile.errorLines.length > 0;
}

export async function previewCommand(invocation: PreviewInvocation, output: Output, signal: AbortSignal): Promise<ExitCode> {
  const { study } = invocation;
  const read = await readProject(study);
  const plan = await buildPlan(study, read);
  await writePlan(plan);
  output.stderr(renderOutDirWarning(study.out, read.sources.outInSourcePath) + renderWarnings(plan.warnings));
  const selected = plan.mutants.filter((m) => m.disposition.state === "Pending");
  const toolchain = createToolchain(study.sdk);
  const scratch = join(read.runDir, "scratch");
  const dir = join(scratch, "work");
  const build = {
    device: study.device,
    signingKey: invocation.key,
    ...study.compile,
    timeoutsMs: { build: Math.round((invocation.buildSeconds ?? DEFAULT_TIMEOUTS_SECONDS.build) * 1000) },
  };
  const programs = new Programs(scratch);
  const comparisons: Comparison[] = [];
  let baselineSha256 = "";
  await mkdir(scratch);
  try {
    // Bookend all mutants with clean builds of the original. Publish nothing if they differ.
    for (const item of ["baseline", ...selected, "repeat"] as const) {
      if (signal.aborted) return ExitCode.Interrupted;
      const mutant = typeof item === "string" ? null : item;
      const label = typeof item === "string" ? item : item.dir;
      const evidence = `compiles/${label}`;
      const evidenceDir = join(read.runDir, evidence);
      if (!invocation.json) output.stderr(`Compiling ${label} (${comparisons.length}/${selected.length} mutants done)\n`);
      await mkdir(evidenceDir, { recursive: true });
      // Both input and generated source paths appear in the signed PRG. Reuse paths, never files.
      await rm(dir, { recursive: true, force: true });
      const { fresh, compile } = await compileImage(toolchain, {
        dir, inputDir: join(read.runDir, INPUT_DIR), manifest: read.manifest,
        jungleFile: plan.jungleFile, edit: mutant?.edit ?? null, build, signal,
      }, evidenceDir);
      if (signal.aborted) return ExitCode.Interrupted;
      if (mutant && rejected(compile)) {
        comparisons.push({ id: mutant.id, evidence, sha256: null, identicalTo: null });
        continue;
      }
      if (!fresh || fresh.compile.programBefore || fresh.program.size === 0) {
        output.stderr(`mutamonkey: no fresh PRG for ${label}, preview unavailable. See ${evidenceDir}\n`);
        return mutant ? ExitCode.Partial : ExitCode.Invalid;
      }
      const { sha256, path } = fresh.program;
      if (item === "repeat") {
        const difference = await programs.baselineDifference(baselineSha256, sha256, join(dir, path));
        if (difference !== null) {
          output.stderr(`mutamonkey: ${difference}, preview unavailable. See ${read.runDir}/compiles\n`);
          return ExitCode.Invalid;
        }
        continue;
      }
      const identicalTo = await programs.compare(mutant?.id ?? label, sha256, join(dir, path));
      if (item === "baseline") baselineSha256 = sha256;
      if (mutant) comparisons.push({ id: mutant.id, evidence, sha256, identicalTo });
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  if (signal.aborted) return ExitCode.Interrupted;
  const preview: Preview = {
    previewSchemaVersion: 1, runDir: read.runDir, baselineSha256, comparisons,
    potentialTestRunsSaved: comparisons.filter((entry) => entry.identicalTo !== null).length,
  };
  const json = JSON.stringify(preview, null, 2) + "\n";
  const file = join(read.runDir, "preview.json");
  await writeFile(file, json, { flag: "wx" });
  if (signal.aborted) {
    await rm(file);
    return ExitCode.Interrupted;
  }
  output.stdout(invocation.json ? json : renderPreview(preview, selected));
  return ExitCode.Complete;
}

function renderPreview(preview: Preview, selected: readonly PlannedMutant[]): string {
  const { comparisons, potentialTestRunsSaved } = preview;
  const names = new Map(selected.map((m) => [m.id, m.dir]));
  const lines = [
    "PRG preview only. No tests run, no verdicts or score.",
    `Run directory: ${preview.runDir}`,
    `Selected: ${selected.length}, rejected by compiler: ${comparisons.filter((c) => c.sha256 === null).length}`,
  ];
  for (const [i, mutant] of selected.entries()) {
    const result = comparisons[i];
    if (!result || (result.sha256 !== null && result.identicalTo === null)) continue;
    const { edit, location } = mutant;
    const match = result.identicalTo;
    const detail = match === null ? "rejected by compiler" : `identical PRG to ${names.get(match) ?? match}`;
    lines.push(`  ${mutant.dir} ${edit.path}:${location.line}:${location.column} ${inlineSource(edit.original)} -> ${edit.replacement}: ${detail}`);
  }
  return [...lines, `Potential test runs saved: ${potentialTestRunsSaved}`, ""].join("\n");
}
