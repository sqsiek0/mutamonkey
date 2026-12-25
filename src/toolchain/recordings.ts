import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ToolchainError } from "../errors.ts";
import type { Termination } from "./types.ts";

export type RecordingOperation = "compile" | "listSources" | "runTests" | "startSimulator" | "checkPort";

// A recording is saved behaviour of an SDK process: stream bytes (files next to
// recording.json) and end facts. `source` points to the research transcript
// they come from. `derivation` is non-empty only where the recording is not
// a plain copy of the transcript.
export type Recording = {
  readonly scenario: string;
  readonly operation: RecordingOperation;
  readonly description: string;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  // runTests only: what the test client launcher wrote to the push log (testClientFiles), or null without a push log.
  readonly push: Buffer | null;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly termination: Termination;
  // A successful compile leaves a PRG. A recording with a code other than 0 never creates it.
  readonly producesPrg: boolean;
  // checkPort only.
  readonly busy: boolean | null;
  // How many ms replay waits before returning the result, or until the AbortSignal, whichever comes first. Gives tests
  // a window for a signal. Recordings from research do not have this field (0).
  readonly holdMs: number;
  // startSimulator only: the simulator started listening. The `listening` field in recording.json is optional;
  // without it only a simulator ended by `stop` (owner-stop) listens. `listening: true` with another
  // end is a simulator that started and later ended on its own during the session.
  readonly listening: boolean;
  // listSources only: the "Project Source Files" of the debug log, relative to the project directory (the request's
  // cwd), in the compiler's order. The fake writes them as absolute paths into a config.txt, as SDK 9.2.0 does. null:
  // the compiler left no archive. The field is optional; without it there is no archive.
  readonly sources: readonly string[] | null;
};

const OPERATIONS: readonly string[] = ["compile", "listSources", "runTests", "startSimulator", "checkPort"];
const TERMINATIONS: readonly string[] = ["process-exit", "external-deadline", "aborted", "owner-stop"];

export function loadRecording(recordingsDir: string, scenario: string): Recording {
  const dir = join(recordingsDir, scenario);
  const raw = readJson(join(dir, "recording.json"), scenario);
  const operation = oneOf(raw, "operation", OPERATIONS, scenario) as RecordingOperation;
  const termination = oneOf(raw, "termination", TERMINATIONS, scenario) as Termination;
  return {
    scenario,
    operation,
    description: text(raw, "description", scenario),
    stdout: streamBytes(raw, "stdout", dir, scenario),
    stderr: streamBytes(raw, "stderr", dir, scenario),
    push: raw["push"] === undefined || raw["push"] === null ? null : streamBytes(raw, "push", dir, scenario),
    exitCode: nullable(raw, "exitCode", "number", scenario),
    signal: nullable(raw, "signal", "string", scenario),
    termination,
    producesPrg: flag(raw, "producesPrg", scenario),
    busy: nullable(raw, "busy", "boolean", scenario),
    holdMs: raw["holdMs"] === undefined ? 0 : (nullable(raw, "holdMs", "number", scenario) ?? 0),
    listening: raw["listening"] === undefined ? termination === "owner-stop" : flag(raw, "listening", scenario),
    sources: sourceList(raw, scenario),
  };
}

function sourceList(raw: Record<string, unknown>, scenario: string): readonly string[] | null {
  const value = raw["sources"];
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new ToolchainError(`recording "${scenario}": field "sources" must be a list of paths or null.`);
  }
  return value as string[];
}

function readJson(path: string, scenario: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new ToolchainError(
      `recording "${scenario}": cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ToolchainError(`recording "${scenario}": ${path} is not a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

function streamBytes(raw: Record<string, unknown>, field: string, dir: string, scenario: string): Buffer {
  const file = nullable(raw, field, "string", scenario);
  return file === null ? Buffer.alloc(0) : readFileSync(join(dir, file));
}

function text(raw: Record<string, unknown>, field: string, scenario: string): string {
  const value = raw[field];
  if (typeof value !== "string" || value.length === 0) {
    throw new ToolchainError(`recording "${scenario}": field "${field}" must be a non-empty string.`);
  }
  return value;
}

function oneOf(raw: Record<string, unknown>, field: string, allowed: readonly string[], scenario: string): string {
  const value = text(raw, field, scenario);
  if (!allowed.includes(value)) {
    throw new ToolchainError(`recording "${scenario}": field "${field}" has value "${value}", allowed: ${allowed.join(", ")}.`);
  }
  return value;
}

function flag(raw: Record<string, unknown>, field: string, scenario: string): boolean {
  const value = raw[field];
  if (typeof value !== "boolean") {
    throw new ToolchainError(`recording "${scenario}": field "${field}" must be a boolean.`);
  }
  return value;
}

function nullable<K extends "string" | "number" | "boolean">(
  raw: Record<string, unknown>,
  field: string,
  kind: K,
  scenario: string,
): (K extends "string" ? string : K extends "number" ? number : boolean) | null {
  const value = raw[field];
  if (value === null) return null;
  if (typeof value !== kind) {
    throw new ToolchainError(`recording "${scenario}": field "${field}" must be of type ${kind} or null.`);
  }
  return value as never;
}
