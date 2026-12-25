import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RECORDINGS = join(REPO_ROOT, "test", "fixtures", "toolchain", "recordings");

// Scenarios listed in #35 and the recordings that cover them.
const SCENARIOS_OF_ISSUE_35: Record<string, readonly string[]> = {
  PASS: ["tests-pass"],
  FAIL: ["tests-fail"],
  "assertion as ERROR": ["assertion-error"],
  "exit 1 with PASS": ["exit-1-pass", "tests-pass"],
  "no verdict line": ["no-verdict"],
  "no tests": ["no-tests"],
  "truncated log": ["truncated-log"],
  "contradictory counts": ["contradictory-counters"],
  "compile error with code 100": ["compile-error-100"],
  "compile error with code 105": ["compile-error-105"],
  "no PRG after the build": ["compile-no-prg", "compile-error-100", "compile-error-105"],
  "hang until the time limit": ["tests-hang"],
  "process crash": ["tests-crash"],
  "busy port": ["port-busy"],
};

// Recordings that are not a plain copy of a transcript. The rest have `derivation: null`.
const DERIVED = ["compile-no-prg", "contradictory-counters", "port-busy", "port-free"];

type Recording = {
  scenario: string;
  operation: string;
  stdout: string | null;
  stderr: string | null;
  exitCode: number | null;
  signal: string | null;
  termination: string;
  producesPrg: boolean;
  busy: boolean | null;
  source: {
    study: string;
    stdout: string | null;
    stderr: string | null;
    reference: string;
    derivation: string | null;
    // Edits applied to the source bytes: `from` occurs in the source exactly once.
    edits?: { stream: "stdout" | "stderr"; from: string; to: string }[];
  };
};

const SIGNALS: Record<number, string> = { 9: "SIGKILL", 15: "SIGTERM" };

const scenarios = readdirSync(RECORDINGS, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

function load(scenario: string): Recording {
  return JSON.parse(readFileSync(join(RECORDINGS, scenario, "recording.json"), "utf8")) as Recording;
}

// Source bytes with the `source.edits` applied. An edit that does not hit the source exactly once
// is a recording error, not a silent skip.
function sourceBytes(recording: Recording, stream: "stdout" | "stderr", source: string): Buffer {
  let bytes = readFileSync(join(REPO_ROOT, source));
  for (const edit of (recording.source.edits ?? []).filter((candidate) => candidate.stream === stream)) {
    const text = bytes.toString("latin1");
    const from = Buffer.from(edit.from).toString("latin1");
    assert.equal(text.split(from).length - 1, 1, `${recording.scenario}: “${edit.from}” does not occur exactly once in the source`);
    bytes = Buffer.from(text.replace(from, () => Buffer.from(edit.to).toString("latin1")), "latin1");
  }
  return bytes;
}

function sourceJson(reference: string): any {
  return JSON.parse(readFileSync(join(REPO_ROOT, reference), "utf8"));
}

describe("fake toolchain recordings", () => {
  it("cover every scenario from #35", () => {
    for (const [name, covering] of Object.entries(SCENARIOS_OF_ISSUE_35)) {
      for (const scenario of covering) {
        assert.ok(scenarios.includes(scenario), `scenario “${name}”: missing recording ${scenario}`);
      }
    }
  });

  it("each has recorded bytes and a reference to an existing source in docs/research", () => {
    for (const scenario of scenarios) {
      const recording = load(scenario);
      assert.equal(recording.scenario, scenario);
      assert.ok(recording.source.study.length > 0, `${scenario}: missing study description`);
      assert.ok(existsSync(join(REPO_ROOT, recording.source.reference)), `${scenario}: missing ${recording.source.reference}`);
      for (const stream of ["stdout", "stderr"] as const) {
        const file = recording[stream];
        const source = recording.source[stream];
        assert.equal(file === null, source === null, `${scenario}: ${stream} and source.${stream} must be both set or both null`);
        if (file === null || source === null) continue;
        assert.deepEqual(
          readFileSync(join(RECORDINGS, scenario, file)),
          sourceBytes(recording, stream, source),
          `${scenario}: ${stream} bytes differ from ${source}${recording.source.edits === undefined ? "" : " after the declared edits"}`,
        );
      }
    }
  });

  it("derived ones are explicitly described, and the others are plain copies", () => {
    const derived = scenarios.filter((scenario) => load(scenario).source.derivation !== null);
    assert.deepEqual(derived, DERIVED);
    for (const scenario of scenarios) {
      const { derivation, edits } = load(scenario).source;
      if (edits !== undefined) assert.ok(derivation !== null && edits.length > 0, `${scenario}: edits without a derivation description`);
    }
  });

  it("contradictory counts: table, test count and summary disagree, while selecting a missing test has consistent counts", () => {
    const contradictory = readFileSync(join(RECORDINGS, "contradictory-counters", "stdout.log"), "utf8");
    const rows = contradictory.match(/^\S+\s+PASS$/gm) ?? [];
    const ran = Number(/^Ran (\d+) tests?$/m.exec(contradictory)?.[1]);
    const summary = /\((passed=(\d+), failed=(\d+), errors=(\d+))\)/.exec(contradictory);
    assert.equal(rows.length, 2);
    assert.equal(ran, 2);
    assert.equal(summary?.[2], "1");
    assert.equal(summary?.[3], "1");
    assert.notEqual(Number(summary?.[2]), rows.length, "the counts should contradict the table");

    const missing = readFileSync(join(RECORDINGS, "select-missing", "stdout.log"), "utf8");
    const counts = /passed=(\d+), failed=(\d+), errors=(\d+)/.exec(missing);
    assert.equal(Number(/^Ran (\d+) tests?$/m.exec(missing)?.[1]), 1);
    assert.equal(Number(counts?.[1]) + Number(counts?.[2]) + Number(counts?.[3]), 1);
  });

  it("process end facts match the research record", () => {
    for (const scenario of scenarios) {
      const recording = load(scenario);
      if (recording.operation === "checkPort" || recording.operation === "startSimulator") continue;
      const source = sourceJson(recording.source.reference);
      const expected = factsOf(source);
      assert.deepEqual(
        { exitCode: recording.exitCode, signal: recording.signal, termination: recording.termination },
        expected,
        `${scenario}: facts differ from ${recording.source.reference}`,
      );
    }
  });

  it("simulator start: the research record has listening on 1234 and a SIGTERM end", () => {
    const recording = load("simulator-start");
    const events = sourceJson(recording.source.reference) as { event: string; ports?: number[]; returncode?: number }[];
    assert.ok(events.some((event) => event.event === "simulator-listening" && event.ports?.includes(1234)));
    const cleanup = events.find((event) => event.event === "cleanup");
    assert.equal(SIGNALS[-(cleanup?.returncode ?? 0)], recording.signal);
    assert.equal(recording.termination, "owner-stop");
  });

  it("the port state matches the B4 preflight and listener record", () => {
    const busy = load("port-busy");
    const free = load("port-free");
    assert.equal(busy.source.reference, free.source.reference);
    const caseJson = sourceJson(busy.source.reference);
    assert.equal(free.busy, caseJson.preflight.port_1234_accepts_connection);
    assert.equal(busy.busy, caseJson.simulator_listeners.some((listener: { port: number }) => listener.port === 1234));
  });

  it("a PRG is created only after a successful compile", () => {
    for (const scenario of scenarios) {
      const recording = load(scenario);
      if (recording.operation !== "compile") {
        assert.equal(recording.producesPrg, false, scenario);
        continue;
      }
      assert.equal(recording.producesPrg, recording.exitCode === 0 && scenario !== "compile-no-prg", scenario);
    }
  });
});

function factsOf(source: Record<string, unknown>): { exitCode: number | null; signal: string | null; termination: string } {
  const termination = typeof source["termination"] === "string" ? source["termination"] : "process-exit";
  const returncode = source["returncode"];
  if (typeof returncode === "number" && returncode < 0) {
    const signal = SIGNALS[-returncode];
    assert.ok(signal !== undefined, `unknown signal ${returncode}`);
    return { exitCode: null, signal, termination };
  }
  const exitCode = typeof returncode === "number" ? returncode : source["exit_code"];
  assert.equal(typeof exitCode, "number");
  return { exitCode: exitCode as number, signal: null, termination };
}
