// Default attempt phase timeouts, used when the project sets none in the config or flags.
//
// Derived from measuring the validation project (`npm run measure:validation`): the longest observed phase attempt
// times 4, rounded up to a full 10 s. Builds and tests take longer in larger projects, and every phase longer on a
// loaded machine, so the margin covers both. The measurement, observations and reasoning are in
// docs/validation.md; changing a value requires updating test/timeouts.test.ts.
export const DEFAULT_TIMEOUTS_SECONDS = { build: 90, start: 30, test: 50 } as const;
