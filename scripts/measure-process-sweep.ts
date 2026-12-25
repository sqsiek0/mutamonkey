import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProcess } from "../src/toolchain/process.ts";
import { groupTree, killTargets, scanProcesses } from "../src/toolchain/tree.ts";

const samples = 7;
const rounds = 10;
const budgetMs = 50;
const syntheticGroup = Number.MAX_SAFE_INTEGER;

function measureScans(churnGroup?: number) {
  const churnPids = new Set<number>();
  const scansMs: number[] = [];
  const elapsedMs: number[] = [];
  const liveRows: number[] = [];
  let workMs = 0;
  for (let round = 0; round < rounds; round += 1) {
    const scanStarted = performance.now();
    const rows = scanProcesses();
    const scanMs = performance.now() - scanStarted;
    assert.ok(rows, "ps failed");
    const selectionStarted = performance.now();
    const targets = killTargets(
      [...rows, { pid: syntheticGroup, ppid: 1, pgid: syntheticGroup }],
      syntheticGroup,
      new Set<number>(),
    );
    workMs += scanMs + (performance.now() - selectionStarted);
    elapsedMs.push(workMs);
    scansMs.push(scanMs);
    liveRows.push(rows.length);
    assert.ok(rows.some(({ pid }) => pid === process.pid), "ps did not return this process");
    assert.deepEqual([...targets], [syntheticGroup]);
    if (churnGroup !== undefined) {
      const observed = groupTree(rows, churnGroup);
      assert.ok(observed.size >= 5, "a ps snapshot missed the churn launcher or its workers");
      for (const pid of observed) churnPids.add(pid);
    }
  }
  // Replay only the decision to begin another round. This cannot interrupt a running ps.
  const firstOverBudget = elapsedMs.findIndex((ms) => ms >= budgetMs);
  const cappedRounds = firstOverBudget === -1 ? rounds : firstOverBudget + 1;
  return {
    scansMs,
    tenRoundsMs: elapsedMs.at(-1)!,
    cappedMs: elapsedMs[cappedRounds - 1]!,
    cappedRounds,
    distinctChurnPids: churnPids.size,
    liveRows,
  };
}

async function measureUnderChurn(stopFile: string) {
  const churn = spawn(
    "sh",
    ["-c", `
      for worker in 1 2 3 4; do
        (i=0
         while [ "$i" -lt 200 ] && [ ! -e "$1" ]; do
           sleep 0.02 || exit 1
           i=$((i+1))
         done
         echo done) &
      done
      wait
    `, "churn", stopFile],
    { detached: true, stdio: ["ignore", "pipe", "inherit"] },
  );
  const closed = once(churn, "close");
  let output = "";
  churn.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  try {
    // Let the workers begin spawning before the first synchronous snapshot.
    await Promise.race([
      new Promise((resolve) => setTimeout(resolve, 30)),
      closed.then(() => assert.fail("churn workers exited before the first snapshot")),
    ]);
    assert.ok(churn.pid);
    const result = measureScans(churn.pid);
    assert.ok(result.distinctChurnPids > 9, "ps did not observe process churn");
    return result;
  } finally {
    writeFileSync(stopFile, "");
    const [exitCode] = await closed;
    assert.equal(exitCode, 0);
    assert.equal(output, "done\ndone\ndone\ndone\n");
  }
}

async function measureClose(dir: string, withLeftover: boolean): Promise<number> {
  const started = performance.now();
  const result = await runProcess({
    argv: ["sh", "-c", withLeftover ? "sleep 1 >/dev/null 2>&1 & exit 0" : "exit 0"],
    cwd: dir,
    env: undefined,
    logs: { stdout: join(dir, "stdout"), stderr: join(dir, "stderr") },
    timeoutMs: 2000,
    signal: undefined,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.leftoverKilled, withLeftover);
  assert.equal(result.pipesSevered, false);
  return performance.now() - started;
}

function summarize(values: readonly number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const round = (value: number) => Number(value.toFixed(2));
  return {
    median: round(sorted[Math.floor(sorted.length / 2)]!),
    min: round(sorted[0]!),
    max: round(sorted.at(-1)!),
  };
}

function summarizeScans(results: readonly ReturnType<typeof measureScans>[]) {
  return {
    scanMs: summarize(results.flatMap(({ scansMs }) => scansMs)),
    tenRoundsMs: summarize(results.map(({ tenRoundsMs }) => tenRoundsMs)),
    cappedMs: summarize(results.map(({ cappedMs }) => cappedMs)),
    cappedRounds: results.map(({ cappedRounds }) => cappedRounds),
    distinctChurnPids: results.map(({ distinctChurnPids }) => distinctChurnPids),
    liveRows: summarize(results.flatMap(({ liveRows }) => liveRows)),
  };
}

const quiet: ReturnType<typeof measureScans>[] = [];
const churn: ReturnType<typeof measureScans>[] = [];
const emptyCloseMs: number[] = [];
const sweepCloseMs: number[] = [];
const dir = mkdtempSync(join(tmpdir(), "mutamonkey-sweep-"));
try {
  for (let trial = 0; trial < samples; trial += 1) {
    if (trial % 2 === 0) quiet.push(measureScans());
    churn.push(await measureUnderChurn(join(dir, `stop-${trial}`)));
    if (trial % 2 !== 0) quiet.push(measureScans());
    for (const withLeftover of trial % 2 === 0 ? [false, true] : [true, false]) {
      const times = withLeftover ? sweepCloseMs : emptyCloseMs;
      times.push(await measureClose(dir, withLeftover));
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// Model two different lifetimes using the same numeric identifiers. Never send these signals.
const retiredPid = syntheticGroup - 1;
const originalRows = [
  { pid: syntheticGroup, ppid: 1, pgid: syntheticGroup },
  { pid: retiredPid, ppid: syntheticGroup, pgid: retiredPid },
];
const replacementRows = [
  { pid: syntheticGroup, ppid: 1, pgid: syntheticGroup },
  { pid: retiredPid, ppid: 1, pgid: syntheticGroup - 2 },
];
const reusedGroupTargets = [...groupTree(replacementRows, syntheticGroup)];
const known = groupTree(originalRows, syntheticGroup);
const reusedPidTargets = [...killTargets(replacementRows.slice(1), syntheticGroup, known)];
assert.deepEqual(reusedGroupTargets, [syntheticGroup]);
assert.deepEqual(reusedPidTargets, [retiredPid]);
assert.deepEqual([...killTargets([], syntheticGroup, known)], []);
console.log(JSON.stringify({
  samples,
  rounds,
  budgetMs,
  quiet: summarizeScans(quiet),
  churn: summarizeScans(churn),
  emptyCloseMs: summarize(emptyCloseMs),
  sweepCloseMs: summarize(sweepCloseMs),
  syntheticReuse: { reusedGroupTargets, reusedPidTargets },
}, null, 2));
