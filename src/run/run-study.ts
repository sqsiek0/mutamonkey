import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { InputError } from "../errors.ts";
import { ExitCode } from "../exit-codes.ts";
import { INPUT_DIR, MANIFEST_FILE } from "../input-image.ts";
import type { Optimization, ReportFormat, RunInvocation, TypeCheckLevel } from "../invocation.ts";
import { catalogueFor, type CatalogueRule } from "../mutation/catalogue.ts";
import { MUTANT_ID_SCHEMA } from "../mutation/edit.ts";
import type { Mutant } from "../mutation/planner.ts";
import type { PlanCounts, PlannedMutant } from "../mutation/selection.ts";
import { sha256 } from "../mutation/source-text.ts";
import { buildPlan, readProject, renderOutDirWarning, renderWarnings, writePlan, type ProjectRead } from "../plan.ts";
import { buildRunReport } from "../report/read-run.ts";
import type { RunReport } from "../report/model.ts";
import { renderSummary } from "../report/render-terminal.ts";
import { existingReportFormats, removeReportFiles, writeReportFiles } from "../report/write-reports.ts";
import { shellWord } from "../shell-quote.ts";
import { createToolchain, type SdkToolchain } from "../toolchain/index.ts";
import { DEFAULT_TIMEOUTS_SECONDS } from "../timeouts.ts";
import { CONFIG_IDENTITY_SCHEMA, configIdentity } from "../study-identity.ts";
import { TOOL_VERSION } from "../version.ts";
import { nextAttemptDir, runAttempt, type AttemptProvenance, type AttemptPurpose, type BuildSettings } from "./attempt.ts";
import {
  classifyMutant,
  judgeBaseline,
  type BaselineJudgement,
  type MutantEvent,
  type MutantProcedure,
  type ValidBaseline,
  type Verdict,
} from "./classify.ts";
import type { AttemptEvidence } from "./evidence.ts";
import { interruptedBy, type InterruptRecord, type Interruption, type InterruptSignal } from "./interruption.ts";
import {
  assess,
  exitCodeOf,
  thresholdCheck,
  type Completeness,
  type MutantState,
  type Score,
  type StateCounts,
  type Termination,
  type ThresholdCheck,
} from "./results.ts";
import type { UntriedResult, VerdictDetails } from "./verdict-record.ts";
import { createScreen, type Output, type Screen } from "./screen.ts";
import { checkSources, renderSourceCheckWarning, renderSourceMismatch } from "./source-check.ts";
import {
  renderBaseline,
  renderBaselineTimeoutWarning,
  renderControl,
  renderHeader,
  renderMutant,
  renderRetry,
  renderStage,
  renderWaiting,
} from "./terminal.ts";

const RUN_FILE = "run.json";
const RUN_SCHEMA_VERSION = 1;
const ATTEMPTS = "attempts";
const BASELINE_ATTEMPTS = `baseline/${ATTEMPTS}`;
const CONTROL_ATTEMPTS = `control-baseline/${ATTEMPTS}`;

// Reason for the end and the assessment. Assessment fields are null only after an error that stopped the run before assessment (code 4 or 5).
// An error after assessment (code 5) keeps the assessment fields.
type RunOutcome = {
  readonly exitCode: ExitCode;
  readonly completeness: Completeness | null;
  readonly reason: string;
  readonly counts: StateCounts | null;
  readonly missing: number | null;
  readonly score: Score | null;
  // null when --threshold was not set or the assessment is not complete (the threshold is then not compared).
  readonly threshold: ThresholdCheck | null;
  readonly interrupted: boolean;
};

// Control baseline after a suspected timeout. `attempt` and `triggeredBy.mutant` are relative to the run directory,
// `triggeredBy.attempt` to the mutant directory.
type ControlBaselineEntry = {
  readonly attempt: string;
  readonly triggeredBy: { readonly mutant: string; readonly attempt: string };
  // null: the control baseline was interrupted by a signal, so it neither passed nor failed.
  readonly passed: boolean | null;
};

// Mutant results live only in their verdict.json; run.json just points to the directories.
type MutantIndexEntry = { readonly id: string; readonly dir: string };

export type RunRecord = {
  readonly runSchemaVersion: typeof RUN_SCHEMA_VERSION;
  readonly tool: { readonly name: "mutamonkey"; readonly version: string };
  readonly node: string;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly sdkVersion: string;
  readonly invocation: RunInvocation;
  // Settings the built program depends on; SDK and project paths are in invocation.study.
  readonly device: string;
  readonly compile: { readonly typeCheckLevel: TypeCheckLevel | null; readonly optimization: Optimization | null };
  // sha256: hash of the config file bytes (null without a file). identity: config identity from `plan` (equivalent entries).
  readonly config: { readonly path: string | null; readonly sha256: string | null; readonly identity: string; readonly identitySchema: string };
  readonly limit: number | null;
  readonly timeoutsMs: BuildSettings["timeoutsMs"];
  readonly input: { readonly manifestSha256: string };
  readonly mutantIdSchema: typeof MUTANT_ID_SCHEMA;
  readonly catalogue: { readonly version: string; readonly sha256: string };
  readonly rules: readonly CatalogueRule[];
  readonly baseline: ({ readonly attempt: string } & BaselineJudgement) | null;
  readonly controlBaselines: readonly ControlBaselineEntry[];
  readonly mutants: readonly MutantIndexEntry[];
  // Planner counts: found, silenced (Ignored), selected and over limit. null before planning.
  readonly selection: PlanCounts | null;
  readonly outcome: RunOutcome | null;
  // Set when the run received SIGINT or SIGTERM. Code 130 means this left mutants without a result.
  readonly interrupt: InterruptRecord | null;
};

type SaveRecord = (changes: Partial<RunRecord>) => Promise<void>;

// The `run` orchestrator: input image, plan, the compiler's source list against the plan, baseline, then mutants one by
// one with the C2 timeout procedure, and the result.
// Writes only to a new run directory, apart from a temporary copy of each tested PRG (removed after the attempt). The directory is created only after the project was read successfully.
export async function runStudy(invocation: RunInvocation, output: Output, interruption: Interruption): Promise<ExitCode> {
  const screen = createScreen(output, { formats: invocation.reportFormats, quiet: invocation.quiet, noColor: invocation.noColor });
  screen.progress(renderStage("prepare", "settings, project and SDK", screen.style));
  const read = await readProject(invocation.study);
  const imageFiles = read.manifest.files.length + read.manifest.buildSupport.length;
  screen.progress(renderStage("input image", `${imageFiles} files in ${join(read.runDir, INPUT_DIR)}`, screen.style));
  let record = await initialRecord(invocation, read);
  const save: SaveRecord = async (changes) => {
    record = { ...record, ...changes };
    // Write through a temporary file and rename: run.json is complete, valid JSON at every moment.
    const temporary = join(read.runDir, `${RUN_FILE}.tmp`);
    await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`);
    await rename(temporary, join(read.runDir, RUN_FILE));
  };
  await save({});

  let concluded: StudyResult | null = null;
  try {
    const provenance: AttemptProvenance = {
      tool: record.tool.version,
      node: record.node,
      sdk: { dir: invocation.study.sdk, version: record.sdkVersion },
      inputManifestSha256: record.input.manifestSha256,
    };
    concluded = await study(invocation, read, screen, save, provenance, interruption);
    const { outcome } = concluded;
    // run.json content after these changes, parsed back as `report` would read it from the file.
    const finalRecord = (changes: Partial<RunRecord>): RunRecord => JSON.parse(JSON.stringify({ ...record, ...changes })) as RunRecord;
    const { report, files } = await saveFinalAndReport(save, finalRecord, interruption, outcome, read.runDir, invocation.reportFormats);
    screen.summary(renderSummary(report, { runDir: read.runDir, files }, screen.style));
    // Without terminal output stdout stays silent, but the run directory name is random, so a script must learn where the files are.
    if (!invocation.reportFormats.includes("terminal") && files.length > 0) {
      screen.stderr(`mutamonkey: reports written to ${read.runDir}: ${files.join(", ")}\n`);
    }
    return outcome.exitCode;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (concluded === null) {
      const exitCode = error instanceof InputError ? ExitCode.InputError : ExitCode.InternalError;
      const outcome: RunOutcome = { exitCode, completeness: null, reason, counts: null, missing: null, score: null, threshold: null, interrupted: false };
      await recordFinal(screen, read.runDir, () => saveFinal(save, interruption, outcome, read.runDir), outcome, null);
      throw error;
    }
    // An error after assessment (building or writing the reports) is a tool error, not an input error: code 5. The
    // assessment and the interruption place stay in run.json, and the reports from the failed attempt are removed so
    // that no file shows the code from before the error. `saveFinal` removes them again after the save (#96).
    await removeReportFiles(read.runDir);
    // With the stack, as `main` reports an internal error: a bug in building the reports keeps its file and line.
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
    screen.stderr(`mutamonkey: could not finish writing the results:\n${detail}\n`);
    const outcome: RunOutcome = { ...concluded.outcome, exitCode: ExitCode.InternalError, reason: `${reason}; assessment before the error: ${concluded.outcome.reason}` };
    const recorded = await recordFinal(screen, read.runDir, () => saveFinal(save, interruption, outcome, read.runDir), outcome, `${describeOutcome(outcome)} (the assessment before the error ended with exit code ${concluded.outcome.exitCode})`);
    if (recorded) screen.stderr(`The assessment is in ${join(read.runDir, RUN_FILE)}. To recreate the reports: mmk report --run ${shellWord(read.runDir)}\n`);
    return ExitCode.InternalError;
  }
}

// The final write of run.json after an error can fail too (#73). If run.json already holds the intended result, only
// a signal is missing: a note says so and the result counts as recorded. Otherwise the message says what run.json holds,
// no outcome or a code from before the error that is now wrong, and the result that should have been recorded; a caller
// with an earlier error still ends with that error.
async function recordFinal(screen: Screen, runDir: string, saveFinalOutcome: () => Promise<void>, intended: RunOutcome, lost: string | null): Promise<boolean> {
  try {
    await saveFinalOutcome();
    return true;
  } catch (error) {
    const path = join(runDir, RUN_FILE);
    const cause = error instanceof Error ? error.message : String(error);
    const recorded = await readRecordedOutcome(path);
    if (recorded !== undefined && recorded !== null && recorded.exitCode === intended.exitCode && recorded.reason === intended.reason) {
      screen.stderr(`mutamonkey: ${path} records the result, but not every signal the run received: ${cause}\n`);
      return true;
    }
    const state =
      recorded === undefined
        ? "run.json could not be read either."
        : recorded === null
          ? "run.json records no final result."
          : `run.json still records exit code ${recorded.exitCode} from before the error, which is wrong: the run ended with an error. Reports rebuilt from it repeat that code.`;
    const lostLine = lost === null ? "" : `The result that should have been recorded: ${lost}\n`;
    screen.stderr(`mutamonkey: could not record the result in ${path}: ${cause}\n${state}\n${lostLine}`);
    return false;
  }
}

// undefined: run.json could not be read or parsed. The diagnostic must not replace the error it reports.
async function readRecordedOutcome(path: string): Promise<RunOutcome | null | undefined> {
  try {
    return (JSON.parse(await readFile(path, "utf8")) as RunRecord).outcome;
  } catch {
    return undefined;
  }
}

function describeOutcome(outcome: RunOutcome): string {
  const score = outcome.score === null ? "" : outcome.score.kind === "percent" ? `, score ${outcome.score.percent}%${outcome.score.binding ? "" : " (not binding)"}` : `, score N/A (${outcome.score.reason})`;
  const threshold = outcome.threshold === null ? "" : `, threshold ${outcome.threshold.percent}% ${outcome.threshold.met ? "met" : "not met"}`;
  return `exit code ${outcome.exitCode}${score}${threshold}: ${outcome.reason}`;
}

// The compiler's source list against the plan (source-check.ts). A difference stops the run with exit code 4 before
// the baseline. Without a list the run goes on with a warning: only SDK 9.2.0 is proven to write it, and an SDK without
// the flags builds the project as before. A signal received during the check wins over its result: neither the exit
// code 4 nor the warning, and the baseline gate stops the run with code 130.
async function crossCheckSources(
  toolchain: SdkToolchain,
  invocation: RunInvocation,
  read: ProjectRead,
  build: BuildSettings,
  screen: Screen,
  interruption: Interruption,
): Promise<void> {
  screen.progress(renderStage("source check", "compiler source list against the plan", screen.style));
  const out = await realpath(invocation.study.out);
  if (interruption.received !== null) return;
  const { result } = await checkSources(toolchain, {
    runDir: read.runDir,
    project: invocation.study.project,
    root: read.root,
    jungleFile: read.sources.jungleFile,
    out,
    build,
    planFiles: read.sources.files.map((file) => file.path),
    signal: interruption.signal,
  });
  if (interruption.received !== null) return;
  if (result.kind === "differs") {
    throw new InputError(renderSourceMismatch(result, { jungleFile: read.sources.jungleFile, device: build.device, runDir: read.runDir, root: read.root, out }));
  }
  if (result.kind === "unavailable") screen.stderr(renderSourceCheckWarning(result.reason));
}

// The waiting notice appears after half of the shortest phase limit, no later than after 10 s.
const WAITING_NOTICE_CAP_MS = 10_000;

// The final write of run.json after an error covers every signal received up to the end: a signal that arrives before
// the signal check forces another write. After each write the report files are removed, since a parallel `report` may
// have published one from an earlier run.json (#96); the removal is before the check, so after the last check there is
// no await left until the run ends, and no signal is left out of the file.
async function saveFinal(save: SaveRecord, interruption: Interruption, outcome: RunOutcome, runDir: string): Promise<void> {
  const finishedAt = new Date().toISOString();
  for (;;) {
    const seen = interruption.count;
    await save({ outcome, interrupt: interruption.record(), finishedAt });
    await removeReportFiles(runDir);
    if (interruption.count === seen) return;
  }
}

// Reports are built from the run directory and the final run.json content, the same way as the `report` command does,
// and written before run.json: run.json gets the assessment only after its reports were written, so a `report` reading
// it meanwhile never sees a code that a failed report write then turns into 5 (#73). After the save the same reports are
// written again, together with any other report file present, so they replace a report that a parallel `report` built
// from an earlier run.json (#96). A signal received meanwhile goes into run.json (`interrupt.later`) and forces another
// round, so the report read by `report` is the same report. A failed write in any round ends in the caller's error path.
async function saveFinalAndReport(
  save: SaveRecord,
  finalRecord: (changes: Partial<RunRecord>) => RunRecord,
  interruption: Interruption,
  outcome: RunOutcome,
  runDir: string,
  formats: readonly ReportFormat[],
): Promise<{ readonly report: RunReport; readonly files: readonly string[] }> {
  const finishedAt = new Date().toISOString();
  for (;;) {
    const seen = interruption.count;
    const changes = { outcome, interrupt: interruption.record(), finishedAt };
    const report = await buildRunReport(runDir, finalRecord(changes));
    const files = await writeReportFiles(runDir, report, formats);
    if (interruption.count !== seen) continue;
    await save(changes);
    await writeReportFiles(runDir, report, [...formats, ...(await existingReportFormats(runDir))]);
    if (interruption.count === seen) return { report, files };
  }
}

type StudyResult = { readonly outcome: RunOutcome };

// `interrupted`: a signal interrupted the attempt (dir is its directory relative to the run) or arrived before it started
// (dir null). The evidence of an interrupted attempt is not interpreted: neither a mutant result nor a baseline verdict.
type AttemptResult =
  | { readonly kind: "finished"; readonly name: string; readonly evidence: AttemptEvidence; readonly elapsedMs: number }
  | { readonly kind: "interrupted"; readonly signal: InterruptSignal; readonly dir: string | null };

type Attempt = (parent: string, purpose: AttemptPurpose, edit: Mutant["edit"] | null) => Promise<AttemptResult>;

type StudyContext = {
  readonly interruption: Interruption;
  readonly runDir: string;
  readonly screen: Screen;
  readonly attempt: Attempt;
  readonly baseline: ValidBaseline;
  readonly recordControl: (entry: ControlBaselineEntry) => Promise<void>;
};

async function study(
  invocation: RunInvocation,
  read: ProjectRead,
  screen: Screen,
  save: SaveRecord,
  provenance: AttemptProvenance,
  interruption: Interruption,
): Promise<StudyResult> {
  const inputDir = join(read.runDir, INPUT_DIR);
  screen.progress(renderStage("plan", null, screen.style));
  const plan = await buildPlan(invocation.study, read);
  await writePlan(plan);
  screen.stderr(renderOutDirWarning(invocation.study.out, read.sources.outInSourcePath) + renderWarnings(plan.warnings));
  for (const mutant of plan.mutants) await writePlannedMutant(read.runDir, mutant);
  await save({ mutants: plan.mutants.map((mutant) => ({ id: mutant.id, dir: mutantDir(mutant) })), selection: plan.counts });
  screen.progress(renderHeader(read.runDir, plan));
  // Only planner-selected mutants are attempted; Ignored and NotRun(limit) get no attempt directory.
  const mutants = plan.mutants.filter((mutant) => mutant.disposition.state === "Pending");

  const toolchain = createToolchain(invocation.study.sdk);
  const build = buildSettings(invocation);
  await crossCheckSources(toolchain, invocation, read, build, screen, interruption);
  // The only entry to every attempt (baseline, mutant, control baseline). The signal is checked after all awaits, and
  // runAttempt creates the attempt directory synchronously, so a signal cannot slip between the gate and the directory.
  // After an attempt, Interruption decides about interruption, not the process end cause: an attempt whose process was
  // killed by a signal or a phase limit (cleanup after a limit lasts until SIGKILL) is interrupted, not decided, once a signal arrived.
  const noticeAfterMs = Math.min(WAITING_NOTICE_CAP_MS, Math.floor(Math.min(...Object.values(build.timeoutsMs)) / 2));
  let attemptsStarted = 0;
  const attempt: Attempt = async (parent, purpose, edit) => {
    const name = await nextAttemptDir(join(read.runDir, parent));
    const before = interruption.received;
    if (before !== null) return { kind: "interrupted", signal: before, dir: null };
    const request = { purpose, provenance, inputDir, manifest: read.manifest, jungleFile: read.sources.jungleFile, edit, build, signal: interruption.signal, keepWorkspace: invocation.keepWorkspaces };
    attemptsStarted++;
    const startedAt = performance.now();
    const waiting = setTimeout(() => screen.progress(renderWaiting(attemptLabel(purpose), performance.now() - startedAt, build.timeoutsMs)), noticeAfterMs);
    try {
      const evidence = await runAttempt(toolchain, { ...request, dir: join(read.runDir, parent, name) });
      const signal = interruptedBy(interruption.received, evidence);
      if (signal !== null) {
        const dir = `${parent}/${name}`;
        interruption.locate({ during: purpose.role, attempt: dir });
        return { kind: "interrupted", signal, dir };
      }
      return { kind: "finished", name, evidence, elapsedMs: performance.now() - startedAt };
    } finally {
      clearTimeout(waiting);
    }
  };

  // State of a selected mutant after its procedure. A selected one without an entry is Pending: it got no final result.
  const decided = new Map<string, MutantState>();
  const finalStates = (): MutantState[] =>
    plan.mutants.map(({ id, disposition }) => (disposition.state === "Pending" ? (decided.get(id) ?? "Pending") : disposition.state));
  const conclude = (termination: Termination): StudyResult => ({ outcome: concludeStudy(invocation, termination, finalStates()) });
  // Interruption ends the run with a partial assessment: started attempts have evidence, the remaining mutants are Pending.
  const interrupted = (signal: InterruptSignal, attempt: string | null): StudyResult => {
    const pending = finalStates().filter((state) => state === "Pending").length;
    const where = attempt === null ? "with no attempt in progress" : `during attempt ${attempt}`;
    return conclude({ kind: "interrupted", reason: `interrupted by signal ${signal} ${where}; mutants without a result (Pending): ${pending}` });
  };

  screen.progress(renderStage("baseline", null, screen.style));
  const first = await attempt(BASELINE_ATTEMPTS, { role: "baseline" }, null);
  if (first.kind === "interrupted") {
    const why = first.dir === null ? "before the baseline" : `during the baseline (${first.dir}); no mutants were run`;
    await leavePending(read.runDir, mutants, `interrupted by signal ${first.signal} ${why}`, first.signal);
    return interrupted(first.signal, first.dir);
  }
  const baseline = judgeBaseline(first.evidence);
  await save({ baseline: { attempt: `${BASELINE_ATTEMPTS}/${first.name}`, ...baseline } });
  if (!baseline.valid) {
    const reason =
      "invalid run: the baseline must pass with at least one test and no FAIL or ERROR, " +
      `and no mutants were run. Reason: ${baseline.reason}.`;
    await leavePending(read.runDir, mutants, `baseline ${BASELINE_ATTEMPTS}/${first.name} did not pass, so the mutant was not run`);
    screen.stderr(`mutamonkey: ${reason}\n`);
    return conclude({ kind: "invalid", reason });
  }
  screen.progress(renderBaseline(baseline.expectedTests, first.elapsedMs));
  if (first.evidence.outcome === "tested" && first.evidence.tests.kind === "ran") {
    const testMs = first.evidence.tests.process.durationMs;
    if (testMs > build.timeoutsMs.test / 2) {
      screen.stderr(renderBaselineTimeoutWarning(testMs, build.timeoutsMs.test));
    }
  }
  screen.progress(renderStage("mutants", `${mutants.length} to attempt`, screen.style));

  const controls: ControlBaselineEntry[] = [];
  const context: StudyContext = {
    interruption,
    runDir: read.runDir,
    screen,
    attempt,
    baseline,
    recordControl: async (entry) => {
      controls.push(entry);
      await save({ controlBaselines: [...controls] });
    },
  };
  for (const [index, mutant] of mutants.entries()) {
    const startedAt = performance.now();
    const attemptsBefore = attemptsStarted;
    const procedure = await mutantProcedure(context, mutant);
    decided.set(mutant.id, procedure.verdict.state);
    const timing = { elapsedMs: performance.now() - startedAt, attempts: attemptsStarted - attemptsBefore };
    screen.progress(renderMutant(index + 1, mutants.length, mutant, procedure.verdict, timing, screen.style));
    if (procedure.state === "interrupted") {
      const unstarted = mutants.slice(index + 1);
      await leavePending(read.runDir, unstarted, `interrupted by signal ${procedure.signal} before this mutant's attempts started`, procedure.signal);
      return interrupted(procedure.signal, procedure.attempt);
    }
    if (procedure.state === "run-invalid") {
      const reason =
        `invalid run: after the timeout of mutant ${mutant.dir}, ${procedure.reason}, so the environment does not give reliable results. ` +
        `The remaining mutants were not run, and the collected evidence stays in ${read.runDir}.`;
      const control = procedure.timeoutCheck.controlBaseline;
      await leavePending(read.runDir, mutants.slice(index + 1), `control baseline ${control} did not pass, so the mutant was not run`);
      screen.stderr(`mutamonkey: ${reason}\n`);
      return conclude({ kind: "invalid", reason });
    }
  }
  return conclude({ kind: "finished" });
}

// Assessment, threshold and exit code from the final states of all planned mutants, one state per mutant.
// The terminal summary is built later, from the report read from the run directory.
function concludeStudy(invocation: RunInvocation, termination: Termination, states: readonly MutantState[]): RunOutcome {
  const assessment = assess(termination, states);
  const threshold = thresholdCheck(assessment, invocation.thresholdPercent);
  return { exitCode: exitCodeOf(assessment, threshold), ...assessment, threshold };
}

// Selected mutants that were not started get verdict.json with state Pending and a reason; they have no attempts.
async function leavePending(runDir: string, mutants: readonly Mutant[], reason: string, signal: InterruptSignal | null = null): Promise<void> {
  const interruptedBy = signal === null ? {} : { interruptedBy: signal };
  for (const mutant of mutants) {
    await writeVerdict(runDir, mutant, { state: "Pending", reason, ...interruptedBy }, { attempts: [], decidedBy: null, timeoutCheck: null });
  }
}

async function writeVerdict(runDir: string, mutant: Mutant, verdict: Verdict | UntriedResult, details: VerdictDetails): Promise<void> {
  await writeJson(join(runDir, mutantDir(mutant), "verdict.json"), { id: mutant.id, ...verdict, ...details });
}

type SettledMutant = Extract<MutantProcedure, { verdict: Verdict }>;
type InterruptedMutant = {
  readonly state: "interrupted";
  readonly verdict: UntriedResult & { readonly state: "Pending" };
  readonly signal: InterruptSignal;
  // The interrupted attempt, relative to the run directory; null when the signal arrived between attempts.
  readonly attempt: string | null;
};

// Performs the steps the mutant procedure state machine asks for until a result. Every attempt goes into a new directory.
// A signal interrupts the procedure at any step: a mutant without a final result gets Pending, and attempt evidence stays.
async function mutantProcedure(context: StudyContext, mutant: Mutant): Promise<SettledMutant | InterruptedMutant> {
  const attempts = `${mutantDir(mutant)}/${ATTEMPTS}`;
  const events: MutantEvent[] = [];
  // Duration of each attempt by its label in verdict.json, for the retry and control baseline lines.
  const elapsed = new Map<string, number>();
  const mutantAttempt = async (retryOf: { attempt: string; reason: string } | null): Promise<MutantEvent | Interrupted> => {
    const result = await context.attempt(attempts, { role: "mutant", mutantId: mutant.id, retryOf }, mutant.edit);
    if (result.kind === "interrupted") return result;
    elapsed.set(`${ATTEMPTS}/${result.name}`, result.elapsedMs);
    return { kind: "attempt", dir: `${ATTEMPTS}/${result.name}`, evidence: result.evidence };
  };
  const interrupt = (stop: Interrupted, next: string, control: { suspect: string; retry: string } | null): Promise<InterruptedMutant> =>
    interruptMutant(context, mutant, events, stop, next, control);

  for (;;) {
    const procedure = classifyMutant(events, context.baseline);
    switch (procedure.state) {
      case "awaiting-first": {
        const result = await mutantAttempt(null);
        if (result.kind === "interrupted") return interrupt(result, "the first mutant attempt", null);
        events.push(result);
        break;
      }
      case "awaiting-retry": {
        context.screen.progress(
          renderRetry(mutant, procedure.suspect.dir, procedure.suspect.reason, elapsed.get(procedure.suspect.dir) ?? null, context.screen.style),
        );
        const result = await mutantAttempt({ attempt: procedure.suspect.dir, reason: procedure.suspect.reason });
        if (result.kind === "interrupted") return interrupt(result, "the retry after the test timeout", null);
        events.push(result);
        break;
      }
      case "awaiting-control": {
        const triggeredBy = { mutant: mutantDir(mutant), attempt: procedure.suspect };
        const result = await context.attempt(CONTROL_ATTEMPTS, { role: "control-baseline", triggeredBy }, null);
        if (result.kind === "interrupted") {
          return interrupt(result, "the control baseline after the test timeout", { suspect: procedure.suspect, retry: procedure.retry.dir });
        }
        elapsed.set(`${CONTROL_ATTEMPTS}/${result.name}`, result.elapsedMs);
        events.push({ kind: "control-baseline", dir: `${CONTROL_ATTEMPTS}/${result.name}`, evidence: result.evidence });
        break;
      }
      case "decided":
      case "run-invalid": {
        const { timeoutCheck } = procedure;
        if (timeoutCheck !== null) {
          const passed = procedure.state === "decided";
          context.screen.progress(renderControl(timeoutCheck.controlBaseline, passed, elapsed.get(timeoutCheck.controlBaseline) ?? null, context.screen.style));
          await context.recordControl({
            attempt: timeoutCheck.controlBaseline,
            triggeredBy: { mutant: mutantDir(mutant), attempt: timeoutCheck.triggeredBy },
            passed,
          });
        }
        const attemptDirs = events.flatMap((event) => (event.kind === "attempt" ? [event.dir] : []));
        await writeVerdict(context.runDir, mutant, procedure.verdict, { attempts: attemptDirs, decidedBy: attemptDirs.at(-1) ?? null, timeoutCheck });
        return procedure;
      }
    }
  }
}

type Interrupted = Extract<AttemptResult, { kind: "interrupted" }>;

// Pending for a mutant whose procedure was interrupted. An interrupted control baseline is neither a pass nor a failure,
// so it yields no Timeout or invalid run; the pointers stay in verdict.json and run.json.
async function interruptMutant(
  context: StudyContext,
  mutant: Mutant,
  events: readonly MutantEvent[],
  stop: Interrupted,
  next: string,
  control: { suspect: string; retry: string } | null,
): Promise<InterruptedMutant> {
  const { signal, dir } = stop;
  const finished = events.flatMap((event) => (event.kind === "attempt" ? [event.dir] : []));
  const interruptedInMutant = dir !== null && control === null;
  const attempts = interruptedInMutant ? [...finished, dir.slice(mutantDir(mutant).length + 1)] : finished;
  const reason =
    dir === null
      ? `interrupted by signal ${signal} before ${next}${finished.length > 0 ? `; earlier attempts (${finished.join(", ")}) do not decide the mutant` : ""}`
      : `interrupted by signal ${signal} during attempt ${dir}; its evidence stays but does not decide the mutant`;
  const timeoutCheck =
    control !== null && dir !== null ? { triggeredBy: control.suspect, retry: control.retry, controlBaseline: dir } : null;
  if (timeoutCheck !== null) {
    await context.recordControl({
      attempt: timeoutCheck.controlBaseline,
      triggeredBy: { mutant: mutantDir(mutant), attempt: timeoutCheck.triggeredBy },
      passed: null,
    });
  }
  const verdict = { state: "Pending", reason, interruptedBy: signal } as const;
  await writeVerdict(context.runDir, mutant, verdict, { attempts, decidedBy: null, timeoutCheck });
  return { state: "interrupted", verdict, signal, attempt: dir };
}

// mutant.json holds the planner record. A mutant without attempts (Ignored, NotRun(limit)) gets verdict.json with a reason
// right away, so every mutant's result lives in the same place.
async function writePlannedMutant(runDir: string, mutant: PlannedMutant): Promise<void> {
  const dir = join(runDir, mutantDir(mutant));
  await mkdir(dir, { recursive: true });
  await writeJson(join(dir, "mutant.json"), mutant);
  const { disposition } = mutant;
  if (disposition.state === "Pending") return;
  await writeVerdict(runDir, mutant, { state: disposition.state, reason: disposition.reason }, { attempts: [], decidedBy: null, timeoutCheck: null });
}

function attemptLabel(purpose: AttemptPurpose): string {
  switch (purpose.role) {
    case "baseline":
      return "baseline";
    case "control-baseline":
      return "control baseline";
    case "mutant":
      return `mutant ${purpose.mutantId.slice(0, 12)}${purpose.retryOf === null ? "" : " (retry)"}`;
  }
}

const mutantDir = (mutant: Mutant): string => `mutants/${mutant.dir}`;

async function initialRecord(invocation: RunInvocation, read: ProjectRead): Promise<RunRecord> {
  const { study } = invocation;
  const { rules, ...catalogue } = catalogueFor(study);
  return {
    runSchemaVersion: RUN_SCHEMA_VERSION,
    tool: { name: "mutamonkey", version: TOOL_VERSION },
    node: process.version,
    sdkVersion: read.sdkVersion,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    invocation,
    device: study.device,
    compile: { typeCheckLevel: study.compile.typeCheckLevel, optimization: study.compile.optimization },
    config: {
      path: study.configPath,
      sha256: study.configPath === null ? null : sha256(await readFile(study.configPath)),
      identity: configIdentity(study, read.sdkVersion),
      identitySchema: CONFIG_IDENTITY_SCHEMA,
    },
    limit: study.limit,
    timeoutsMs: buildSettings(invocation).timeoutsMs,
    input: { manifestSha256: sha256(await readFile(join(read.runDir, INPUT_DIR, MANIFEST_FILE))) },
    mutantIdSchema: MUTANT_ID_SCHEMA,
    catalogue,
    rules,
    baseline: null,
    controlBaselines: [],
    mutants: [],
    selection: null,
    outcome: null,
    interrupt: null,
  };
}

function buildSettings(invocation: RunInvocation): BuildSettings {
  const { study, timeouts } = invocation;
  const ms = (seconds: number | null, fallback: number): number => Math.round((seconds ?? fallback) * 1000);
  return {
    device: study.device,
    signingKey: invocation.key,
    typeCheckLevel: study.compile.typeCheckLevel,
    optimization: study.compile.optimization,
    timeoutsMs: {
      build: ms(timeouts.buildSeconds, DEFAULT_TIMEOUTS_SECONDS.build),
      start: ms(timeouts.startSeconds, DEFAULT_TIMEOUTS_SECONDS.start),
      test: ms(timeouts.testSeconds, DEFAULT_TIMEOUTS_SECONDS.test),
    },
  };
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
}
