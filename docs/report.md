# `report.json` contract for consumers

This document describes the `report.json` fields that a program or agent reading a report can rely on when `reportSchemaVersion: 1`. For each mutant, it answers four questions: what code changed, what the result was, which test detected the change, and where the saved evidence is. `test/report-contract.test.ts` pins these fields for runs using the stub toolchain. The stub does not create three rare `transcript` selection cases: the last attempt has both non-empty stderr and build stdout, the last attempt has only build stdout, or the last attempt has none of the three logs. Only this document describes those cases.

`report.json` is in the run directory (`<out>/<UTC-timestamp>-<random>/`) when `--report` includes the `json` format, which is the default. `mutamonkey report --run <directory>` recreates it from the run directory alone, without the project or SDK. Reading a report does not run a mutant again. It shows the result saved by `run`.

## Paths

Paths in the report do not start with `/` and contain no `..` segment. They have three different bases.

| Base | Fields |
| --- | --- |
| Run directory | `mutants[].dir`, `transcript`, `attempts[].dir`, `attempts[].logs.*`, `files.*`, `timeoutCheck.controlBaseline`, `baseline.attempt`, `baseline.logs.*`, `controlBaselines[].attempt`, `controlBaselines[].triggeredBy.mutant`, `interrupt.attempt` |
| Mutant directory (`dir`) | `attempts[].retryOf.attempt`, `timeoutCheck.triggeredBy`, `timeoutCheck.retry`, `controlBaselines[].triggeredBy.attempt` |
| Project | `mutants[].file`, `files[].path`, `survived[].file`. The pre-change copy of a file is in the run directory under `input/<path>`. |

In an intact run directory saved by `run`, every non-null path points to an existing file or directory. Log references (`attempts[].logs`, `baseline.logs`, and the `transcript` of a mutant other than `Killed`) are calculated from files on disk whenever the report is read. A log reference appears only when the log exists and has content. Other paths, including the `transcript` of a `Killed` mutant, come from the saved JSON files and are not checked when reading the report. If a file is manually deleted, its reference remains.

After a run, `run` removes `workspace/` and `build/` (unless `--keep-workspaces` was supplied), so the report does not point to those directories.

## Mutant fields

Each item in `mutants[]` has the fields in the table. Paths in the table are relative to the run directory unless the description says otherwise.

| Field | Meaning |
| --- | --- |
| `id` | Mutant identifier. |
| `dir` | Mutant directory, for example `mutants/3f84c4da37dc`. The mutant's attempts and records are under it. A timeout-procedure control baseline is outside it, at `timeoutCheck.controlBaseline`. |
| `file` | Path to the changed project file. The pre-change copy is at `input/<file>`. |
| `location` | `line` and `column` of the change, both 1-based. The column uses UTF-16 units (`columnUnit`). |
| `original`, `replacement` | Text before and after the change. |
| `change` | `line` is the first changed line. `before` and `after` contain the full lines before and after the change, joined with LF. `contextBefore` and `contextAfter` include up to two lines on each side of the entire changed fragment. `null` when the file in the input image does not match the saved mutant. |
| `state` | Mutant result: one of `Killed`, `Survived`, `Timeout`, `CompileError`, `RuntimeError`, `Inconclusive`, `Pending`, `NotRun(limit)`, `Ignored`. |
| `reason` | Human-readable description of the result. Its content is not part of the contract. |
| `detectedBy` | Test names to which the final `Killed` result attributes detection of the change. Non-empty only for `Killed`. |
| `failedTests` | All tests with status `FAIL` or `ERROR` (name, status, messages) from the attempt that produced `Killed`. Empty for other states. |
| `transcript` | Main evidence for the result. Described below. |
| `attempts[]` | Mutant attempts in execution order: attempt directory (`dir`), retry information (`retryOf`), build and test process results, and log references (`logs`). |
| `files.mutant` | `mutant.json`, the mutant record from the plan. |
| `files.verdict` | `verdict.json`, the only record of the mutant's result. `null` when the file is missing at read time. |

## Answers to the four questions

The location and content of the change are described by `file`, `location`, `original`, and `replacement`. Find the full lines in `change.before` and `change.after`.

The result is `state`. The counts, completeness, and mutation score for the full run are in `outcome`.

When `verdict.json` is missing, a selected mutant has state `Pending`. Other mutants retain `Ignored` or `NotRun(limit)` from the plan. If the counts differ from those saved in `run.json`, the report recalculates the outcome from the available states and skips comparison with the threshold. The resulting percentage is non-binding. For a zero denominator and for an invalid run, the report shows `N/A`. `outcome.exitCode` retains the exit code of the original run.

After a verdict is lost, a run with exit code 0 or 1 may have `outcome.completeness` set to `partial` in the recreated report. In that case, `annotate` checks that every unresolved mutant was selected, has state `Pending`, and has `files.verdict` set to `null`. It also checks that the counts and score agree with the mutant states. A missing verdict outside the added lines does not block annotation. An unresolved mutant on an added line still makes `annotate` exit with code 4.

The test that detected the change is in `detectedBy`. A test is included only with evidence that execution entered its body: a `FAIL` status or a test function frame on an exception stack. Every name in `detectedBy` is in `failedTests`, and every name in `failedTests` is in `baseline.expectedTests`. `failedTests` may include tests not in `detectedBy` when a test errored without evidence that execution entered its body.

Evidence is in `transcript`, `attempts[].logs`, `files.mutant`, and `files.verdict`. For `Killed`, `transcript` is the test client's stdout from the attempt that decided the result. For other states, it is the first non-empty log from the last attempt in this order: test stdout, build stderr, build stdout. `transcript` is `null` when the mutant had no attempts or the last attempt left none of those logs.

## What the report does not say

An empty `detectedBy` does not mean there was no coverage. It only means the final result is not `Killed`. The report does not measure coverage, so it cannot tell you whether any test executed the changed line. An empty `detectedBy` also does not rule out a test failing in one of the attempts. For example, after a timeout, a retry may produce `FAIL`, while the final result is `Inconclusive`. Those details are available only in the attempt's `parse.json` and `tests.stdout.log`.

`Timeout` counts as a detected mutant, but has no detecting test, so `detectedBy` is empty. Timeout evidence is in `timeoutCheck` and the attempts' `tests.json` files.

`Timeout` requires at least one test to have started in both mutant attempts, the first attempt and the retry. That is, test stdout must contain an `Executing test` line in both. If the test client reaches its time limit without such a line in either attempt, the result is `Inconclusive`, even when the control baseline passes. Such a run has partial completeness and exit code 2, and the threshold is not checked. If the control baseline fails, the run is invalid (exit code 3), as with any timeout. Empty stdout shows only that the client did not finish within the limit, not that the mutant program started running tests. `timeoutCheck` and logs from both attempts are retained. `transcript` points to the last attempt: its test stdout, or, if that is empty, the build log.

A mutant gets `RuntimeError` when the SDK's `shell` did not send its program to the simulator. The tool records every `shell push` invocation in the attempt's `tests.push.log`, and the read result appears in `tests.json` as `push`: `pushed`, `failed` with the `shell` message, or `unknown` when the log is missing. `shell` in SDK 9.2.0 exits with code 0 even when it did not open the file, so a push counts as successful only when the `File pushed successfully` line is present. Such a mutant has one attempt, with no retry or control baseline, because the same path will fail in the same way. This applies when the push fails on the first attempt. If the first attempt times out and the push fails only on the retry, the timeout procedure continues and the result is `Inconclusive` (the retry has no `Executing test` line). A failed baseline push invalidates the run (exit code 3). In every attempt, including baselines and retries, the tool does not wait for the test client limit: when the log contains a complete failed-program-push entry, it stops the client itself. Therefore, that attempt's `tests.json` has `termination: "aborted"`, and the simulator exits with the normal `owner-stop`. The report does not link to `tests.push.log`, and the `report.json` schema is unchanged.

An `Executing test` line also does not prove that the mutant code hung. The tool cannot distinguish a loop in a test from the SDK hanging after a test starts, so the result is still `Timeout`. `report --run` recreates the result saved in `verdict.json` and does not classify mutants again, so runs saved before this rule retain their `Timeout` result.

`Survived` means that all tests in `baseline.expectedTests` passed in the last attempt. A different set of tests produces `Inconclusive`, not `Survived`. The report does not calculate tests separately for each mutant.

The report does not say which attempt decided the result. That field (`decidedBy`) is only in `verdict.json`.

## Examples

Both examples come from a run using the stub SDK toolchain (`completeRun` in `test/helpers/study-runs.ts`), not the real SDK. The test project has a `source/GoalBoundary.mc` file and two tests, `b2_first` and `b2_second`. The entries are shortened: `id`, `operators`, `groups`, `selected`, and context lines in `change` are omitted.

### Killed

```json
{
  "dir": "mutants/3f84c4da37dc",
  "file": "source/GoalBoundary.mc",
  "location": { "line": 17, "column": 22, "columnUnit": "utf-16" },
  "original": ">=",
  "replacement": ">",
  "change": { "line": 17, "before": "        return value >= 4;", "after": "        return value > 4;" },
  "state": "Killed",
  "reason": "tests detected the change: b2_first FAIL",
  "detectedBy": ["b2_first"],
  "failedTests": [{ "name": "b2_first", "status": "FAIL", "messages": ["DEBUG (19:50): B2_PAYLOAD=RETURN-FALSE;TEST=first"] }],
  "transcript": "mutants/3f84c4da37dc/attempts/0001/tests.stdout.log",
  "interruptedBy": null,
  "timeoutCheck": null,
  "attempts": [
    {
      "dir": "mutants/3f84c4da37dc/attempts/0001",
      "retryOf": null,
      "durationMs": 0,
      "compile": { "termination": "process-exit", "exitCode": 0 },
      "tests": { "kind": "ran", "termination": "process-exit", "exitCode": 1 },
      "logs": {
        "compileStdout": "mutants/3f84c4da37dc/attempts/0001/compile.stdout.log",
        "compileStderr": null,
        "testsStdout": "mutants/3f84c4da37dc/attempts/0001/tests.stdout.log",
        "testsStderr": null,
        "simulatorStdout": null,
        "simulatorStderr": "mutants/3f84c4da37dc/attempts/0001/simulator.stderr.log"
      }
    }
  ],
  "files": { "mutant": "mutants/3f84c4da37dc/mutant.json", "verdict": "mutants/3f84c4da37dc/verdict.json" }
}
```

From this entry, a consumer can read that `>=` was changed to `>` on line 17 and that test `b2_first` detected it. The test run from this attempt is in `transcript`.

### Survived

```json
{
  "dir": "mutants/49895529ec09",
  "file": "source/GoalBoundary.mc",
  "location": { "line": 5, "column": 22, "columnUnit": "utf-16" },
  "original": ">=",
  "replacement": ">",
  "change": { "line": 5, "before": "        return value >= 0;", "after": "        return value > 0;" },
  "state": "Survived",
  "reason": "all expected tests pass (2)",
  "detectedBy": [],
  "failedTests": [],
  "transcript": "mutants/49895529ec09/attempts/0001/tests.stdout.log",
  "interruptedBy": null,
  "timeoutCheck": null,
  "attempts": [
    {
      "dir": "mutants/49895529ec09/attempts/0001",
      "retryOf": null,
      "durationMs": 0,
      "compile": { "termination": "process-exit", "exitCode": 0 },
      "tests": { "kind": "ran", "termination": "process-exit", "exitCode": 1 },
      "logs": {
        "compileStdout": "mutants/49895529ec09/attempts/0001/compile.stdout.log",
        "compileStderr": null,
        "testsStdout": "mutants/49895529ec09/attempts/0001/tests.stdout.log",
        "testsStderr": null,
        "simulatorStdout": null,
        "simulatorStderr": "mutants/49895529ec09/attempts/0001/simulator.stderr.log"
      }
    }
  ],
  "files": { "mutant": "mutants/49895529ec09/mutant.json", "verdict": "mutants/49895529ec09/verdict.json" }
}
```

From this entry, a consumer can read that `>=` was changed to `>` on line 5 and that both tests in `baseline.expectedTests` passed. The consumer cannot tell whether either test executed line 5.

### Corresponding examples in `examples/validation`

On the real SDK, the counterpart to the `Killed` example is the `remaining` function mutant in `source/Intervals.mc`: line 8, `-` → `+`, changing `return duration - elapsed;` to `return duration + elapsed;`. The expected result is `Killed` with `detectedBy: ["test_remaining"]`. The counterpart to the `Survived` example is the `isImproving` function mutant in `source/History.mc`: line 16, `>` → `<=`. No test calls this function, so the expected result is `Survived` with an empty `detectedBy`. The results in this paragraph are expected according to the [project README](../examples/validation/README.md), not copied from a generated report.

See also [GitHub Actions mutant annotations](github-annotations.md).
