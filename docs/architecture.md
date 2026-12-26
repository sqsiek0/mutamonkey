# Tool architecture and behavior

Details for people and agents changing a given module. Core rules and commands
are in [AGENTS.md](../AGENTS.md).

## Planning and reading the project

`plan` reads Jungle, plans mutants from the `initial-1` catalogue, and writes
the input image and `plan.json` to the run directory. It does not start the
compiler or simulator. It reads device definitions from
`<ConnectIQ>/Devices`, the language list from `bin/projectInfo.xml`, and the SDK
version from `bin/version.txt`. The version is included in `configIdentity`.
CLI tests use `stubSdk(t)`.

## Active-file selection

`src/jungle-reader.ts` privately loads the parser and qualifier resolver from
the pinned `@markw65/monkeyc-optimizer` 1.2.7. It uses inheritance rules and
default device qualifiers. The standalone prototype expanded lists but missed
entries inherited by a device. The private copy expands each alternative in a
compound value separately. The adapter receives the selected device's values
before the library filters paths.

For a disallowed pattern shape, a comment after a value before the next
assignment, or the `sourceExcludes` property, the parser reports the Jungle
line. A comment after the value in the final assignment is allowed.
`excludeAnnotations` contains the effective values from Jungle. The compiler
does not apply annotations from `<build><exclude>` in resources.

`src/jungle-adapter.ts` selects active files according to SDK rules.
`*suffix` matches one directory, while `**suffix` also matches subdirectories.
Suffix matching is case-sensitive. Hidden files and directories participate in
matching. A directory that matches a pattern and ends in `.mc` is traversed
fully. A resource pattern includes all contents of the matched directory. A
directory entry without a pattern includes subdirectories too. During
traversal, the compiler follows symlinks whose names end in `.mc`. Dangling
symlinks add nothing. A pattern directory path that passes through a regular
file, a traversal loop, or an unreadable directory ends planning with exit code
4.

Source, resource, and manifest paths are resolved segment by segment. After a
symlink, `..` moves to the parent of its target. Mutants use real paths, so
`tests.sources`, `tests.helpers`, `--scope`, and `exclude` match the file's
location. Planning ends with exit code 4 if an active path leaves the project
and returns, or names an absolute path inside the project. Recursively
traversing a parent of the project ends with exit code 4 before reading its
contents. Exit code 4 also covers a symlink named `.mc` found in a traversed
directory reached through another symlink. The SDK may use the symlink's name
in this configuration.

The input image and attempt directory place files at their real paths in the
project and recreate required symlinks as relative links. The `directories`
field in `input/manifest.json` records directories that copying files and
symlinks alone would not create. This includes empty symlink targets needed to
resolve `..`. Images without this field still work. Resources behind a symlink
outside the project are copied under the names used in Jungle, including
through nested symlinks. Planning ends with exit code 4 when a Jungle entry
uses `..` after passing through an external symlink. The parent of a copied
directory may point elsewhere. A symlink target itself may contain `..`
because the image copies content from the resolved target.

While traversing resources, the adapter follows symlinks to directories inside
the project. It recreates a symlink if it found a file behind it that matches
a `resourcePath` entry. For example, the image recreates
`resources/images -> ../alt`, allowing `drawables.xml` to read
`images/icon.png`. If traversal encounters a directory symlink that leads
outside the project or to an ancestor, the adapter refuses to recreate the
image with exit code 4 and reports the Jungle line. This also applies to
symlinks discovered inside an external resource directory. For each
`resourcePath` value, the adapter remembers the shared-directory traversal
result for the given copy path and pattern. It skips `.git` metadata, so
changes there do not affect `identity.input`.

The compiler test requires an SDK with device `venu441mm` on macOS. It compares
the project's debug list with the plan and with a successful build of the
image. For paths that cannot be recreated, it requires a successful project
build and exit code 4 from planning. The command does not start the simulator.

```sh
npm run build
JAVA_TOOL_OPTIONS=-Djava.awt.headless=true MUTAMONKEY_REQUIRE_SDK=1 node --test --test-name-pattern='#101 Jungle resolver and input replay' test/sdk/sources.sdk.ts
```

## Planner pipeline

The planner pipeline (`buildPlan` in `src/plan.ts`) has explicit C5 steps:
active sources; generation and deduplication (`planMutants`); suppression of
`(:test)` declarations and declarations annotated in `excludeAnnotations`
(because the build skips them); `exclude` suppressions and manual
equivalence via `equivalent` (`silence`); and the `--limit` cap (`applyLimit`,
both in `src/mutation/selection.ts`). Each mutant in `plan.json` has a
`disposition`: `Pending`, `Ignored` with a reason, or `NotRun(limit)`. A stale
entry is added to `warnings` (stderr and `plan.json`) and suppresses nothing.
`identity.input` and `identity.config` from `plan --json` are values for an
`equivalent` entry; configuration identity (`src/study-identity.ts`) includes
only the device and compilation flags. `run` uses the same plan: it attempts
only `Pending`, while `Ignored` and `NotRun(limit)` get a `verdict.json`
without an attempt directory.

## Source-file list check before baseline

Before the baseline, `run` compares the plan's active files with the compiler
(`src/run/source-check.ts`, described in [source-check.md](source-check.md)).
It compiles the user's project in place (not the input image) with a debug log
through the toolchain boundary's `listSources`, reads “Project Source Files”
from `config.txt` in the log archive (`src/toolchain/zip.ts`), and compares
real paths relative to the real root (`ProjectRead.root`) with every file in
the plan, across all roles. The `inOutputDirectory` field contains only
unplanned copies from `input/` and attempt `workspace/` directories in run
directories directly under `realpath(--out)`. Such directories are identified
by the regular `.mutamonkey-run` marker (`RUN_DIR_MARKER`) written by
`createRunDir` before the input copy, and are excluded if one contains the root
of the project being checked. Every other file under `--out`, including copies
from older versions without the marker, and every file explicitly in the plan
is compared. Only a list from a compilation that exited on its own with an
exit code is used (`termination: "process-exit"`, `signal: null`,
`exitCode !== null`), regardless of the exit code. A difference ends the run
with exit code 4 before baseline and names the files. If `missingFromPlan`
contains a file under `realpath(--out)`, the message also reminds the user
about copies from older runs under `--out`. A missing list (compiler without
log flags, missing archive, unreadable archive, timeout, or signal termination)
produces a warning and the run continues. A signal received during the check
takes precedence: exit code 130, mutants `Pending`. The ZIP reader checks size
and CRC-32 from the central directory. Evidence is in `source-check.json` and
the `source-check/` directory in the run directory; the check PRG is created in
a temporary directory. The fake has a separate `listSources` queue (the
recording's `sources` field, supplied through `synthetic` in tests); an empty
queue represents a compiler without the log flags. Stubs for `monkeyc` in
`run-interrupt-processes.test.ts` reject these flags with code 101 so the
interruption reaches baseline compilation.

## Attempt execution and fake toolchain

`run` executes the baseline and mutants through the SDK toolchain boundary
(`src/toolchain/`). `run` tests replace it with a fake toolchain using
`fakeRun(t, args, { cwd, program })` from `test/helpers/fake-run.ts`: `program`
is a queue of recordings from `test/fixtures/toolchain/recordings/`, and
successive attempts (baseline, mutant attempts, retries, and control baselines)
consume entries in execution order. Tests provide recordings with no source in
the studies (for example, a compilation deadline) through `synthetic`; they
are created only in the test directory, never in
`test/fixtures/toolchain/recordings/`. A `startSimulator` recording with
`listening: true` and an end state other than `owner-stop` represents a
simulator that listened and then ended by itself during tests; without the
`listening` field, only `owner-stop` listens. `fakeRunGated` pauses the CLI
while reading one recording (FIFO) so a test can change an active run's state,
for example by seeding attempt directories.

On macOS, Launch Services starts the simulator hidden (`open -W -j -g -n -a`,
`hiddenSimulatorArgv` in `src/toolchain/commands.ts`,
`src/toolchain/hidden-simulator.ts`): no window appears, and focus stays where
it was. The application is not a child process, so `hidden-simulator.ts` finds
it by the session's `TMPDIR` (`ps -E`), stops it by signaling its PID, and
routes its output to `simulator.*.log` through `--stdout`/`--stderr`. Its exit
code and signal are unknown (`null`), so `describeEnd` writes `exit status
unknown`, and classification depends only on `termination`. The fake SDK has no
`Info.plist`, so `createToolchain` starts it directly (`SimulatorLaunch`
`direct`), as on other systems.

Each simulator session has its own port (`allocateSimulatorPort`, passed to
the simulator through `SHELL_SERVER_PORT`) and its own `simulator-tmp/`
directory used as `TMPDIR`, `HOME` (lock for one `Sim-<user>` instance), and
`CFFIXED_USER_HOME` (`simulator.ini`; devices and fonts are symlinked from the
shared Connect IQ directory). This avoids conflicts with another simulator on
the machine and does not change its settings. The session starts with default
simulator settings, without the user's `simulator.ini`; symlinks are removed
from `simulator-tmp/` when the simulator exits (`releaseSimulatorHome`). If a
process other than the simulator listens on the session port (checked with
`lsof`), startup ends with `port-busy`, and `shell` without
`--transport_args=` fails instead of contacting the default port 1234.
`coexistence.sdk.ts` runs alongside a foreign simulator on port 1234 and checks
that nothing reached it.

The SDK test client searches for a simulator on ports 1234–1238 through
`shell`, so SDK `monkeydo` works through a symlink in the copied program's
directory, alongside a `shell` script that directs every invocation to the
session port (`testClientFiles` in `src/toolchain/commands.ts`). The script
runs `shell push` without `exec`, passes through output and exit code unchanged,
and appends them to the attempt's `tests.push.log` in one write (it assembles
the entry alongside in `shell.push.rec`). This ensures a script killed in the
middle does not leave a header without output. `readPushLog`
(`src/run/push.ts`) exposes this as `push` in `tests.json`; an unsuccessful
program push (without `File pushed successfully`) is `RuntimeError` after one
attempt. The attempt reads this log every 250 ms and immediately stops only
the test client after an unsuccessful push: with its own `AbortController`,
combined with the run signal through `AbortSignal.any`. The simulator is then
still stopped by its owner (`owner-stop`), and `tests.json` has
`termination: "aborted"`.

Only a settled entry counts (`readSettledPushLog`): a program entry followed
by the next header, because a file read during an append may not see the full
write, and exit code 0 without `File pushed successfully` would look like a
failed push. A failed push decides the attempt regardless of what stopped the
client, so a signal received afterward does not interrupt it (`endedByStop`):
the mutant remains `RuntimeError`, while the baseline makes the run invalid
(exit code 3) with the signal in `run.json`. The fake writes this log only from
a recording with a `push` field.

`npm run test:sdk` runs the slow tests in `test/sdk/*.sdk.ts` against the local
SDK, real simulator, and `monkeydo`. They are not included in `npm test` and
are skipped when the SDK is unavailable. `shell push` in SDK 9.2.0 does not
open a PRG with a long absolute path, yet exits with code 0. The test client
then waits for an application that never starts, so attempts run tests on a
copy of the program in a short temporary directory (removed after the attempt,
so `argv` in `tests.json` points to a copy that no longer exists).
`long-path.sdk.ts` runs a deeply located project through `run`.

A recording can have a `holdMs` field: replay waits for that many ms or until
the run's `AbortSignal` (after writing logs), giving a test running as a
background process (`startFakeRun`) time to send SIGINT or SIGTERM. Tests
create `aborted` recordings with `holdMs` through `synthetic`, never as
fixtures. `catalogue.sdk.ts` runs the `catalogue-covered` fixture (one covered
site per original in the catalogue) through `run`: each of 21 replacements
produces one `Killed` mutant, mutants in functions without tests are
`Survived`, and replacing `+` with `-` on strings is `CompileError`.
`sources.sdk.ts` compares the active-file list with the compiler across several
Jungle configurations in the test project's `source-selection` fixture: with
the “Project Source Files” list from the `monkeyc` debug log
(`--debug-log-output`) and with a probe that breaks the syntax in each `.mc`
file (`test/helpers/sdk-sources.ts`).

## Validation project

The validation project, `examples/validation` (described in its `README.md`),
is a small Connect IQ app with native `(:test)` tests and a pinned set of 33
mutants: `source/Intervals.mc` is covered by tests (`Killed`),
`source/History.mc` intentionally is not (`Survived`), and
`source/Caption.mc` has string concatenation whose mutant fails type checking
(`CompileError`). `failing/RedTest.mc` exists only for a failing baseline and
is not in `monkey.jungle`. Tests copy the project through
`exampleDir(t, "validation")`.

`test/sdk/validation.sdk.ts` checks five C1 control cases against the real
SDK: a complete run with a complete assessment and exit code 0 (the test
runtime target is 10 minutes from C1); one attempt failing at runtime (the
test kills the last mutant's session simulator with SIGKILL, identified by its
`TMPDIR`, when the test client starts; `RuntimeError`, exit code 2); and a
failing baseline (the `failing` directory is added to `sourcePath` in the
project copy; exit code 3, with no mutant attempts). Mutant counts in each
function are pinned in that test's `COVERED` and `UNCOVERED` tables. A project
change that adds or removes a mutation site therefore requires updating them.
`npm run measure:validation` (`scripts/measure-validation.ts`) measures full
run time over several repetitions and breaks it into attempt stages using
evidence in run directories (`test/helpers/run-timing.ts`). Measurement
results and the derivation of default timeouts (`src/timeouts.ts`) are in
`docs/validation.md`; `test/timeouts.test.ts` pins these timeouts in `run`,
help, and documentation.

## Result model

The C2 result model lives in one place, `src/run/results.ts`:
`STATE_ROLES` maps each of the nine states to its contribution to score and its
effect on completeness, `assess` calculates counts, completeness, and score
from the final states of all planned mutants, and `exitCodeOf` provides the
exit code. The orchestrator does not calculate states itself: it collects one
state per mutant (planner disposition, procedure verdict, or `Pending`) and
calls `assess`. The termination reason is a `Termination` variant (`finished`,
`invalid`, `interrupted`), not a condition in `study()`: interruption by a
signal gives a partial assessment with mutants `Pending` and exit code 130,
regardless of the threshold (`Assessment.interrupted`). After a run with exit
code 0–3, every planned mutant has exactly one `verdict.json` shaped as
`VerdictRecord`; after code 5, unresolved mutants may not have one.

## Reports

Reports (`src/report/`) come from one `RunReport` model, which `readRunReport`
builds only from the run directory (`run.json`, `plan.json`, `input/`,
`mutants/*`, `baseline/`, `control-baseline/`): no SDK, project, or
configuration is required. The terminal (`render-terminal.ts`), `report.json`
(`reportSchemaVersion`), and `report.html` (`render-html.ts`, a single file
with no network dependencies) render this model. `run` and `report` use the
same path, so `report --run` reproduces `report.json` byte for byte. The model
contains nothing from the invocation (absolute paths or generation time).
Writing reports in `run` happens in one loop with the final `run.json` write
(`saveFinalAndReport`): a signal received during writing is recorded in
`run.json` and forces the report to be written again. Terminal progress and
summary go through `Screen` (`src/run/screen.ts`), which accounts for
`--report`, `--quiet`, `--no-color`, `FORCE_COLOR`, and `NO_COLOR`. After an
attempt, `workspace/` and `build/` are removed (unless `--keep-workspaces`),
while summaries remain in `compile.json` and `program.json`. Report tests use
prepared runs from `test/helpers/study-runs.ts` and check HTML after parsing
(`test/helpers/html.ts`, parse5), not by appearance. Fields in `report.json`
that consumers may rely on (change, state, `detectedBy`, `failedTests`,
`transcript`, and evidence links) are described in `docs/report.md` and pinned
by `test/report-contract.test.ts`, which does not check the content of `reason`.
