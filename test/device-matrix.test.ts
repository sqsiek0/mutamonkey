import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { RunReport } from "../src/report/model.ts";
import { REPO_ROOT, projectDir, stubSdk } from "./helpers/cli.ts";
import { waitFor } from "./helpers/wait.ts";

function runMatrix(out: string, ...args: string[]) {
  const run = spawnSync(process.execPath, ["scripts/device-matrix.ts", "--out", out, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.ifError(run.error);
  return run;
}

function rootOf(out: string, stdout: string): string {
  const root = stdout.match(/^Matrix artifacts: (.+)$/m)?.[1];
  assert.ok(root, stdout);
  assert.ok(readdirSync(out).some(entry => join(out, entry) === root));
  return root;
}

test("the fixture runs the built CLI on each device and keeps the separate denominators", t => {
  const out = projectDir(t);
  const run = runMatrix(out, "--fixture", "--devices", "venu441mm,fenix7");
  assert.equal(run.status, 0, run.stderr);
  const root = rootOf(out, run.stdout);
  const summary = readFileSync(join(root, "summary.txt"), "utf8");
  assert.equal(summary, "Fixture replay (recorded toolchain)\nvenu441mm: 1/1 (100.00%)\nfenix7: 1/2 (50.00%)\n");
  assert.ok(run.stdout.endsWith("venu441mm: 1/1 (100.00%)\nfenix7: 1/2 (50.00%)\n"));
  const matrix: { devices: { device: string; report: string; exitCode: number }[] } =
    JSON.parse(readFileSync(join(root, "matrix.json"), "utf8"));
  assert.deepEqual(matrix.devices.map(({ device }) => device), ["venu441mm", "fenix7"]);
  for (const { device, report, exitCode } of matrix.devices) {
    assert.equal(exitCode, 0);
    const runDir = join(root, "devices", device, "runs");
    const runs = readdirSync(runDir);
    assert.equal(runs.length, 1);
    const [runId] = runs;
    assert.ok(runId);
    const path = join(runDir, runId, "report.json");
    assert.equal(join(root, report), path);
    const saved: RunReport = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(saved.run.device, device);
    assert.equal(saved.outcome.completeness, "complete");
  }

  // Fail before invoking the SDK. Even the same device under the same output parent has no report in this invocation.
  const retry = runMatrix(out, "--devices", "fenix7,venu441mm", "--project", join(out, "missing project"),
    "--sdk", join(out, "missing sdk"), "--key", join(out, "missing key"));
  assert.equal(retry.status, 1, retry.stdout);
  const retryRoot = rootOf(out, retry.stdout);
  assert.notEqual(retryRoot, root);
  assert.equal(readFileSync(join(root, "summary.txt"), "utf8"), summary);
  assert.equal(readFileSync(join(retryRoot, "summary.txt"), "utf8"),
    "Local Connect IQ SDK\nfenix7: missing report\nvenu441mm: missing report\n");
  for (const device of ["fenix7", "venu441mm"]) {
    assert.match(readFileSync(join(retryRoot, "devices", device, "stderr.log"), "utf8"), /project directory does not exist/);
  }
});

test("an unsupported device leaves a missing row and the next device still runs", t => {
  const run = runMatrix(projectDir(t), "--fixture", "--devices", "unknown,fenix7");
  assert.equal(run.status, 1, run.stderr);
  assert.ok(run.stdout.endsWith("unknown: missing report\nfenix7: 1/2 (50.00%)\n"), run.stdout);
});

test("rejects unsafe and duplicate device IDs before creating artifacts", t => {
  const out = projectDir(t);
  for (const devices of ["", "fenix7,", "../fenix7", "foo\\bar", "fenix7,fenix7"]) {
    const run = runMatrix(out, "--fixture", "--devices", devices);
    assert.equal(run.status, 2);
    assert.match(run.stderr, /distinct device IDs/);
  }
  assert.equal(runMatrix(out, "--fixture", "--devices", "fenix7", "--devices", "venu441mm").status, 2);
  assert.deepEqual(readdirSync(out), []);
});

test("SDK mode rejects output within the project before creating artifacts", t => {
  const project = projectDir(t);
  const existing = join(project, "existing");
  mkdirSync(existing);
  const args = ["--devices", "fenix7", "--project", project, "--sdk", "unused-sdk", "--key", "unused-key"];
  for (const out of [project, existing, join(existing, "new", "nested")]) {
    const run = runMatrix(out, ...args);
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, /--out must be outside --project/);
    assert.equal(run.stdout, "");
  }
  assert.deepEqual(readdirSync(project), ["existing"]);
  assert.deepEqual(readdirSync(existing), []);
});

test("SDK mode resolves symlinks in project and output paths with missing descendants", t => {
  const base = projectDir(t);
  const project = join(base, "watch");
  const sibling = join(base, "watch-artifacts");
  const projectLink = join(base, "project-link");
  const siblingLink = join(base, "output-link");
  mkdirSync(project);
  mkdirSync(sibling);
  symlinkSync(project, projectLink, "dir");
  symlinkSync(sibling, siblingLink, "dir");
  const args = ["--devices", "fenix7", "--sdk", "unused-sdk", "--key", "unused-key"];

  for (const [input, out] of [[project, join(projectLink, "new", "nested")], [projectLink, join(project, "new")]] as const) {
    const run = runMatrix(out, "--project", input, ...args);
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, /--out must be outside --project/);
  }
  assert.deepEqual(readdirSync(project), []);
  const allowed = runMatrix(join(siblingLink, "new", "nested"), "--project", projectLink, ...args);
  assert.equal(allowed.status, 1, allowed.stderr);
  const root = rootOf(join(sibling, "new", "nested"), allowed.stdout);
  assert.match(readFileSync(join(root, "devices", "fenix7", "stderr.log"), "utf8"), /no Jungle file/);
  assert.deepEqual(readdirSync(project), []);
});

test("rejects invalid matrix flags without creating output", t => {
  const base = projectDir(t);
  const out = join(base, "unused");
  const sdkArgs = ["--project", base, "--sdk", "unused-sdk"];
  const missingKey = runMatrix(out, "--devices", "fenix7", ...sdkArgs);
  assert.equal(missingKey.status, 2);
  assert.match(missingKey.stderr, /SDK mode requires --project, --sdk and --key/);
  const fixtureWithSdk = runMatrix(out, "--fixture", "--devices", "fenix7", ...sdkArgs);
  assert.equal(fixtureWithSdk.status, 2);
  assert.match(fixtureWithSdk.stderr, /omit --project, --sdk and --key/);
  const unknown = runMatrix(out, "--devices", "fenix7", "--unknown");
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /Unknown option '--unknown'/i);
  assert.deepEqual(readdirSync(base), []);
});

test("SDK mode clears inherited replay settings and stops before the next device on SIGTERM", async t => {
  const project = projectDir(t, "b3-boundary");
  const sdk = stubSdk(t);
  const out = projectDir(t);
  const started = join(out, "compiler-started");
  writeFileSync(join(sdk, "bin", "monkeyc"), '#!/bin/sh\n: > "$MATRIX_TEST_COMPILER_STARTED"\nexec sleep 60\n', { mode: 0o755 });
  const runner = spawn(process.execPath, [
    "scripts/device-matrix.ts", "--out", out, "--devices", "venu441mm,fenix7",
    "--project", project, "--sdk", sdk, "--key", join(out, "unused-key"),
  ], {
    cwd: REPO_ROOT,
    env: { ...process.env, MUTAMONKEY_FAKE_TOOLCHAIN: join(out, "missing-replay.json"), MATRIX_TEST_COMPILER_STARTED: started },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 45_000,
  });
  let stdout = "";
  let stderr = "";
  runner.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  runner.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const closed = once(runner, "close");
  try {
    // The marker can only come from the stub compiler. An inherited replay setting would fail before running it.
    await waitFor("stub compiler start or runner exit", () => existsSync(started) || runner.exitCode !== null || runner.signalCode !== null);
    assert.ok(existsSync(started), stdout + stderr);
    assert.ok(runner.kill("SIGTERM"));
    assert.deepEqual(await closed, [130, null], stdout + stderr);
    const root = rootOf(out, stdout);
    const matrix = JSON.parse(readFileSync(join(root, "matrix.json"), "utf8"));
    assert.equal(matrix.interrupted, true);
    assert.equal(matrix.devices[0].exitCode, 130);
    assert.deepEqual(matrix.devices[1], {
      device: "fenix7", exitCode: null, signal: null, report: null,
      result: { kind: "unavailable", reason: "missing report" },
    });
    assert.deepEqual(readdirSync(join(root, "devices")), ["venu441mm"]);
  } finally {
    if (runner.exitCode === null && runner.signalCode === null) runner.kill("SIGTERM");
    await closed;
  }
});
