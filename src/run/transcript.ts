// Reads the native test transcript (monkeydo client stdout). The process exit code plays no part:
// the verdict comes only from the content.

export type SdkStatus = "PASS" | "FAIL" | "ERROR";

export type TestResult = { readonly name: string; readonly status: SdkStatus };

// Evidence that a test ran its body (C2: the "Executing test" line alone is not enough). FAIL means the test function
// returned false. For ERROR the evidence is the test function's frame on the exception stack; a test selection error
// ("Could not find") has only runTest() on the stack.
export type TestEntry = { readonly kind: "returned-false" | "stack-frame"; readonly line: number };

// A RESULTS table row joined with its execution block. Lines are numbered from 1 in the client stdout, from
// "Executing test" through the status line; messages are the non-empty lines between them.
export type TestRun = TestResult & {
  readonly lines: { readonly first: number; readonly last: number };
  readonly messages: readonly string[];
  readonly entry: TestEntry | null;
};

export type TranscriptReading =
  // A RESULTS section with a verdict line, consistent with the counts and the test execution blocks.
  | {
      readonly kind: "complete";
      readonly verdict: "PASSED" | "FAILED";
      readonly tests: readonly TestRun[];
    }
  // No RESULTS section or verdict line: an empty, truncated or interrupted run.
  | { readonly kind: "no-verdict"; readonly executed: readonly string[] }
  // There is a verdict, but it contradicts the counts, the results table or the execution blocks.
  | { readonly kind: "inconsistent"; readonly reason: string };

const SEPARATOR = /^={10,}$/;
const EXECUTING = /^Executing test (.+)\.\.\.$/;
const RESULT_ROW = /^(\S+)\s+(PASS|FAIL|ERROR)$/;
const RAN = /^Ran (\d+) tests?$/;
const VERDICT = /^(PASSED|FAILED) \(passed=(\d+), failed=(\d+), errors=(\d+)\)$/;
const STATUS_LINE = /^(PASS|FAIL|ERROR)$/;
const STACK_FRAME = /^\s*-\s+([A-Za-z_][\w.]*)\(\) at /;

export function readTranscript(stdout: Uint8Array): TranscriptReading {
  const lines = Buffer.from(stdout).toString("utf8").replaceAll("\r\n", "\n").split("\n");
  const resultsAt = lines.findIndex((line, i) => line === "RESULTS" && SEPARATOR.test(lines[i - 1] ?? ""));
  const blocks = executionBlocks(resultsAt === -1 ? lines : lines.slice(0, resultsAt - 1));
  const executed = blocks.map((block) => block.name);
  if (resultsAt === -1) return { kind: "no-verdict", executed };

  const section = lines.slice(resultsAt + 1).filter((line) => line.trim() !== "");
  const verdictAt = section.findIndex((line) => VERDICT.test(line));
  if (verdictAt === -1) return { kind: "no-verdict", executed };
  return checkResults(section.slice(0, verdictAt), section[verdictAt] as string, blocks);
}

type Block = { readonly name: string; readonly status: SdkStatus | null; readonly first: number; readonly last: number; readonly body: readonly string[] };

// A test block starts with "Executing test <name>...", and its status is the last PASS, FAIL or ERROR line in the block.
function executionBlocks(lines: readonly string[]): readonly Block[] {
  const blocks: { name: string; status: SdkStatus | null; first: number; last: number; body: string[] }[] = [];
  for (const [index, line] of lines.entries()) {
    const executing = EXECUTING.exec(line);
    if (executing !== null) {
      blocks.push({ name: executing[1] as string, status: null, first: index + 1, last: index + 1, body: [] });
      continue;
    }
    const current = blocks.at(-1);
    if (current === undefined) continue;
    if (STATUS_LINE.test(line)) {
      current.status = line as SdkStatus;
      current.last = index + 1;
    } else if (current.status === null) {
      current.body.push(line);
    }
  }
  return blocks;
}

function testRun(test: TestResult, block: Block): TestRun {
  const messages = block.body.map((line) => line.trimEnd()).filter((line) => line !== "");
  return { ...test, lines: { first: block.first, last: block.last }, messages, entry: entryOf(test, block) };
}

// The test name in a frame may be qualified (Module.test), so we compare the last segment.
function entryOf(test: TestResult, block: Block): TestEntry | null {
  if (test.status === "FAIL") return { kind: "returned-false", line: block.last };
  if (test.status !== "ERROR") return null;
  const own = lastSegment(test.name);
  const at = block.body.findIndex((line) => {
    const frame = STACK_FRAME.exec(line);
    return frame !== null && lastSegment(frame[1] as string) === own;
  });
  return at === -1 ? null : { kind: "stack-frame", line: block.first + 1 + at };
}

const lastSegment = (name: string): string => name.slice(name.lastIndexOf(".") + 1);

function checkResults(rows: readonly string[], verdictLine: string, blocks: readonly Block[]): TranscriptReading {
  const [header, ...rest] = rows;
  const ran = RAN.exec(rest.at(-1) ?? "");
  if (header === undefined || !header.startsWith("Test:") || ran === null) {
    return { kind: "inconsistent", reason: "the RESULTS section has no table header or “Ran N tests” line" };
  }
  const tests: TestResult[] = [];
  for (const row of rest.slice(0, -1)) {
    const match = RESULT_ROW.exec(row);
    if (match === null) return { kind: "inconsistent", reason: `unknown results table row: ${JSON.stringify(row)}` };
    tests.push({ name: match[1] as string, status: match[2] as SdkStatus });
  }

  const [, verdict, passed, failed, errors] = VERDICT.exec(verdictLine) as RegExpExecArray;
  const counts = { PASS: Number(passed), FAIL: Number(failed), ERROR: Number(errors) };
  const problems = [
    Number(ran[1]) !== tests.length && `“Ran ${ran[1]}” with ${tests.length} table rows`,
    (["PASS", "FAIL", "ERROR"] as const).some((status) => tests.filter((t) => t.status === status).length !== counts[status]) &&
      `counts (passed=${passed}, failed=${failed}, errors=${errors}) do not match the table`,
    (verdict === "PASSED") !== (counts.FAIL + counts.ERROR === 0) && `verdict ${verdict} with counts failed=${failed}, errors=${errors}`,
    new Set(tests.map((t) => t.name)).size !== tests.length && "a test name appears twice in the table",
    ...tests.map((test) => {
      const block = blocks.find((b) => b.name === test.name);
      if (block === undefined) return `test ${test.name} is in the table but has no execution block`;
      return block.status !== test.status && `test ${test.name}: execution block status is ${block.status ?? "none"}, table says ${test.status}`;
    }),
  ].filter((problem): problem is string => typeof problem === "string");

  if (problems.length > 0) return { kind: "inconsistent", reason: problems.join("; ") };
  const runs = tests.map((test) => testRun(test, blocks.find((b) => b.name === test.name) as Block));
  return { kind: "complete", verdict: verdict as "PASSED" | "FAILED", tests: runs };
}
