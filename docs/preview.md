# Preview identical programs

`preview` shows which changes produce exactly the same PRG file as the original or an earlier mutant. Each such match is one potentially unnecessary full test-suite run. The preview runs only the compiler. A regular `run` still tests every compiled mutant and calculates the result as before.

From the repository root, after `npm ci && npm run build` (requires Node.js `>=24.14.1`), you can inspect the [validation project](../examples/validation/README.md).

```sh
node dist/cli.js preview --project examples/validation --sdk "$SDK" --key "$KEY"
```

`SDK` points to the Connect IQ installation directory, and `KEY` to the developer key file. The same project, device, test, exclusion, compiler flag, key, and build timeout settings as in `run` apply. The `--scope` and `--limit` options narrow the selection. The comparison includes only the mutants selected in this one invocation.

## Reading the result

The terminal shows the ID, file, location, and change for each matched or rejected mutant. `identical PRG to baseline` means it matches the original. If an ID follows `to`, it identifies the first mutant with the same program.

- Three mutants identical to the original mean three potential savings.
- Three mutants identical to each other but different from the original mean two. The first program still needs testing.
- A mutant rejected by the compiler does not save a run. There is no program to test.

The count assumes one test-suite run per compiled mutant. It does not include retries after a timeout or compilation cost. File identity applies to the specific build environment. It does not prove source equivalence or test reproducibility.

## How we know the right files are being compared

SDK 9.2.0 stored full paths to sources and compiler-generated files in the PRG. In an experiment on `venu441mm`, changing only the directory name from A to B affected eight bytes of paths and 1022 bytes of signatures. Comparing files from separate directories in a regular `run` would miss these matches.

The preview saves an input copy and a plan. For each compilation, it restores sources from that copy and starts with an empty output directory. Paths remain fixed within one series. It first builds the original, then each selected mutant with one change, and finally the original again. For N mutants, this is N + 2 compilations.

The comparison considers only freshly built, non-empty files. SHA-256 helps find candidates. Every match is checked by comparing all bytes, including signatures. During the run, space is needed for one copy of each distinct PRG. Working copies and programs are removed when the run finishes.

## Files and errors

The directory under `--out` retains `input/`, `plan.json`, and compilation evidence in `compiles/<baseline|ID-prefix|repeat>/`. These contain the compiler command, changed source hash, program information, and logs. Working paths in the command refer to the time of compilation.

After a successful comparison, `preview.json` is created. The `--json` option prints the same document. Version 1 contains `baselineSha256`, `potentialTestRunsSaved`, and a list of `comparisons`. Each entry gives the full `id`, relative `evidence` directory, `sha256` or null for a rejected compilation, and `identicalTo` (baseline, full ID of an earlier mutant, or null when there is no match). Find the change by `id` in `plan.json`.

Exit code 0 means the comparison completed. If a reliable mutant compilation result is missing (code 2), the original could not be built, or its copies differ (code 3), the preview does not report an estimate. A signal interruption during compilation gives code 130.

## Check on SDK 9.2.0

For the validation project with `-t -l 3 -O 0` on `venu441mm`, 32 distinct mutant programs were produced, each different from the original. The compiler rejected the change in Caption.mc. The savings were zero.

A separate [test on a project copy](../test/sdk/preview.sdk.ts) with `-O 3` checks two cases. Changing `0 + 0` to `0 - 0` produces an identical program, while changing `n - 1` to `n + 1` changes it. The preview reports one potential saving. This test alone can run without the simulator after building the CLI.

```sh
node --test test/sdk/preview.sdk.ts
```

## Optional API availability mutation

The `--has-to-false` flag in `plan`, `preview`, and `run` adds the `HasToFalse` operator from the `garmin` group to the 21 default rules. Each mutant replaces one complete `object has :symbol` expression with `false`. As a result, the program also skips evaluating the object on the left. For example, `!(obj has :method)` becomes `!(false)`.

The mutation includes parentheses around operands and preserves parentheses around the whole condition. For example, `!((obj) has (:method))` becomes `!(false)`. The expression can span multiple lines. Outside the changed range, the file retains its original bytes, including the BOM and CRLF line endings.

If `false` would touch an adjacent word, the plan includes a space on the appropriate side in `replacement`. For example, `return(obj) has (:method)and ok;` becomes `return false and ok;`.

In the terminal, `preview`, `run` progress, the `Tests to add` list, and text annotations show the whole expression on one line. The `original` field in JSON preserves its line breaks.

On a Mac with `SDK` and `KEY` set, run this from the repository directory after building the CLI:

```sh
project=$(mktemp -d)
cp -R test/fixtures/catalogue-covered/. "$project/"
cp test/fixtures/has-to-false/Capabilities.mc "$project/source/"
node dist/cli.js preview --project "$project" --sdk "$SDK" --key "$KEY" \
  --scope source/Capabilities.mc --has-to-false --json
```

The plan includes two replacements of a `has` expression and one replacement of `&&` with `||`. Check the compilation result of each mutant in the preview report.
