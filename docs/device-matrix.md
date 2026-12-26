# Run the device matrix

From the repository root, run `npm ci`. Use the Node.js version required by [package.json](../package.json). The matrix commands build the CLI before running it.

## Check the pipeline with the stub

```sh
npm run demo:device-matrix -- --devices fenix7,venu441mm
```

When it finishes, you will see two result rows.

```text
fenix7: 1/2 (50.00%)
venu441mm: 1/1 (100.00%)
```

`Fixture replay (recorded toolchain)` means the built CLI runs against a fixture copy and replays toolchain recordings. Results are deterministic. Repository files are all that is needed to reproduce them. Both profiles come from the SDK stub.

## Run with a local Connect IQ SDK

- Install the Connect IQ SDK and profiles for every listed device through SDK Manager. Use a machine with a working compiler, simulator, and the Java environment required by the SDK. Use Garmin materials in accordance with the developer agreement. Keep the SDK, simulator, device definitions, and fonts in the local installation. [Garmin guide](https://developer.garmin.com/connect-iq/connect-iq-basics/getting-started/) · [Connect IQ Developer Agreement](https://developer.garmin.com/connect-iq/sdk/)
- Provide a local DER (PKCS#8) developer key file. Keep the key outside the project, repository, and artifact directory. The command passes the key path to the CLI.
- Use a project with native `(:test)` tests and a manifest that supports all specified profiles. Start with a small project. Run times add up, and each device's input images, reports, and logs use separate disk space.

```sh
npm run device-matrix -- --devices fenix7,venu441mm \
  --project "$PROJECT" --sdk "$SDK" --key "$KEY" --out "$MATRIX_OUT"
```

`--devices` takes one comma-separated list of unique identifiers. Allowed characters are lowercase ASCII letters, digits, `_`, and `-`. An identifier must start with a letter or digit. The script runs one `mutamonkey run` per device, in the given order, with the same project and a separate `--device`. Local mode runs the SDK toolchain regardless of the environment variable used for replaying recordings.

## Read the results and evidence

The script prints the path to a new `mutamonkey-device-matrix-*` directory. Use `--out` to change its parent directory. By default, it is the system temporary directory. In SDK mode, choose a location outside the entire `--project` directory. The script resolves symlinks in both paths, even when the target directory does not yet exist. If the output directory overlaps the project or is inside it, the script exits with code `2` before writing artifacts. This prevents the next device from seeing source copies from the previous run.

- `summary.txt` contains one row per device. The percentage is detected mutants among those evaluated on that device.
- `matrix.json` records the mode, result rows, CLI process exit codes and signals, and the relative path of each report found.
- `devices/<id>/stdout.log` and `stderr.log` preserve process output. `devices/<id>/runs/<run-id>/` contains its report and evidence. Each matrix invocation creates a new directory, so reruns read reports only from the current invocation.

Artifacts include source copies and local paths recorded in logs.

| Row | Meaning |
| --- | --- |
| `detected/evaluated (%)` | Complete score with a positive denominator. |
| `N/A` | Complete score with no mutants in the denominator. |
| `invalid run` | The CLI invalidated the run, for example after a baseline error. |
| `incomplete report` | The report describes part of a run or its stored fields disagree with the verdicts. |
| `missing report` | There is no unambiguous regular `report.json` file in the device directory. |

The matrix uses the same aggregator as `node scripts/device-scores.ts DEVICE=REPORT.json ...`. The aggregator checks the report version and device and verifies that the result agrees with the verdicts. Each row keeps its own denominator. The matrix does not average percentages. [report.json contract](report.md)

The matrix exit code is `0` when every CLI succeeds and every row has a percentage or `N/A`. Code `1` means an execution error or an unusable report. The script continues to later devices after an individual CLI error. Code `2` means invalid script arguments. On `SIGINT` or `SIGTERM`, the script stops the current run, skips later devices, and returns `130`.
