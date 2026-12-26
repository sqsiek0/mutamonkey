# mutamonkey validation project

A small public Connect IQ application project with native `(:test)` tests. It serves two purposes: its controlled cases check mutamonkey states (control set C1), and its full run is the pinned timing fixture. The timing method and results are in [docs/validation.md](../../docs/validation.md).

## Project contents

| File | Role | Mutant state |
| --- | --- | --- |
| `source/Intervals.mc` | Test-covered scope: each function has a test with a boundary and a non-boundary case | `Killed` (22 mutants) |
| `source/History.mc` | Intentionally uncovered scope: no test calls these functions | `Survived` (10 mutants) |
| `source/Caption.mc` | String concatenation with plus: replacing it with minus fails type checking | `CompileError` (1 mutant) |
| `tests/` | Native `(:test)` tests, one per function in `Intervals.mc` and `Caption.mc` | not mutated |
| `failing/RedTest.mc` | A test that always returns false; outside `monkey.jungle` | case 5 only |

The project has 33 mutants: all replacements from the `initial-1` catalog in these files. Each comparison produces two mutants (the adjacent and opposite operators), so each function's test has a boundary and a non-boundary case.

## Run

On a fresh checkout, install dependencies and build the tool from the repository root (requires Node.js `>=24.14.1` from `package.json`).

```sh
npm ci && npm run build
node dist/cli.js run --project examples/validation --sdk "$SDK" --key "$KEY"
```

Without a global installation, `mutamonkey` and `mmk` are not on `PATH`. From `examples/validation`, use `node ../../dist/cli.js run --sdk "$SDK" --key "$KEY"`.

`SDK` points to the Connect IQ installation directory, and `KEY` to a DER (PKCS#8) developer key file. The device (`venu441mm`) and compiler flags are in `mutamonkey.config.json`; the SDK and key are not in the repository. Tests and measurements generate a temporary key for each run.

Expected results for a successful run are exit code 0, a complete score, `Killed 22, Survived 10, CompileError 1`, and a mutation score of 68.75% (22 detected out of 32 evaluated). `CompileError` is excluded from the score. The `Tests to add` section in the summary lists only `source/History.mc`.

## Control set C1 cases

| # | Case | How it is produced | State | Exit code |
| --- | --- | --- | --- | --- |
| 1 | detected mutation | mutant in `Intervals.mc`, for example `remaining` | `Killed` (`test_remaining`) | 0 |
| 2 | intentionally uncovered mutation | mutant in `History.mc` | `Survived` | 0 |
| 3 | separate compilation error | `+` → `-` in `Caption.mc` | `CompileError` | 0 |
| 4 | separate runtime failure | simulator port 1234 is occupied during one attempt | `RuntimeError` | 2 |
| 5 | stop on a failing baseline | `always_fails` test is included in the build | invalid run, no mutant attempts | 3 |

Cases 1–3 occur in one run. Case 4 requires another process to occupy port 1234 during one attempt. For case 5, add the `failing` directory to `base.sourcePath` in `monkey.jungle`: `base.sourcePath = source;tests;failing`. The slow `test/sdk/validation.sdk.ts` test (`npm run test:sdk`) runs both variants on a project copy.

## Compare without the simulator

[Preview identical programs](../../docs/preview.md) compiles the original and selected mutants, compares the complete PRG files, and reports the number of potentially unnecessary test runs. From the repository root, run `node dist/cli.js preview --project examples/validation --sdk "$SDK" --key "$KEY"` (or `node ../../dist/cli.js preview --sdk "$SDK" --key "$KEY"` from the project directory).
