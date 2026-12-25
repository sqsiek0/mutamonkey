import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, type TestContext } from "node:test";
import type { Mutant } from "../src/mutation/planner.ts";
import { projectDir, startCli, stubSdk } from "./helpers/cli.ts";
import { readJson, runDirOf, runRecord } from "./helpers/fake-run.ts";
import { SKIP_WITHOUT_PS } from "./helpers/process-table.ts";
import { waitFor } from "./helpers/wait.ts";

// Interruption with real processes, without the SDK or the fake toolchain: the stub `bin/monkeyc` is a shell script
// that starts a child and a grandchild. A marker in argv (the `sleep` duration) finds them in the process table.

// The source check before the baseline compiles with the debug log flags. The stub rejects them the way a compiler
// without them does (exit code 101), so the run goes on to the baseline compile these tests interrupt.
const REJECT_DEBUG_LOG = 'case " $* " in *" --debug-log-output "*) echo "Unrecognized option: --debug-log-level"; exit 101 ;; esac';

// Every `sleep` ends on its own after 120 s, longer than any wait in these tests, in case the test process dies before cleanup.
const newMarker = (): string => `120.${10_000 + Math.floor(Math.random() * 80_000)}`;

type Bench = { project: string; marker: string; started: string; termSeen: string; sdk: string };

function bench(t: TestContext, options: { ignoreTerm: boolean }): Bench {
  const project = projectDir(t, "b3-boundary");
  const sdk = stubSdk(t);
  const marker = newMarker();
  const started = join(project, "started");
  const script = [
    "#!/bin/sh",
    REJECT_DEBUG_LOG,
    options.ignoreTerm ? "trap '' TERM" : "",
    `echo $$ > "${started}"`,
    `sh -c 'sleep ${marker}1 & sleep ${marker}2' &`,
    `sleep ${marker}3`,
    "",
  ].join("\n");
  const monkeyc = join(sdk, "bin", "monkeyc");
  writeFileSync(monkeyc, script);
  chmodSync(monkeyc, 0o755);
  return { project, marker, started, termSeen: join(project, "term-seen"), sdk };
}

// A stub compiler that cleans up slowly after the phase limit: the leader writes `termSeen` after the first SIGTERM and
// keeps living, while descendants ignore SIGTERM. The boundary kills it all only with SIGKILL after the grace period, so
// the test has a window "the limit has passed but processes still live" in which it sends a signal.
function slowCleanupBench(t: TestContext): Bench {
  const project = projectDir(t, "b3-boundary");
  const sdk = stubSdk(t);
  const marker = newMarker();
  const started = join(project, "started");
  const termSeen = join(project, "term-seen");
  const script = [
    "#!/bin/sh",
    REJECT_DEBUG_LOG,
    `trap 'echo term > "${termSeen}"' TERM`,
    `(trap '' TERM; exec sleep ${marker}1) &`,
    `(trap '' TERM; exec sleep ${marker}2) &`,
    `(trap '' TERM; exec sleep ${marker}3) &`,
    `echo $$ > "${started}"`,
    "until wait; do :; done",
    "",
  ].join("\n");
  const monkeyc = join(sdk, "bin", "monkeyc");
  writeFileSync(monkeyc, script);
  chmodSync(monkeyc, 0o755);
  return { project, marker, started, termSeen, sdk };
}

const markerProcesses = (marker: string): readonly string[] =>
  execFileSync("ps", ["-axo", "pid=,args="], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.includes(`sleep ${marker}`));

// The stub writes its PID, which is also its process group.
function stubGroup(b: Bench): number | null {
  const pid = existsSync(b.started) ? Number(readFileSync(b.started, "utf8")) : 0;
  return pid > 1 ? pid : null;
}

function killGroup(pgid: number): void {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    // Already dead.
  }
}

async function startBench(t: TestContext, b: Bench, extraArgs: readonly string[] = []) {
  const running = startCli(["run", "--sdk", b.sdk, ...extraArgs], { cwd: b.project });
  // Kept in a variable, because the project directory is removed before this hook runs.
  let group: number | null = null;
  t.after(() => {
    running.child.kill("SIGKILL");
    if (group !== null) killGroup(group);
  });
  await waitFor("the stub monkeyc process and its descendants", () => {
    group = stubGroup(b);
    return group !== null && markerProcesses(b.marker).length >= 3;
  });
  return running;
}

const STALL = join(dirname(fileURLToPath(import.meta.url)), "helpers", "stall.ts");

describe("run: interruption with real processes", () => {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    it(`${signal} during baseline compilation: code 130 and no child process stays`, { skip: SKIP_WITHOUT_PS }, async (t) => {
      const b = bench(t, { ignoreTerm: false });
      const running = await startBench(t, b);

      running.child.kill(signal);
      const result = await running.finished;

      assert.equal(result.code, 130, result.stderr);
      assert.deepEqual(markerProcesses(b.marker), []);
      const record = runRecord(b.project);
      assert.equal(record.interrupt?.signal, signal);
      assert.equal(record.interrupt?.during, "baseline");
      assert.equal(record.outcome?.exitCode, 130);
      const compile = readJson<{ process: { termination: string; signal: string | null } }>(
        join(runDirOf(b.project), "baseline", "attempts", "0001", "compile.json"),
      );
      assert.equal(compile.process.termination, "aborted");
      for (const entry of record.mutants) {
        const verdict = readJson<{ state: string }>(join(runDirOf(b.project), entry.dir, "verdict.json"));
        assert.equal(verdict.state, "Pending");
      }
    });
  }

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    it(`${signal} during cleanup after the baseline compile limit: code 130, not 3, mutants Pending, no descendants`, { skip: SKIP_WITHOUT_PS }, async (t) => {
      const b = slowCleanupBench(t);
      const running = await startBench(t, b, ["--timeout-build", "3"]);
      // startBench already confirmed the 3 SIGTERM-ignoring descendants; avoid spawning `ps` inside the 750 ms grace window.
      await waitFor("the compile limit passed and cleanup is running", () => existsSync(b.termSeen), 30_000, 10);

      running.child.kill(signal);
      const result = await running.finished;

      assert.equal(result.code, 130, result.stderr);
      assert.deepEqual(markerProcesses(b.marker), []);
      const runDir = runDirOf(b.project);
      const record = runRecord(b.project);
      assert.equal(record.interrupt?.signal, signal);
      assert.equal(record.interrupt?.during, "baseline");
      assert.equal(record.interrupt?.attempt, "baseline/attempts/0001");
      assert.equal(record.baseline, null);
      assert.equal(record.outcome?.exitCode, 130);
      assert.doesNotMatch(result.stderr, /invalid run/);
      const compile = readJson<{ process: { termination: string } }>(join(runDir, "baseline", "attempts", "0001", "compile.json"));
      assert.equal(compile.process.termination, "external-deadline");
      assert.ok(record.mutants.length > 0);
      for (const entry of record.mutants) {
        const verdict = readJson<{ state: string; interruptedBy: string }>(join(runDir, entry.dir, "verdict.json"));
        assert.equal(verdict.state, "Pending");
        assert.equal(verdict.interruptedBy, signal);
      }
    });
  }

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    it(`${signal} while reading the attempt number: no attempt directory is created, code 130`, async (t) => {
      const project = projectDir(t, "b3-boundary");
      const gate = join(project, "stall");
      const running = startCli(["run", "--sdk", stubSdk(t)], {
        cwd: project,
        env: { NODE_OPTIONS: `--import=${STALL}`, MUTAMONKEY_TEST_STALL_LISTING: gate },
      });
      t.after(() => running.child.kill("SIGKILL"));
      await waitFor("reading the attempt number held", () => existsSync(`${gate}.reached`));

      running.child.kill(signal);
      await waitFor("the signal notice", () => new RegExp(`received ${signal}`).test(running.stderrSoFar()));
      writeFileSync(`${gate}.release`, "");
      const result = await running.finished;

      assert.equal(result.code, 130, result.stderr);
      const runDir = runDirOf(project);
      assert.equal(existsSync(join(runDir, "baseline")), false, "no attempt directory may be created after the signal");
      const record = runRecord(project);
      assert.equal(record.interrupt?.signal, signal);
      assert.equal(record.interrupt?.during, null);
      assert.equal(record.interrupt?.attempt, null);
      assert.ok(record.mutants.length > 0);
      for (const entry of record.mutants) {
        const verdict = readJson<{ state: string; reason: string }>(join(runDir, entry.dir, "verdict.json"));
        assert.equal(verdict.state, "Pending");
        assert.match(verdict.reason, /before the baseline/);
      }
    });
  }

  it("a second signal during cleanup is recorded and ignored, and the run directory stays consistent", { skip: SKIP_WITHOUT_PS }, async (t) => {
    const b = bench(t, { ignoreTerm: true });
    const running = await startBench(t, b);

    running.child.kill("SIGINT");
    await waitFor("the first signal notice", () => /received SIGINT/.test(running.stderrSoFar()));
    running.child.kill("SIGTERM");
    const result = await running.finished;

    assert.equal(result.code, 130, result.stderr);
    assert.match(result.stderr, /received SIGTERM during cleanup/);
    assert.deepEqual(markerProcesses(b.marker), []);
    const runDir = runDirOf(b.project);
    const record = runRecord(b.project);
    assert.equal(record.interrupt?.signal, "SIGINT");
    assert.deepEqual(record.interrupt?.later.map((later) => later.signal), ["SIGTERM"]);
    assert.notEqual(record.finishedAt, null);
    assert.equal(existsSync(join(runDir, "run.json.tmp")), false);
    // The stub ignores SIGTERM, so it died only from SIGKILL after the boundary's grace period.
    const compile = readJson<{ process: { termination: string; signal: string | null; durationMs: number } }>(
      join(runDir, "baseline", "attempts", "0001", "compile.json"),
    );
    assert.equal(compile.process.termination, "aborted");
    assert.equal(compile.process.signal, "SIGKILL");
    const mutant = record.mutants[0];
    assert.ok(mutant !== undefined);
    assert.equal(readJson<{ state: string }>(join(runDir, mutant.dir, "verdict.json")).state, "Pending");
    assert.ok(readJson<Mutant>(join(runDir, mutant.dir, "mutant.json")).id.length > 0);
    assert.ok(readFileSync(join(runDir, "run.json"), "utf8").endsWith("}\n"));
  });
});
