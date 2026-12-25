// Test helper process: runs a list of operations through createToolchain, i.e. through the same substitution
// point the executor (#40) gets. It stands in for it until `run` calls the toolchain; after #40 the loop tests
// go through the CLI and this file stays only for tests of the boundary itself.
// Run as: node toolchain-driver.ts <script.json>
import { readFileSync } from "node:fs";
import { ToolchainError } from "../../src/errors.ts";
import { createToolchain, type ProcessRun } from "../../src/toolchain/index.ts";

export type DriverOp =
  | { op: "checkPort"; port: number }
  | { op: "compile" | "runTests" | "listSources"; request: Record<string, unknown> }
  | { op: "startSimulator"; request: Record<string, unknown>; holdMs?: number };

export type DriverRun = Omit<ProcessRun, "stdout" | "stderr"> & { stdout: string; stderr: string };

const script = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as { sdk: string; ops: DriverOp[] };
const toolchain = createToolchain(script.sdk);

function plain(run: ProcessRun): DriverRun {
  return { ...run, stdout: run.stdout.toString("base64"), stderr: run.stderr.toString("base64") };
}

async function execute(op: DriverOp): Promise<unknown> {
  switch (op.op) {
    case "checkPort":
      return toolchain.checkSimulatorPort(op.port);
    case "compile":
      return plain(await toolchain.compile(op.request as never));
    case "runTests":
      return plain(await toolchain.runTests(op.request as never));
    case "listSources": {
      const listing = await toolchain.listSources(op.request as never);
      return { run: plain(listing.run), log: listing.log };
    }
    case "startSimulator": {
      const result = await toolchain.startSimulator(op.request as never);
      if (result.kind === "port-busy") return result;
      if (result.kind === "start-failed") return { kind: result.kind, run: plain(result.run) };
      await new Promise((resolve) => setTimeout(resolve, op.holdMs ?? 0));
      return { kind: result.kind, readyAfterMs: result.readyAfterMs, stopped: plain(await result.session.stop()) };
    }
  }
}

const results: unknown[] = [];
for (const op of script.ops) {
  try {
    results.push(await execute(op));
  } catch (error) {
    if (!(error instanceof ToolchainError)) throw error;
    results.push({ error: error.message });
  }
}
process.stdout.write(JSON.stringify(results));
