import type { MutantState } from "../run/results.ts";

// Terminal colors. The HTML and JSON reports do not use them.
export type Style = {
  readonly state: (state: MutantState, text: string) => string;
  readonly heading: (text: string) => string;
  readonly dim: (text: string) => string;
};

const IDENTITY = (text: string): string => text;

export const PLAIN: Style = { state: (_state, text) => text, heading: IDENTITY, dim: IDENTITY };

const sgr = (code: number, text: string): string => `\u001b[${code}m${text}\u001b[0m`;

const STATE_COLOR: Readonly<Record<MutantState, number>> = {
  Killed: 32,
  Survived: 31,
  Timeout: 32,
  CompileError: 90,
  RuntimeError: 33,
  Inconclusive: 33,
  Pending: 33,
  "NotRun(limit)": 90,
  Ignored: 90,
};

export const COLOR: Style = {
  state: (state, text) => sgr(STATE_COLOR[state], text),
  heading: (text) => sgr(1, text),
  dim: (text) => sgr(90, text),
};
