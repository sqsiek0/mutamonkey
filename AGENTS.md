# Mutamonkey

Mutamonkey tests Monkey C projects for Garmin Connect IQ. TypeScript lives in `src/`. Node.js 24 runs the built CLI in `dist/`.

## Commands

| Command | Purpose |
| --- | --- |
| `npm run check` | Typecheck, English check and tests. Run before every PR. |
| `npm test` | Build and run the CLI tests with a stub SDK. |
| `npm run test:sdk` | Run the slow suite with the real SDK and simulator. Tests can skip without the SDK. |
| `npm run measure:validation` | Measure a full study on `examples/validation`. |

## Rules

- Use English in src, scripts and TypeScript tests. The English check rejects Polish diacritics.
- Use runCli in test/helpers/cli.ts to launch the built CLI on a fixture copy. Check exit status, stdout, stderr and files.
- Tests may import types from src. Only two suites may import implementation code. test/toolchain-process.test.ts uses real processes to test tree termination and raw bytes. test/attempt-decision.test.ts covers push output and exit status, client exit, signals and every launcher cut point through the real decision functions. It needs Bash and its DEBUG trap.
- Process tests require ps. A macOS sandbox may skip them via SKIP_WITHOUT_PS. Run the full check outside such a sandbox before a PR.
- Use stubSdk and fakeRun for local tests. Keep synthetic recordings in test directories, never in test/fixtures/toolchain/recordings.
- The active plan files must match the SDK compiler list. Fail on differences.
- Derive mutant states, completeness, score and exit code only in src/run/results.ts.
- Keep absolute paths and generation times out of the report model. Rebuilding with `report --run` must reproduce report.json byte for byte.
- Each simulator session owns its port and directories. Never touch another session.

## Guides

Read the relevant section before changing a module and update it alongside the code.

- [Architecture](docs/architecture.md) covers Jungle, symlinks, plans, attempts and simulator sessions.
- [Source check](docs/source-check.md) covers validation before the baseline.
- [Reports](docs/report.md) covers outcomes, scores and exit codes.
- [Validation](docs/validation.md) covers the example and timeouts.
- [Glossary](GLOSSARY.md) defines project terms.
