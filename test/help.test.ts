import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { binPath, projectDir, runCli, type BinName } from "./helpers/cli.ts";

const EXIT_CODES = [0, 1, 2, 3, 4, 5, 130];

describe("help", () => {
  it("both binaries point to the same entry file", () => {
    assert.equal(binPath("mutamonkey"), binPath("mmk"));
  });

  for (const bin of ["mutamonkey", "mmk"] as const satisfies readonly BinName[]) {
    it(`${bin} --help shows the commands and the exit code table`, (t) => {
      const result = runCli(["--help"], { cwd: projectDir(t), bin });

      assert.equal(result.code, 0);
      for (const command of ["plan", "run", "report", "annotate", "preview"]) assert.match(result.stdout, new RegExp(`^  ${command} `, "m"));
      for (const code of EXIT_CODES) assert.match(result.stdout, new RegExp(`^  ${code} +\\S`, "m"));
    });
  }

  for (const command of ["plan", "run", "report", "annotate", "preview"]) {
    it(`${command} --help shows the flags and the exit code table`, (t) => {
      const result = runCli([command, "--help"], { cwd: projectDir(t) });

      assert.equal(result.code, 0);
      assert.match(result.stdout, new RegExp(`^mutamonkey ${command} `));
      const expectedCodes = command === "preview" ? [0, 2, 3, 4, 5, 130] : EXIT_CODES;
      if (command === "preview") assert.doesNotMatch(result.stdout, /score|threshold/);
      for (const code of expectedCodes) assert.match(result.stdout, new RegExp(`^  ${code} +\\S`, "m"));
    });
  }

  it("help does not load the config, so it works with an invalid file", (t) => {
    const result = runCli(["run", "--help"], { cwd: projectDir(t, "missing-config-version") });

    assert.equal(result.code, 0);
  });

  it("lists github as an annotate format for GitHub Actions warnings", (t) => {
    const result = runCli(["annotate", "--help"], { cwd: projectDir(t) });

    assert.equal(result.code, 0);
    assert.match(result.stdout, /^  --format .*\bgithub\b.*GitHub Actions warnings/m);
  });

  it("command help lists their flags from the D1 contract", (t) => {
    const cwd = projectDir(t);
    const expected = {
      plan: ["project", "config", "device", "sdk", "scope", "has-to-false", "remove-null-guards", "limit", "out", "json"],
      preview: ["project", "config", "device", "sdk", "scope", "has-to-false", "remove-null-guards", "limit", "out", "key", "timeout-build", "json"],
      run: [
        "project", "config", "device", "sdk", "scope", "has-to-false", "remove-null-guards", "limit", "out", "key", "threshold", "report",
        "timeout-build", "timeout-start", "timeout-test", "keep-workspaces", "no-color", "quiet",
      ],
      report: ["run", "format"],
      annotate: ["report", "diff", "format", "project-prefix"],
    };

    for (const [command, flags] of Object.entries(expected)) {
      const { stdout } = runCli([command, "--help"], { cwd });
      for (const flag of flags) assert.match(stdout, new RegExp(`^  --${flag}\\b`, "m"), `${command} --${flag}`);
    }
  });
});
