import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { PlannedMutant } from "../../src/mutation/selection.ts";
import type { TimeoutCheck, Verdict } from "../../src/run/classify.ts";
import { TEST_CACHE_HOME, binPath, projectDir } from "../helpers/cli.ts";
import { readJson, runDirOf, runRecord } from "../helpers/fake-run.ts";
import { installedSdk } from "../helpers/real-sdk.ts";
import { developerKey, isSimulator, isSimulatorOrClient, isTestClient, leftovers, processes } from "../helpers/sdk-processes.ts";

// Slow test on the real SDK (`npm run test:sdk`): a series of mutants of the B3 fixture extended with source/Series.mc,
// with a real timeout. The process table is sampled during the run to check cleanup after every attempt.
const DEVICE = "venu441mm";
const sdk = process.platform === "darwin" ? installedSdk(DEVICE) : null;
const SAMPLE_MS = 200;
// The fixture tests take about 2.5 s; the loop mutant hangs until the limit.
const TEST_TIMEOUT_SECONDS = "10";

type Sample = { readonly simulators: readonly number[]; readonly clients: readonly number[] };

type ProcessJson = { pid: number; termination: string; exitCode: number | null; signal: string | null; leftoverKilled: boolean; durationMs: number };
type TestsJson = { kind: string; process?: ProcessJson; simulator: { tmpDir: string; stop: ProcessJson } | null };
type AttemptJson = { purpose: { role: string }; provenance: { sdk: { dir: string; version: string | null } } };
type MutantVerdict = Verdict & { attempts: readonly string[]; timeoutCheck: TimeoutCheck | null };

async function runSampled(args: readonly string[], cwd: string): Promise<{ code: number | null; stdout: string; stderr: string; samples: Sample[] }> {
  const child = spawn(process.execPath, [binPath("mutamonkey"), ...args], {
    cwd,
    env: { ...process.env, XDG_CACHE_HOME: TEST_CACHE_HOME },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  const samples: Sample[] = [];
  const sample = (): void => {
    const table = processes();
    samples.push({ simulators: table.filter(isSimulator).map((p) => p.pid), clients: table.filter(isTestClient).map((p) => p.pid) });
  };
  const timer = setInterval(sample, SAMPLE_MS);
  const code = await new Promise<number | null>((done) => child.on("close", done));
  clearInterval(timer);
  sample();
  return { code, stdout, stderr, samples };
}

// All attempt directories of the run: baseline, control baselines and mutant attempts.
function attemptDirs(runDir: string): readonly string[] {
  const under = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).toSorted().map((name) => join(dir, name)) : []);
  const mutants = under(join(runDir, "mutants")).flatMap((dir) => under(join(dir, "attempts")));
  return [...under(join(runDir, "baseline", "attempts")), ...under(join(runDir, "control-baseline", "attempts")), ...mutants];
}

describe("run: a series of mutants on the real SDK", { skip: sdk === null ? `no local SDK with device ${DEVICE} on macOS` : false }, () => {
  it("Killed, Survived and Timeout in one series, and no SDK process stays after any attempt", { timeout: 900_000 }, async (t) => {
    const sdkDir = sdk ?? "";
    const before = processes();
    assert.deepEqual(before.filter(isSimulatorOrClient), [], "a simulator or monkeydo already runs before the test");
    const project = projectDir(t, "b3-series");

    const args = ["run", "--sdk", sdkDir, "--key", developerKey(projectDir(t)), "--timeout-test", TEST_TIMEOUT_SECONDS];
    const result = await runSampled(args, project);
    t.diagnostic(`stdout:\n${result.stdout}`);
    if (result.stderr !== "") t.diagnostic(`stderr:\n${result.stderr}`);
    assert.doesNotMatch(result.stdout + result.stderr, /simulator port \d+ is used by another process/, "a foreign process took a session port during the run");
    assert.equal(result.code, 0, result.stderr);

    const runDir = runDirOf(project);
    const record = runRecord(project);
    const states = Object.fromEntries(
      record.mutants.flatMap((entry) => {
        const mutant = readJson<PlannedMutant>(join(runDir, entry.dir, "mutant.json"));
        // The >= → < replacements are silenced in the fixture config (Ignored, without attempts).
        if (mutant.disposition.state === "Ignored") return [];
        const verdict = readJson<MutantVerdict>(join(runDir, entry.dir, "verdict.json"));
        return [[`${mutant.edit.path}:${mutant.location.line}`, { state: verdict.state, attempts: verdict.attempts, check: verdict.timeoutCheck }]];
      }),
    );
    assert.deepEqual(states, {
      "source/GoalBoundary.mc:5": { state: "Killed", attempts: ["attempts/0001"], check: null },
      "source/Series.mc:5": { state: "Survived", attempts: ["attempts/0001"], check: null },
      "source/Series.mc:9": { state: "Killed", attempts: ["attempts/0001"], check: null },
      "source/Series.mc:16": {
        state: "Timeout",
        attempts: ["attempts/0001", "attempts/0002"],
        check: { triggeredBy: "attempts/0001", retry: "attempts/0002", controlBaseline: "control-baseline/attempts/0001" },
      },
    });

    const attempts = attemptDirs(runDir).map((dir) => ({
      dir: dir.slice(runDir.length + 1),
      ...readJson<AttemptJson>(join(dir, "attempt.json")),
      tests: readJson<TestsJson>(join(dir, "tests.json")),
      privateState: existsSync(join(dir, "simulator-tmp", "com.garmin.connectiq", "GARMIN")),
    }));
    t.diagnostic(
      "attempts:\n" +
        attempts
          .map(({ dir, purpose, tests }) => {
            const client = tests.process;
            const sim = tests.simulator?.stop;
            return (
              `${dir} (${purpose.role}): client ${client?.termination} code ${client?.exitCode} signal ${client?.signal} ${client?.durationMs} ms, ` +
              `simulator pid ${sim?.pid} ${sim?.termination} leftoverKilled ${sim?.leftoverKilled}`
            );
          })
          .join("\n"),
    );
    assert.equal(attempts.length, 7, "baseline, 4 attempts, a retry and a control baseline");
    assert.equal(record.sdkVersion, "9.2.0");
    for (const attempt of attempts) {
      assert.equal(attempt.tests.simulator?.stop.termination, "owner-stop", attempt.dir);
      assert.ok(attempt.privateState, `${attempt.dir}: simulator state in a private TMPDIR`);
      assert.deepEqual(attempt.provenance.sdk, { dir: sdkDir, version: "9.2.0" }, attempt.dir);
    }

    const recorded = new Set(attempts.map((attempt) => attempt.tests.simulator?.stop.pid));
    const seen = new Set(result.samples.flatMap((sample) => sample.simulators));
    assert.deepEqual([...seen].toSorted(), [...recorded].toSorted(), "the sampled simulators are exactly those from tests.json");
    for (const [index, sample] of result.samples.entries()) {
      assert.ok(sample.simulators.length <= 1, `sample ${index}: several simulators at once ${sample.simulators.join(", ")}`);
      assert.ok(sample.clients.length <= 1, `sample ${index}: several test clients at once ${sample.clients.join(", ")}`);
    }
    const lifetimes = [...seen].map((pid) => ({
      pid,
      first: result.samples.findIndex((sample) => sample.simulators.includes(pid)),
      last: result.samples.findLastIndex((sample) => sample.simulators.includes(pid)),
    }));
    for (const [current, next] of lifetimes.toSorted((a, b) => a.first - b.first).map((life, i, all) => [life, all[i + 1]] as const)) {
      if (next !== undefined) assert.ok(current.last < next.first, `simulator ${current.pid} still lived when ${next.pid} started`);
    }
    for (const client of new Set(result.samples.flatMap((sample) => sample.clients))) {
      const sessions = new Set(result.samples.filter((sample) => sample.clients.includes(client)).flatMap((sample) => sample.simulators));
      assert.ok(sessions.size <= 1, `test client ${client} outlived its simulator session: ${[...sessions].join(", ")}`);
    }
    t.diagnostic(`ps samples: ${result.samples.length}, simulators: ${seen.size}, test clients: ${new Set(result.samples.flatMap((s) => s.clients)).size}`);
    assert.deepEqual(leftovers(sdkDir, before), [], "SDK processes remained after the run");
  });
});
