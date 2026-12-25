import type { ProcessRun } from "../toolchain/index.ts";
import type { PushReading } from "./push.ts";
import type { TranscriptReading } from "./transcript.ts";

// Evidence of one attempt, returned by the executor without interpreting the verdict. The files compile.json,
// program.json, tests.json and parse.json in the attempt directory record the same content.

// ProcessRun without the stream bytes: those are in the log files next to it.
export type ProcessFacts = Omit<ProcessRun, "stdout" | "stderr"> & {
  readonly stdoutLog: string;
  readonly stderrLog: string;
};

export type ProgramFacts = {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
};

export type CompileRan = {
  readonly kind: "ran";
  readonly process: ProcessFacts;
  // Artifact state: whether the PRG existed right before compilation (after removal) and what exists after it.
  readonly programBefore: boolean;
  readonly programAfter: ProgramFacts | null;
  readonly buildSuccessful: boolean;
  readonly errorLines: readonly string[];
};

export type CompileEvidence = CompileRan | { readonly kind: "toolchain-error"; readonly message: string };

// The simulator session the tests ran in. `stop` is how the simulator ended: `owner-stop` when it survived the tests and
// we stopped it; anything else means it ended on its own before the tests did.
export type SimulatorSessionFacts = {
  readonly tmpDir: string;
  // The session's own listening port (allocateSimulatorPort).
  readonly port: number;
  readonly readyAfterMs: number;
  readonly stop: ProcessFacts;
};

export type TestEvidence =
  | { readonly kind: "toolchain-error"; readonly phase: "simulator" | "tests"; readonly message: string }
  | { readonly kind: "port-busy"; readonly port: number }
  | { readonly kind: "simulator-failed"; readonly process: ProcessFacts }
  | {
      readonly kind: "ran";
      readonly process: ProcessFacts;
      readonly transcript: TranscriptReading;
      // Did the program reach the simulator: read from `tests.push.log` (push.ts).
      readonly push: PushReading;
      readonly simulator: SimulatorSessionFacts;
    };

// Tests only run on a fresh PRG, so an attempt without a program has no test evidence.
export type AttemptEvidence =
  | { readonly outcome: "no-program"; readonly compile: CompileEvidence }
  | { readonly outcome: "tested"; readonly compile: CompileRan; readonly program: ProgramFacts; readonly tests: TestEvidence };

// An attempt whose deciding process did not end on its own: the boundary killed it through our AbortSignal (`aborted`)
// or through the phase limit (`external-deadline`). Cleanup after a limit lasts until the boundary's SIGKILL, so an
// interrupt signal may arrive when the process already has `external-deadline`. So `termination` alone does not say
// whether it was interrupted: `Interruption` decides that, and this function only points out attempts whose evidence
// the signal could still have changed. Stopping the simulator after tests does not count, because the test result is complete.
// Nor does a failed program push: it decides RuntimeError whatever stopped the client (#83 stops it on purpose).
export function endedByStop(evidence: AttemptEvidence): boolean {
  if (evidence.outcome === "no-program") return evidence.compile.kind === "ran" && stopped(evidence.compile.process);
  const { tests } = evidence;
  if (tests.kind === "ran") return tests.push.kind !== "failed" && stopped(tests.process);
  return tests.kind === "simulator-failed" && stopped(tests.process);
}

const stopped = (process: ProcessFacts): boolean => process.termination === "aborted" || process.termination === "external-deadline";
