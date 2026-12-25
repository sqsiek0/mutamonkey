import { endedByStop, type AttemptEvidence } from "./evidence.ts";

export type InterruptSignal = "SIGINT" | "SIGTERM";

const SIGNALS: readonly InterruptSignal[] = ["SIGINT", "SIGTERM"];

// The signal that interrupted a finished attempt, or null when its evidence stands: a signal arrived and it could still
// have changed that evidence (endedByStop).
export function interruptedBy(received: InterruptSignal | null, evidence: AttemptEvidence): InterruptSignal | null {
  return received !== null && endedByStop(evidence) ? received : null;
}

export type ReceivedSignal = { readonly signal: InterruptSignal; readonly receivedAt: string };

// Where the first signal found us: an attempt in progress or none (between attempts, before the baseline).
export type InterruptPlace = {
  readonly during: "baseline" | "mutant" | "control-baseline" | null;
  readonly attempt: string | null;
};

// The run.json record. `later` are signals after the first one, received up to the last write of run.json.
export type InterruptRecord = ReceivedSignal & InterruptPlace & { readonly later: readonly ReceivedSignal[] };

// The single owner of the interruption state. The first signal sets `signal` (an AbortSignal for the toolchain boundary)
// and does nothing else: the orchestrator cleans up on the normal path. Further signals are only recorded and reported
// on stderr, so cleanup is never cut off halfway through writing evidence.
export class Interruption {
  readonly #controller = new AbortController();
  readonly #received: ReceivedSignal[] = [];
  #place: InterruptPlace = { during: null, attempt: null };
  readonly #notify: (text: string) => void;
  readonly #listeners = new Map<InterruptSignal, () => void>();

  private constructor(notify: (text: string) => void) {
    this.#notify = notify;
  }

  static listen(notify: (text: string) => void): Interruption {
    const interruption = new Interruption(notify);
    for (const signal of SIGNALS) {
      const listener = (): void => interruption.#receive(signal);
      interruption.#listeners.set(signal, listener);
      process.on(signal, listener);
    }
    return interruption;
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  // The first received signal; null until one arrives.
  get received(): InterruptSignal | null {
    return this.#received[0]?.signal ?? null;
  }

  // Number of received signals: whoever writes the final state compares it before and after the write.
  get count(): number {
    return this.#received.length;
  }

  // Removes signal handling; the next signal gets the process's default behaviour.
  dispose(): void {
    for (const [signal, listener] of this.#listeners) process.off(signal, listener);
    this.#listeners.clear();
  }

  // The attempt the signal interrupted, set where the attempt is judged interrupted and before any write that could fail,
  // so the final run.json names it on the error path too (#73). Without it, the signal arrived with no attempt in progress.
  locate(place: InterruptPlace): void {
    this.#place = place;
  }

  // null when no signal has arrived.
  record(): InterruptRecord | null {
    const [first, ...later] = this.#received;
    return first === undefined ? null : { ...first, ...this.#place, later };
  }

  #receive(signal: InterruptSignal): void {
    const first = this.#received.length === 0;
    this.#received.push({ signal, receivedAt: new Date().toISOString() });
    if (first) {
      this.#notify(`mutamonkey: received ${signal}, stopping the current attempt and saving evidence.\n`);
      this.#controller.abort();
      return;
    }
    this.#notify(`mutamonkey: received ${signal} during cleanup; the signal is recorded and ignored, and evidence saving continues.\n`);
  }
}
