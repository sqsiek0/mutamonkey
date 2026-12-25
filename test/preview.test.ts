import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { MutationPlan } from "../src/plan.ts";
import type { Preview } from "../src/preview.ts";
import { exampleDir, runCli, startCli, stubSdk, treeSnapshot } from "./helpers/cli.ts";
import { readJson, runDirOf } from "./helpers/fake-run.ts";
import { waitFor } from "./helpers/wait.ts";

// A real compiler process at the stub SDK boundary. Each case emits arbitrary binary data
// or fails. Keep the counter outside the workspace: everything inside must be fresh.
function bench(t: TestContext, cases: string) {
  const cwd = exampleDir(t, "validation");
  const sdk = stubSdk(t);
  const calls = join(sdk, "calls");
  writeFileSync(join(sdk, "bin", "monkeyc"), `#!/bin/sh
set -eu
[ "$5" = "-o" ]
[ ! -e "$6" ] && [ ! -e marker ] && [ ! -e "$(dirname "$6")/marker" ] || exit 9
touch marker "$(dirname "$6")/marker"
echo "$PWD $*" >> "${calls}"
n=$(grep -c . "${calls}")
case "$n" in
${cases}
*) exit 8 ;;
esac
echo BUILD SUCCESSFUL
`, { mode: 0o755 });
  return { cwd, calls, args: ["preview", "--sdk", sdk, "--key", "test.der"] };
}

describe("preview", () => {
  it("counts each duplicate once, including a match to a prior mutant, and only builds selected mutants", (t) => {
    const { cwd, calls, args } = bench(t, String.raw`
1|2|7) printf '\000\377' > "$6" ;;
3|4|5) printf '\000\376' > "$6" ;;
6) echo 'ERROR: rejected' >&2; exit 1 ;;
`);
    const before = treeSnapshot(cwd);
    const result = runCli([...args, "--scope", "source/Intervals.mc", "--limit", "5", "--json"], { cwd });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(treeSnapshot(cwd), before);
    const dir = runDirOf(cwd);
    assert.equal(readFileSync(join(dir, "preview.json"), "utf8"), result.stdout);
    const preview = JSON.parse(result.stdout) as Preview;
    const plan = readJson<MutationPlan>(join(dir, "plan.json"));
    const selected = plan.mutants.filter((m) => m.disposition.state === "Pending");
    assert.equal(selected.length, 5);
    assert.deepEqual(preview.comparisons.map((c) => c.id), selected.map((m) => m.id));
    assert.deepEqual(preview.comparisons.map((c) => c.identicalTo), ["baseline", null, selected[1]?.id, selected[1]?.id, null]);
    assert.equal(preview.comparisons[4]?.sha256, null);
    assert.equal(preview.potentialTestRunsSaved, 3);
    const commands = readFileSync(calls, "utf8").trim().split("\n");
    assert.equal(commands.length, 7);
    assert.equal(new Set(commands).size, 1);
    assert.match(commands[0]!, /-d venu441mm .* -y .*test.der -t -l 3 -O 0$/);
    for (const entry of preview.comparisons) assert.ok(existsSync(join(dir, entry.evidence, "compile.json")));
    assert.equal(existsSync(join(dir, "scratch")), false);
    assert.doesNotMatch(readdirSync(dir, { recursive: true }).join("\n"), /(?:run|verdict|tests|report)\.json|\.prg$/m);
    assert.ok(!("score" in preview));
  });

  it("shows which edit matched in the terminal", (t) => {
    const { cwd, args } = bench(t, '1|2|3) printf a > "$6" ;;');
    const result = runCli([...args, "--limit", "1"], { cwd });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /[a-f0-9]{12} source\/\w+.mc:\d+:\d+ .+ identical PRG to baseline/);
    assert.match(result.stdout, /Potential test runs saved: 1/);
  });

  it("keeps a multiline has expression on one terminal line", (t) => {
    const { cwd, args } = bench(t, '1|2|3) printf a > "$6" ;;');
    const path = "source/Check.mc";
    writeFileSync(join(cwd, path), "function check(obj) { return obj\n    has :name; }\n");
    const result = runCli([...args, "--scope", path, "--has-to-false"], { cwd });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Check\.mc:1:\d+ obj has :name -> false: identical PRG to baseline/);
  });

  it("warns on stderr when explicit --out lies inside Jungle sourcePath", (t) => {
    const { cwd, args } = bench(t, '1|2|3) printf a > "$6" ;;');
    const result = runCli([...args, "--limit", "1", "--out", "source/out", "--json"], { cwd });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /warning: output directory .* lies inside Jungle sourcePath "source"/);
    assert.doesNotThrow(() => JSON.parse(result.stdout));
  });

  for (const [label, cases, code] of [
    ["baseline drift", '1|2) printf a > "$6" ;; 3) printf ab > "$6" ;;', 3],
    ["repeat matching only a mutant", '1) printf a > "$6" ;; 2|3) printf b > "$6" ;;', 3],
    ["missing mutant output", '1) printf a > "$6" ;; 2) : ;;', 2],
    ["empty baseline", '1) : > "$6" ;;', 3],
    ["failed baseline", "1) echo 'ERROR: build'; exit 1 ;;", 3],
    ["failed repeat", '1|2) printf a > "$6" ;; 3) exit 1 ;;', 3],
  ] as const) {
    it(`withholds the estimate on ${label}`, (t) => {
      const { cwd, args } = bench(t, cases);
      const result = runCli([...args, "--limit", "1", "--json"], { cwd });
      assert.equal(result.code, code, result.stderr);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /preview unavailable/);
      if (label === "baseline drift") assert.match(result.stderr, /byte offset 1 .*1 vs 2 bytes/);
      const dir = runDirOf(cwd);
      assert.ok(!existsSync(join(dir, "preview.json")));
      assert.ok(!existsSync(join(dir, "scratch")));
    });
  }

  it("stops a running compiler on interruption and removes scratch files", async (t) => {
    const { cwd, calls, args } = bench(t, "1) exec sleep 60 ;;");
    const running = startCli(args, { cwd });
    t.after(() => { running.child.kill("SIGTERM"); });
    await waitFor("compiler", () => existsSync(calls));
    running.child.kill("SIGINT");
    const result = await running.finished;
    assert.equal(result.code, 130, result.stderr);
    assert.ok(!existsSync(join(runDirOf(cwd), "scratch")));
    assert.ok(!existsSync(join(runDirOf(cwd), "preview.json")));
  });
});
