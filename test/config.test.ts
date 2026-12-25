import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cpSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { RunInvocation } from "../src/invocation.ts";
import type { MutationPlan } from "../src/plan.ts";
import { defaultOutOf, projectDir, runCli, stubSdk } from "./helpers/cli.ts";
import { fakeRun, runRecord } from "./helpers/fake-run.ts";
import { completeRun } from "./helpers/study-runs.ts";

const INPUT_ERROR = 4;
const INVALID_RUN = 3;

// `run` stores the resolved configuration in run.json before the baseline starts. A baseline rejected by the compiler
// ends the run with code 3 without any mutant attempt, so the test checks only the merging.
function resolvedRun(t: TestContext, args: readonly string[], cwd: string, project = cwd): RunInvocation {
  const result = fakeRun(t, args, { cwd, program: { compile: ["compile-error-100"] } });
  assert.equal(result.code, INVALID_RUN, result.stderr);
  return runRecord(project).invocation;
}

describe("config validation", () => {
  it("a config without configVersion exits with code 4 and names the field", (t) => {
    const result = runCli(["plan"], { cwd: projectDir(t, "missing-config-version") });

    assert.equal(result.code, INPUT_ERROR);
    assert.match(result.stderr, /configVersion: missing required field/);
  });

  it("an unsupported configVersion exits with code 4", (t) => {
    const result = runCli(["plan"], { cwd: projectDir(t, "unsupported-config-version") });

    assert.equal(result.code, INPUT_ERROR);
    assert.match(result.stderr, /configVersion: unsupported config version/);
  });

  it("an exclusion without a reason or with an empty one exits with code 4", (t) => {
    const result = runCli(["plan"], { cwd: projectDir(t, "exclude-without-reason") });

    assert.equal(result.code, INPUT_ERROR);
    assert.match(result.stderr, /exclude\[0\]\.reason: a non-empty exclusion reason/);
    assert.match(result.stderr, /exclude\[1\]\.reason: a non-empty exclusion reason/);
  });

  it("an equivalence entry without a reason exits with code 4", (t) => {
    const result = runCli(["run"], { cwd: projectDir(t, "equivalent-without-reason") });

    assert.equal(result.code, INPUT_ERROR);
    assert.match(result.stderr, /equivalent\[0\]\.reason: a non-empty equivalence reason/);
  });

  it("an unknown config field exits with code 4 instead of being silently ignored", (t) => {
    const result = runCli(["plan"], { cwd: projectDir(t, "unknown-field") });

    assert.equal(result.code, INPUT_ERROR);
    assert.match(result.stderr, /devcie: unknown field/);
  });

  it("invalid JSON exits with code 4 and names the file", (t) => {
    const result = runCli(["plan"], { cwd: projectDir(t, "invalid-json") });

    assert.equal(result.code, INPUT_ERROR);
    assert.match(result.stderr, /mutamonkey\.config\.json is not valid JSON/);
  });

  it("an explicitly given config file that does not exist exits with code 4", (t) => {
    const result = runCli(["plan", "--config", "missing.json", "--device", "d", "--sdk", "s"], { cwd: projectDir(t) });

    assert.equal(result.code, INPUT_ERROR);
    assert.match(result.stderr, /cannot read config file/);
  });

  it("a project directory that does not exist exits with code 4", (t) => {
    const result = runCli(["plan", "--project", "missing", "--device", "d", "--sdk", "s"], { cwd: projectDir(t) });

    assert.equal(result.code, INPUT_ERROR);
    assert.match(result.stderr, /project directory does not exist/);
  });
});

describe("required --device and --sdk", () => {
  for (const command of ["plan", "run"]) {
    it(`${command} without a device and SDK in flags and config exits with code 4`, (t) => {
      const result = runCli([command], { cwd: projectDir(t) });

      assert.equal(result.code, INPUT_ERROR);
      assert.match(result.stderr, /--device/);
      assert.match(result.stderr, /--sdk/);
    });
  }

  it("a missing device alone exits with code 4 and does not blame the SDK", (t) => {
    const result = runCli(["plan"], { cwd: projectDir(t, "sdk-only-config") });

    assert.equal(result.code, INPUT_ERROR);
    assert.match(result.stderr, /--device/);
    assert.doesNotMatch(result.stderr, /--sdk/);
  });

  it("a missing SDK alone exits with code 4 and does not blame the device", (t) => {
    const result = runCli(["plan"], { cwd: projectDir(t, "device-only-config") });

    assert.equal(result.code, INPUT_ERROR);
    assert.match(result.stderr, /--sdk/);
    assert.doesNotMatch(result.stderr, /--device/);
  });

  it("flags fill in the missing config fields", (t) => {
    const sdk = stubSdk(t);

    const invocation = resolvedRun(t, ["--sdk", sdk], projectDir(t, "b3-boundary"));

    assert.equal(invocation.study.device, "venu441mm");
    assert.equal(invocation.study.sdk, sdk);
  });

  it("report requires no device or SDK: the error is about the run directory, not missing settings", (t) => {
    const result = runCli(["report", "--run", "runs/1"], { cwd: projectDir(t) });

    assert.equal(result.code, INPUT_ERROR);
    assert.match(result.stderr, /not a run directory/);
    assert.doesNotMatch(result.stderr, /device|sdk/i);
  });
});

describe("merging config with flags", () => {
  it("a valid config file reaches the resolved result in run.json", (t) => {
    const cwd = projectDir(t, "full-config");
    stubSdk(t, cwd);

    const invocation = resolvedRun(t, [], cwd);

    assert.equal(invocation.study.project, cwd);
    assert.equal(invocation.study.configPath, join(cwd, "mutamonkey.config.json"));
    assert.equal(invocation.study.device, "venu441mm");
    assert.equal(invocation.study.sdk, join(cwd, "ConnectIQ/Sdks/stub-sdk"));
    assert.equal(invocation.key, join(cwd, "keys/developer_key.der"));
    assert.deepEqual(invocation.study.scope, ["source/"]);
    assert.equal(invocation.study.limit, 20);
    assert.equal(invocation.study.out, defaultOutOf(cwd));
    assert.deepEqual(invocation.timeouts, { buildSeconds: 60, startSeconds: 30, testSeconds: 45 });
    assert.deepEqual(invocation.study.compile, { typeCheckLevel: 3, optimization: 0 });
    assert.deepEqual(invocation.study.tests, { sources: ["test/"], helpers: ["test/Helpers.mc"] });
    assert.deepEqual(invocation.study.exclude.map((entry) => entry.target), ["operator", "id"]);
    assert.equal(invocation.study.equivalent.length, 1);
    assert.deepEqual(invocation.reportFormats, ["json", "html"]);
  });

  it("flags override file values and the remaining values stay from the file", (t) => {
    const cwd = projectDir(t, "full-config");
    stubSdk(t, cwd);

    const invocation = resolvedRun(
      t,
      ["--device", "fenix7", "--limit", "5", "--scope", "source/a.mc,source/b/", "--timeout-build", "90", "--report", "terminal"],
      cwd,
    );

    assert.equal(invocation.study.device, "fenix7");
    assert.equal(invocation.study.limit, 5);
    assert.deepEqual(invocation.study.scope, ["source/a.mc", "source/b/"]);
    assert.deepEqual(invocation.reportFormats, ["terminal"]);
    assert.deepEqual(invocation.timeouts, { buildSeconds: 90, startSeconds: 30, testSeconds: 45 });
    assert.equal(invocation.study.sdk, join(cwd, "ConnectIQ/Sdks/stub-sdk"));
    assert.deepEqual(invocation.study.compile, { typeCheckLevel: 3, optimization: 0 });
  });

  it("flags work without a config file and set the defaults", (t) => {
    const sdk = stubSdk(t);

    const invocation = resolvedRun(t, ["--device", "venu441mm", "--sdk", sdk], projectDir(t, "root-source-path"));

    assert.equal(invocation.study.configPath, null);
    assert.equal(invocation.study.sdk, sdk);
    assert.equal(invocation.study.limit, null);
    assert.equal(invocation.study.scope, null);
    assert.deepEqual(invocation.study.exclude, []);
  });

  it("plan accepts --json and requires no config file", (t) => {
    const cwd = projectDir(t, "root-source-path");

    const result = runCli(["plan", "--device", "venu441mm", "--sdk", stubSdk(t), "--json"], { cwd });

    assert.equal(result.code, 0, result.stderr);
    const plan = JSON.parse(result.stdout) as MutationPlan;
    assert.equal(plan.device, "venu441mm");
    assert.equal(plan.catalogue.version, "initial-1");
    assert.deepEqual(plan.mutants, []);
  });

  it("flag paths are resolved against cwd, while --out and --project work independently of it", (t) => {
    const cwd = projectDir(t);
    const project = projectDir(t, "root-source-path");
    stubSdk(t, cwd);

    const result = runCli(
      ["plan", "--project", project, "--device", "venu441mm", "--sdk", "ConnectIQ/Sdks/stub-sdk", "--out", "results", "--json"],
      { cwd },
    );

    assert.equal(result.code, 0, result.stderr);
    const plan = JSON.parse(result.stdout) as MutationPlan;
    assert.ok(plan.runDir.startsWith(join(cwd, "results")), plan.runDir);
    assert.equal(existsSync(join(project, ".mutamonkey")), false, "the run directory is created under --out, not in the project");
  });

  it("--config points to another file, and its paths are resolved against that file's directory", (t) => {
    const cwd = projectDir(t, "b3-boundary");
    const configDir = projectDir(t, "full-config");
    stubSdk(t, configDir);

    const invocation = resolvedRun(t, ["--config", join(configDir, "mutamonkey.config.json")], cwd);

    assert.equal(invocation.study.project, cwd);
    assert.equal(invocation.study.sdk, join(configDir, "ConnectIQ/Sdks/stub-sdk"));
  });

  it("run parses the full set of flags from the D1 contract", (t) => {
    const invocation = resolvedRun(
      t,
      [
        "--device", "venu441mm", "--sdk", stubSdk(t), "--key", "/keys/dev.der",
        "--timeout-build", "60", "--timeout-start", "30.5", "--timeout-test", "45",
        "--keep-workspaces", "--no-color", "--quiet", "--limit", "7",
      ],
      projectDir(t, "root-source-path"),
    );

    assert.equal(invocation.key, "/keys/dev.der");
    assert.deepEqual(invocation.timeouts, { buildSeconds: 60, startSeconds: 30.5, testSeconds: 45 });
    assert.deepEqual([invocation.keepWorkspaces, invocation.noColor, invocation.quiet], [true, true, true]);
    assert.deepEqual(invocation.reportFormats, ["terminal", "json", "html"]);
  });

  it("report resolves --run against cwd and writes only the --format formats", (t) => {
    const run = completeRun(t, { args: ["--report", "terminal"] });
    const cwd = projectDir(t);
    cpSync(run.runDir, join(cwd, "runs", "previous"), { recursive: true });

    const result = runCli(["report", "--run", "runs/previous", "--format", "json"], { cwd });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(existsSync(join(cwd, "runs", "previous", "report.json")), true);
    assert.equal(existsSync(join(cwd, "runs", "previous", "report.html")), false);
  });
});

describe("invalid arguments", () => {
  const base = ["--device", "d", "--sdk", "s"];
  const cases: readonly { name: string; args: readonly string[]; stderr: RegExp }[] = [
    { name: "missing command", args: [], stderr: /missing command/ },
    { name: "unknown command", args: ["mutate"], stderr: /unknown command: mutate/ },
    { name: "unknown flag", args: ["plan", ...base, "--bogus"], stderr: /--bogus/ },
    { name: "a run flag passed to plan", args: ["plan", ...base, "--quiet"], stderr: /--quiet/ },
    { name: "a flag without a value", args: ["plan", "--device"], stderr: /--device/ },
    { name: "a limit with a suffix", args: ["plan", ...base, "--limit", "10abc"], stderr: /--limit/ },
    { name: "a zero limit", args: ["plan", ...base, "--limit", "0"], stderr: /--limit/ },
    { name: "a threshold above 100", args: ["run", ...base, "--threshold", "101"], stderr: /--threshold/ },
    { name: "a zero timeout", args: ["run", ...base, "--timeout-test", "0"], stderr: /--timeout-test/ },
    { name: "an unknown report format", args: ["run", ...base, "--report", "terminal,xml"], stderr: /--report/ },
    { name: "an empty scope list item", args: ["plan", ...base, "--scope", "a,,b"], stderr: /--scope/ },
    { name: "report without --run", args: ["report"], stderr: /--run/ },
    { name: "a positional argument", args: ["plan", ...base, "extra"], stderr: /plan/ },
  ];

  for (const { name, args, stderr } of cases) {
    it(`${name} exits with code 4`, (t) => {
      const result = runCli(args, { cwd: projectDir(t) });

      assert.equal(result.code, INPUT_ERROR);
      assert.match(result.stderr, stderr);
    });
  }
});
