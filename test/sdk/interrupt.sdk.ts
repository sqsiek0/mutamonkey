import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { defaultOutOf, projectDir, startCli } from "../helpers/cli.ts";
import { readJson, runDirOf, runRecord } from "../helpers/fake-run.ts";
import { installedSdk } from "../helpers/real-sdk.ts";
import { developerKey, isSimulator, isSimulatorOrClient, isTestClient, leftovers, portListening, processes } from "../helpers/sdk-processes.ts";
import { waitFor } from "../helpers/wait.ts";

// Slow test on the real SDK (`npm run test:sdk`): SIGINT during a mutant's test phase leaves no simulator or monkeydo.
const DEVICE = "venu441mm";
const sdk = process.platform === "darwin" ? installedSdk(DEVICE) : null;
type ProcessJson = { termination: string; signal: string | null; leftoverKilled: boolean; durationMs: number };

describe("run: interruption on the real SDK", { skip: sdk === null ? `no local SDK with device ${DEVICE} on macOS` : false }, () => {
  it("SIGINT during a mutant's test phase: code 130, Pending, no simulator or monkeydo", { timeout: 300_000 }, async (t) => {
    const sdkDir = sdk ?? "";
    const before = processes();
    assert.deepEqual(before.filter(isSimulatorOrClient), [], "a simulator or monkeydo already runs before the test");
    const project = projectDir(t, "b3-series");

    const running = startCli(["run", "--sdk", sdkDir, "--key", developerKey(projectDir(t)), "--timeout-test", "10"], { cwd: project });
    // A failing test: first the tool's own cleanup, so no simulator stays.
    t.after(async () => {
      running.child.kill("SIGINT");
      await Promise.race([running.finished, new Promise((resolve) => setTimeout(resolve, 10_000))]);
      running.child.kill("SIGKILL");
    });
    // A recursive read races with the run removing session links and working copies, so a listing error means "not yet".
    const mutantLog = (): boolean => {
      try {
        return readdirSync(defaultOutOf(project), { recursive: true }).some((path) =>
          /\/mutants\/.*\/attempts\/0001\/tests\.stdout\.log$/.test(`/${String(path)}`),
        );
      } catch {
        return false;
      }
    };
    await waitFor("the mutant test client", () => mutantLog() && processes().some(isTestClient), 180_000, 50);
    const alive = processes();
    assert.ok(alive.some(isSimulator), "the simulator runs at the moment of the signal");
    running.child.kill("SIGINT");
    const result = await running.finished;
    t.diagnostic(`stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);

    assert.equal(result.code, 130, result.stderr);
    assert.equal(result.signal, null);
    assert.deepEqual(leftovers(sdkDir, before), [], "SDK processes remained after the interruption");

    const runDir = runDirOf(project);
    const record = runRecord(project);
    assert.equal(record.interrupt?.signal, "SIGINT");
    assert.equal(record.interrupt?.during, "mutant");
    const states = record.mutants.map((entry) => readJson<{ state: string; attempts: string[] }>(join(runDir, entry.dir, "verdict.json")));
    // Mutants silenced by the config are Ignored from the plan; the interruption concerns only those selected for attempts.
    const tried = states.filter((verdict) => verdict.state !== "Ignored");
    assert.ok(tried.length > 0 && tried.length < states.length, "the fixture has selected and silenced mutants");
    assert.deepEqual(new Set(tried.map((verdict) => verdict.state)), new Set(["Pending"]));
    assert.equal(record.outcome?.counts?.Pending, tried.length);
    assert.equal(record.outcome?.counts?.Ignored, states.length - tried.length);
    const attempt = record.interrupt?.attempt ?? "";
    const tests = readJson<{ process: ProcessJson; simulator: { port: number; stop: ProcessJson } | null }>(join(runDir, attempt, "tests.json"));
    t.diagnostic(`interrupted attempt ${attempt}: client ${JSON.stringify(tests.process)}, simulator ${JSON.stringify(tests.simulator?.stop)}`);
    assert.equal(tests.process.termination, "aborted");
    assert.equal(tests.simulator?.stop.termination, "aborted");
    assert.equal(portListening(tests.simulator?.port ?? 0), false, "the session port still listens after the interruption");
  });

  // The hidden simulator is started by Launch Services, not as our child; a signal while it is still starting must not
  // leave it running. The signal goes as soon as `open` runs for the baseline session, before the simulator listens.
  it("SIGINT while the simulator starts: code 130, no simulator left", { timeout: 300_000 }, async (t) => {
    const sdkDir = sdk ?? "";
    const before = processes();
    assert.deepEqual(before.filter(isSimulatorOrClient), [], "a simulator or monkeydo already runs before the test");
    const project = projectDir(t, "b3-series");

    const running = startCli(["run", "--sdk", sdkDir, "--key", developerKey(projectDir(t))], { cwd: project });
    t.after(async () => {
      running.child.kill("SIGINT");
      await Promise.race([running.finished, new Promise((resolve) => setTimeout(resolve, 10_000))]);
      running.child.kill("SIGKILL");
    });
    const launching = (): boolean => {
      try {
        return readdirSync(defaultOutOf(project), { recursive: true }).some((path) =>
          /\/baseline\/attempts\/0001\/simulator-tmp\/launcher\.stdout\.log$/.test(`/${String(path)}`),
        );
      } catch {
        return false;
      }
    };
    await waitFor("the baseline simulator launch", launching, 180_000, 10);
    running.child.kill("SIGINT");
    const result = await running.finished;
    t.diagnostic(`stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);

    assert.equal(result.code, 130, result.stderr);
    assert.equal(runRecord(project).interrupt?.during, "baseline");
    // A simulator that Launch Services was still starting at the signal would appear only after it: look for a while.
    for (let check = 0; check < 5; check += 1) {
      assert.deepEqual(leftovers(sdkDir, before), [], "SDK processes remained after the interruption");
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  });
});
