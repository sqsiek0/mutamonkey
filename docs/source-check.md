# Source file list check before baseline

`plan` expands Jungle entries for the selected device [using the active-file
selection rules](architecture.md#active-file-selection). Before the baseline,
`run` compares the plan's list with the SDK compiler's list. The check also
catches discrepancies not yet covered by the planner's rules. If a file is
omitted, the run would create no mutants for it even though the assessment
could appear complete.

## What `run` does

After writing the plan and before the baseline, `run` compiles the user's
project (the `source check` stage). It compiles the project, not the input
image, because the image is built from the plan and would repeat any omission
in that plan. The compilation uses the same flags as mutant attempts (device,
key, `-t`, `-l`, `-O`) and the `--timeout-build` limit, plus
`--debug-log-level 1 --debug-log-output <archive>`. The log archive contains a
`config.txt` file with a “Project Source Files” section: canonical absolute
paths of files accepted by the compiler for the device and flags. The tool
converts each path to a real path relative to the project's real root, just as
it does for plan paths, and compares it with every active file in the plan,
regardless of role (mutation files, tests, helpers, files outside `--scope`,
and excluded files). A file outside the project remains an absolute path in
the message.

The comparison excludes only files in run directories under `--out`: when
`--out` is inside `sourcePath`, the compiler reads copies from input images and
attempt workspaces from this and earlier runs. These files go in a separate
`inOutputDirectory` field. A run directory is identified by its marker, not
its name: immediately after creating the directory and before copying input
files, `createRunDir` writes the regular marker file `.mutamonkey-run`, so even
a run interrupted early has it. A file goes into `inOutputDirectory` only if
it is an unplanned file in the tool's copy subtree (`input/` or an attempt's
`workspace/`), inside a directory directly under `realpath(--out)` that has
`.mutamonkey-run` as a regular file (`lstat`, not a symlink or directory), and
that directory does not contain the root of the project being checked. Every
other file under `--out`, and every file explicitly present in the plan, is
compared. The tool treats `input/` and `workspace/` subtrees in its run
directory as its own artifacts, so it does not distinguish a file manually
added to another run's `input/` or `workspace/` from a copy created by an
earlier run.

### User files and older runs under `--out`

A `.mc` file named directly in `sourcePath` can be included in the plan. When
planning directories in `sourcePath`, the planner skips the `--out` subtree,
including user files there (for example, `source/out/lib/Uncovered.mc` when
`--out source/out`). The compiler builds that file, so no mutants are created
for it and the assessment could appear complete. The plan warning about `--out`
inside `sourcePath` says only that copies from input images can break a normal
build. It does not say that a user file is omitted from the plan. Such a file
therefore causes a difference and exit code 4, with its name, like any other
file omitted by the plan. Fix: put `--out` outside `sourcePath`. Setting
`--out` above the project (for example, `..`) changes nothing, even when the
project directory has a name shaped like a run directory: project files are
compared as usual.

Run directories from older tool versions do not have the `.mutamonkey-run`
marker, so their copies under `--out` are included in the comparison and may
end the run with exit code 4. If `missingFromPlan` includes a file under
`realpath(--out)`, the error message mentions this and suggests moving `--out`
outside `sourcePath` or removing the old run directory.

| Result | Next step |
| --- | --- |
| lists match (`equal`) | the run continues |
| lists differ (`differs`) | exit code 4 before baseline; the message names files built by the compiler but absent from the plan, and plan files not built by the compiler; no mutant gets an attempt or `verdict.json` |
| list unavailable (`unavailable`) | the run continues with a warning on stderr and the reason recorded in evidence |

The result depends on whether a list is available, not on the compiler's exit
code. A failed compilation still has a list and is compared: if the lists
match, the run continues and the baseline reports the build failure (exit code
3), as before. A list is used only when compilation terminated by itself with
an exit code (`termination: "process-exit"`, no signal, and non-null
`exitCode`). A compilation stopped by `--timeout-build`, a run signal, or a
signal sent directly to the compiler may have written a log before stopping,
so its list does not decide the result: the outcome is `unavailable`, with a
reason identifying the timeout or signal, even if the list is present or
matches the plan. A signal received by the run during the check, including
while stopping a timed-out compiler, takes precedence: the run exits with code
130 as it would if interrupted before baseline, mutants remain `Pending`, and
there is no exit code 4 or missing-list warning.

## Why a missing list does not block the run

The log flags have been checked only on SDK 9.2.0, the only installed version.
`monkeyc` from SDK 9.2.0 rejects an unknown option with code 101 (“Unrecognized
option”) and does not write an archive, so an SDK without these flags would not
build a project with them. We cannot show that all supported versions have the
flags, so a missing list does not end the run: the project continues to build
as it did before this check, and the user sees a warning with the reason. The
tool distinguishes these reasons:

- `monkeyc` does not accept the log flags (output contains “Unrecognized option”);
- `monkeyc` did not write an archive (for example, without the `-y` key it exits with code 101 before writing a log; the baseline reports the same error);
- the archive has no readable `config.txt`, or `config.txt` has no “Project Source Files” section; the reader checks the archive's central-directory size and CRC-32, so a damaged archive also falls into this case;
- compilation exceeded `--timeout-build` (even if it left a log);
- the compiler was killed by a signal or exited without an exit code (even if it left a log);
- `monkeyc` did not start.

## Evidence in the run directory

- `source-check.json`: `process` (argv, cwd, exit code, signal, `termination`, `durationMs`, log paths as in `compile.json`), `debugLog` (`config`, `no-archive`, `no-config`), `configFile`, `plan`, `compiler`, `inOutputDirectory` (sorted path lists; `compiler` is `null` when no list is available; `inOutputDirectory` contains files in run directories under `--out`), and `result`.
- `source-check/stdout.log`, `source-check/stderr.log`: compiler output.
- `source-check/config.txt`: `config.txt` from the log archive, when available.

The PRG, `gen/`, `mir/`, and log archive are created in a temporary
directory that is removed after the check, so `argv` in `source-check.json`
points to files that no longer exist. The run directory can be inside the
project's `sourcePath`, and the compiler writes its files next to the PRG.

## Facts from SDK 9.2.0

- An in-place compilation with `-o` outside the project writes nothing to the project.
- The list is in `config.txt` after syntax errors and type errors (code 100), with the same files as after a successful build.
- An unknown option returns code 101 and leaves no archive.
- The check costs one project compilation: 1.92–2.16 s in three smoke runs on `examples/validation` (`durationMs` in `source-check.json`, December 21, 2026, Apple M1 Pro). The smoke runs took 19–20 s.
- `test/sdk/sources.sdk.ts` compares project compilation, the plan, and image compilation. The `$(dirs)/More.mc` entry with `dirs = more;shared` selects files in both directories.

## Fake toolchain

The check has its own `listSources` queue in the fake program, so it does not
advance the attempt `compile` queues. A `listSources` recording has a `sources`
field: paths relative to the project directory, which the fake writes to
`config.txt` as absolute paths. Without this field, the compiler leaves no
archive. An empty queue represents a compiler without the log flags (code 101,
no archive), so tests written before the check follow its no-list path.
