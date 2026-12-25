export const ExitCode = {
  Complete: 0,
  BelowThreshold: 1,
  Partial: 2,
  Invalid: 3,
  InputError: 4,
  InternalError: 5,
  Interrupted: 130,
} as const;

export type ExitCode = (typeof ExitCode)[keyof typeof ExitCode];

export const EXIT_CODE_TABLE: readonly { readonly code: ExitCode; readonly meaning: string }[] = [
  { code: ExitCode.Complete, meaning: "complete assessment, threshold met or not set" },
  { code: ExitCode.BelowThreshold, meaning: "complete assessment, score below --threshold" },
  { code: ExitCode.Partial, meaning: "partial assessment" },
  { code: ExitCode.Invalid, meaning: "invalid run (baseline, control baseline or evidence consistency)" },
  { code: ExitCode.InputError, meaning: "input or plan error before any attempt" },
  { code: ExitCode.InternalError, meaning: "unexpected internal error" },
  { code: ExitCode.Interrupted, meaning: "interrupted by SIGINT or SIGTERM" },
];
