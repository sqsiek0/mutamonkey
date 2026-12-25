// A bounded exhaustive property test of the attempt decision, not a model check (no TLA+): it enumerates every case below.
// Dimensions: what the SDK shell prints for the program push x its exit code x line ending x how the test client ended x
// run signal x the log state left when the launcher is killed. For each case it checks the outcome a user sees, for a
// mutant attempt and for the baseline.
// The exception to the rule "tests do not import src/" is named in AGENTS.md: the decision table has no CLI seam that
// reaches every combination.
//
// The kill points come from the real launcher: the script rendered by testClientFiles runs under bash with a DEBUG trap
// that records the log size before every simple command. Assumption: one command writes its small output to the log in
// one write(), so a kill never splits it. A concurrent read can still see part of a write, so the live reader
// (readSettledPushLog) gets every byte prefix instead.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { after, before, describe, it } from "node:test";
import { classifyMutant, judgeBaseline, type MutantProcedure, type VerdictState } from "../src/run/classify.ts";
import type { AttemptEvidence, ProcessFacts } from "../src/run/evidence.ts";
import { interruptedBy } from "../src/run/interruption.ts";
import { readPushLog, readSettledPushLog } from "../src/run/push.ts";
import type { TranscriptReading } from "../src/run/transcript.ts";
import { testClientFiles } from "../src/toolchain/commands.ts";
import type { Termination } from "../src/toolchain/types.ts";

const run = promisify(execFile);

const PORT = 41234;
// The client (MonkeyDoDeux) passes both paths with literal double quotes; the log keeps them.
const PROGRAM = { file: "/tmp/mutamonkey-prg-x/mutamonkey.prg", destination: "0:/GARMIN/APPS/mutamonkey.prg" };
const DEBUG_XML = { file: "/tmp/mutamonkey-prg-x/mutamonkey.prg.debug.xml", destination: "0:/GARMIN/Debug/MUTAMONKEY.PRG.DEBUG.XML" };
const TRAP = `trap '[ -f "$MM_LOG" ] && { IFS= read -r -d "" mm_log < "$MM_LOG"; echo "\${#mm_log}" >> "$MM_CUTS"; }' DEBUG`;

// The SDK shell stand-in. For the program push it prints MM_OUTPUT's line and exits with MM_EXIT, so both halves of the
// rule vary on their own: like SDK 9.2.0 it can report a file it could not open with exit 0 (#81), and it can print
// `File pushed successfully` and still exit non-zero. The `.debug.xml` push always succeeds.
const SDK_SHELL = [
  "#!/bin/sh",
  'for arg; do prg=${last:-}; last=$arg; done',
  'case "$last" in',
  `  *APPS*) code=$MM_EXIT; [ "$MM_OUTPUT" = could-not-open ] && { printf 'Could not open file %s%s' "$prg" "$MM_EOL"; exit "$code"; } ;;`,
  "  *) code=0 ;;",
  "esac",
  `printf 'File pushed successfully%s' "$MM_EOL"`,
  'exit "$code"',
  "",
].join("\n");

type ShellOutput = "success-line" | "could-not-open";
type ShellExit = 0 | 1;
type Eol = "\n" | "\r\n";
type Shell = { readonly output: ShellOutput; readonly exit: ShellExit; readonly eol: Eol };

// The user-visible rule (src/run/push.ts, #81): a program push counts only with exit code 0 and the
// `File pushed successfully` line. Anything else is a failed push.
const pushFailed = (shell: Shell): boolean => !(shell.output === "success-line" && shell.exit === 0);

// What the real launcher leaves in the push log for one attempt: the final log after the program and `.debug.xml`
// pushes, the byte length of the program record, and every log length the launcher can be killed at (null: no log yet).
type LauncherTrace = { readonly log: string; readonly programRecord: number; readonly killPoints: readonly (number | null)[] };

const nameOf = ({ output, exit, eol }: Shell): string => `${output}-exit${exit}-${eol === "\n" ? "lf" : "crlf"}`;

async function traceLauncher(root: string, sdkDir: string, shellCase: Shell): Promise<LauncherTrace> {
  const dir = join(root, nameOf(shellCase));
  mkdirSync(dir);
  const log = join(dir, "tests.push.log");
  const cuts = join(dir, "cuts");
  const { shell } = testClientFiles(sdkDir, PORT, log);
  assert.ok(shell.startsWith("#!/bin/sh\n"), "the launcher is a sh script");
  const script = join(dir, "shell");
  writeFileSync(script, shell.replace("#!/bin/sh\n", `#!/bin/sh\n${TRAP}\n`));
  const env = { ...process.env, LC_ALL: "C", MM_LOG: log, MM_CUTS: cuts, MM_OUTPUT: shellCase.output, MM_EXIT: String(shellCase.exit), MM_EOL: shellCase.eol };
  let programRecord = 0;
  for (const { file, destination } of [PROGRAM, DEBUG_XML]) {
    const argv = [script, "--transport=tcp", "--transport_args=127.0.0.1:1234", "push", `"${file}"`, `"${destination}"`];
    const code = await run("bash", argv, { env }).then(
      () => 0,
      (error: { code?: unknown }) => error.code,
    );
    const program = destination === PROGRAM.destination;
    assert.equal(code, program ? shellCase.exit : 0, `${nameOf(shellCase)}: the launcher passes the SDK shell exit code on`);
    if (program) programRecord = readFileSync(log).length;
  }
  const content = readFileSync(log, "latin1");
  const traced = readFileSync(cuts, "utf8").split("\n").filter((line) => line !== "").map(Number);
  const killPoints = [null, ...new Set([...traced, content.length])].sort((a, b) => (a ?? -1) - (b ?? -1));
  return { log: content, programRecord, killPoints };
}

type Case = Shell & {
  readonly termination: Exclude<Termination, "owner-stop">;
  readonly signal: boolean;
  readonly killedAt: number | null;
};

// What a user sees: a mutant verdict or the procedure state it waits in, a baseline judgement, or an interruption.
type Outcome = VerdictState | MutantProcedure["state"] | "valid" | "invalid" | "interrupted";

const processFacts = (termination: Termination): ProcessFacts => ({
  argv: [],
  cwd: "",
  pid: -1,
  exitCode: termination === "process-exit" ? 0 : null,
  signal: null,
  termination,
  leftoverKilled: false,
  pipesSevered: false,
  startedAtUnixMs: 0,
  durationMs: 1,
  stdoutLog: "tests.stdout.log",
  stderrLog: "tests.stderr.log",
});

const PASSED: TranscriptReading = {
  kind: "complete",
  verdict: "PASSED",
  tests: [{ name: "t", status: "PASS", lines: { first: 1, last: 2 }, messages: [], entry: null }],
};

function evidenceOf(c: Case, log: string | null): AttemptEvidence {
  const finishedTests = c.termination === "process-exit" && !pushFailed(c);
  return {
    outcome: "tested",
    compile: { kind: "ran", process: processFacts("process-exit"), programBefore: false, programAfter: null, buildSuccessful: true, errorLines: [] },
    program: { path: "mutamonkey.prg", sha256: "", size: 1 },
    tests: {
      kind: "ran",
      process: processFacts(c.termination),
      transcript: finishedTests ? PASSED : { kind: "no-verdict", executed: ["t"] },
      push: readPushLog(log),
      simulator: { tmpDir: "", port: PORT, readyAfterMs: 1, stop: processFacts("owner-stop") },
    },
  };
}

// The outcome the code gives: the gate in run-study (interruptedBy), then the mutant procedure or the baseline judgement.
function decide(c: Case, log: string | null): { readonly mutant: Outcome; readonly baseline: Outcome } {
  const evidence = evidenceOf(c, log);
  if (interruptedBy(c.signal ? "SIGINT" : null, evidence) !== null) return { mutant: "interrupted", baseline: "interrupted" };
  const procedure = classifyMutant([{ kind: "attempt", dir: "a", evidence }], { valid: true, expectedTests: ["t"] });
  return {
    mutant: procedure.state === "decided" ? procedure.verdict.state : procedure.state,
    baseline: judgeBaseline(evidence).valid ? "valid" : "invalid",
  };
}

// The outcome the rules promise, written from the user's side and not from the code path:
// - a failed program push (pushFailed), once its record is whole, is RuntimeError whatever stopped the client;
// - otherwise a signal that stopped the client interrupts the attempt (the mutant stays Pending, the run exits 130);
// - a client deadline without a verdict is a suspected timeout for a mutant and an invalid baseline;
// - a client that ended on its own after a good push keeps its transcript's verdict.
function expected(c: Case, programRecord: number): { readonly mutant: Outcome; readonly baseline: Outcome } {
  const failedRecord = pushFailed(c) && (c.killedAt ?? 0) >= programRecord;
  if (failedRecord) return { mutant: "RuntimeError", baseline: "invalid" };
  if (c.signal && c.termination !== "process-exit") return { mutant: "interrupted", baseline: "interrupted" };
  if (c.termination === "external-deadline") return { mutant: "awaiting-retry", baseline: "invalid" };
  if (c.termination === "process-exit") return { mutant: "Survived", baseline: "valid" };
  throw new Error(`no rule for ${JSON.stringify(c)}: the client is aborted without a signal only after a failed push`);
}

const prefixes = (log: string): string[] => Array.from({ length: log.length + 1 }, (_, n) => log.slice(0, n));

// Which cases can happen. The client exits on its own only after both pushes. It is aborted without a run signal only
// when the live reader saw a failed program push in some prefix of the log (#83).
function reachable(c: Case, trace: LauncherTrace): boolean {
  if (c.termination === "process-exit") return c.killedAt === trace.log.length;
  if (c.termination === "aborted" && !c.signal) {
    const seen = c.killedAt === null ? [] : prefixes(trace.log.slice(0, c.killedAt));
    return seen.some((log) => readSettledPushLog(log).kind === "failed");
  }
  return true;
}

const OUTPUTS: readonly ShellOutput[] = ["success-line", "could-not-open"];
const EXITS: readonly ShellExit[] = [0, 1];
const EOLS: readonly Eol[] = ["\n", "\r\n"];
const SHELLS: readonly Shell[] = OUTPUTS.flatMap((output) => EXITS.flatMap((exit) => EOLS.map((eol) => ({ output, exit, eol }))));
const TERMINATIONS: readonly Case["termination"][] = ["process-exit", "aborted", "external-deadline"];

describe("attempt decision over every push result, client end, signal and launcher kill point", () => {
  const traces = new Map<Shell, LauncherTrace>();

  const root = realpathSync(mkdtempSync(join(tmpdir(), "mutamonkey-decision-")));
  after(() => rmSync(root, { recursive: true, force: true }));

  before(async () => {
    const sdkDir = join(root, "sdk");
    mkdirSync(join(sdkDir, "bin"), { recursive: true });
    writeFileSync(join(sdkDir, "bin", "shell"), SDK_SHELL);
    chmodSync(join(sdkDir, "bin", "shell"), 0o755);
    const found = await Promise.all(SHELLS.map((shell) => traceLauncher(root, sdkDir, shell)));
    SHELLS.forEach((shell, index) => traces.set(shell, found[index] as LauncherTrace));
  });

  const cases = (): { readonly c: Case; readonly trace: LauncherTrace }[] =>
    SHELLS.flatMap((shell) => {
      const trace = traces.get(shell) as LauncherTrace;
      return TERMINATIONS.flatMap((termination) =>
        [false, true].flatMap((signal) => trace.killPoints.map((killedAt) => ({ c: { ...shell, termination, signal, killedAt }, trace }))),
      );
    }).filter(({ c, trace }) => reachable(c, trace));

  it("the launcher writes the program record and the .debug.xml record, and can be killed before, between and after them", () => {
    assert.equal(traces.size, SHELLS.length);
    for (const [shell, trace] of traces) {
      const name = nameOf(shell);
      assert.ok(trace.programRecord > 0 && trace.programRecord < trace.log.length, `${name}: two records`);
      assert.ok(trace.killPoints.includes(null) && trace.killPoints.includes(trace.programRecord), `${name}: kill points ${trace.killPoints.join(", ")}`);
      assert.equal(trace.killPoints.at(-1), trace.log.length, name);
    }
  });

  it("every reachable case gives the outcome the rules promise", () => {
    const wrong: string[] = [];
    const seen = new Set<string>();
    for (const { c, trace } of cases()) {
      const log = c.killedAt === null ? null : trace.log.slice(0, c.killedAt);
      const got = decide(c, log);
      const want = expected(c, trace.programRecord);
      seen.add(`${got.mutant}/${got.baseline}`);
      // P1: a whole record of a failed program push decides RuntimeError, signal or not.
      // P2: a push that succeeded never reads as failed, wherever the launcher was killed.
      const rule = want.mutant === "RuntimeError" ? "P1 " : !pushFailed(c) && readPushLog(log).kind === "failed" ? "P2 " : "";
      if (got.mutant !== want.mutant || got.baseline !== want.baseline) {
        wrong.push(`${rule}${JSON.stringify({ ...c, log: log?.slice(0, 60) ?? null })}: got ${got.mutant}/${got.baseline}, want ${want.mutant}/${want.baseline}`);
      }
    }
    assert.deepEqual(wrong, []);
    assert.deepEqual(
      [...seen].sort(),
      ["RuntimeError/invalid", "Survived/valid", "awaiting-retry/invalid", "interrupted/interrupted"],
      "the enumeration reaches every outcome",
    );
  });

  it("the live reader never reads a good push as failed, and reads a failed one only after its record is whole", () => {
    for (const [shell, trace] of traces) {
      const name = nameOf(shell);
      const failedAt = prefixes(trace.log).findIndex((log) => readSettledPushLog(log).kind === "failed");
      if (!pushFailed(shell)) assert.equal(failedAt, -1, name);
      else assert.ok(failedAt >= trace.programRecord, `${name}: failed at byte ${failedAt}, record ends at ${trace.programRecord}`);
    }
  });
});
