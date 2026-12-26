# Validation on a small project: control set C1 and default timeouts


## Validation project

`examples/validation` is a small Connect IQ application with native `(:test)` tests (see its README). It has three scopes, each producing a different mutant state:

| File | Scope | Mutants | State |
| --- | --- | ---: | --- |
| `source/Intervals.mc` | test-covered: each function has a test with a boundary and a non-boundary case | 22 | `Killed`, each detected by `test_<function>` |
| `source/History.mc` | intentionally uncovered: no test calls these functions | 10 | `Survived` |
| `source/Caption.mc` | string concatenation with plus: replacing it with minus fails type checking | 1 | `CompileError` |

There are 33 mutants in total. This is a pinned set: the mutant count for each function is recorded in the `COVERED` and `UNCOVERED` tables in `test/sdk/validation.sdk.ts`, so the test fails if a project change adds or removes a mutation site. A full run without failures exits with code 0, a complete score, and a mutation score of 68.75% (22 detected out of 32 evaluated); `CompileError` is excluded from the score.

## Control set C1

The five cases are run by `test/sdk/validation.sdk.ts` (`npm run test:sdk`) with the real SDK, simulator, and `monkeydo`, each time on a fresh project copy in a temporary directory.

| # | Case | How it is produced | State | Exit code |
| --- | --- | --- | --- | --- |
| 1 | detected mutation | mutant in `Intervals.mc`, for example `duration - elapsed` changed to `+` | `Killed`, detected by `test_remaining` | 0 |
| 2 | intentionally uncovered mutation | mutant in `History.mc` | `Survived` | 0 |
| 3 | separate compilation error | `name + state` changed to `-` in `Caption.mc`; the compiler exits with code 105 | `CompileError` | 0 |
| 4 | separate runtime failure | the simulator for one attempt is killed while its tests are running | `RuntimeError` | 2 |
| 5 | stop on a failing baseline | the `always_fails` test is added to the build | invalid run, mutants `Pending` with no attempts | 3 |

**Cases 1–3** occur in one run. For each of the 33 mutants, the test checks the state in the table above, exactly one attempt, and complete evidence (`compile.json`, `program.json`, `tests.json`, `parse.json`, and logs). A different PRG hash for each mutant than the baseline proves that the correct fresh program was built and run. `Killed` requires a failing test with evidence that its body was entered (status `FAIL`, `returned-false`), while `Survived` passes all 12 tests. The `CompileError` mutant has no program or test evidence: the compiler rejected it with `Cannot perform operation 'sub' on types`.

**Case 4.** After saving the plan, the test waits for the test client to start (`tests.stdout.log`) during the last mutant attempt in execution order, then sends SIGKILL to that session’s simulator. The test identifies the simulator from the attempt’s private `TMPDIR` in its environment, so no other simulator on the machine is affected. Using the last mutant guarantees that no later attempt needs the simulator. The attempt has a program from the real compiler and test-client evidence. The simulator session had already ended on its own (`process-exit`) before the owner stopped it; the exit status is unknown (`exit status unknown`) because a simulator launched through Launch Services is not a child process, and the `pid` in the evidence is the killed application’s PID. This is a recognized tool failure, not a timeout. The other 32 mutants have the same states as in the successful run. `RuntimeError` is excluded from the score and is not a detection: the score is partial with one unresolved mutant, and the provisional score excludes the target of the failure.

**Case 5.** The test adds the `failing` directory to `base.sourcePath` in a copy of `monkey.jungle`, so `always_fails` is included in the build. The unmutated run uses the real test client: all 12 project tests pass, and `always_fails` returns false. The tool exits with code 3 and a reason message. No mutant gets an attempt directory, and each has a `Pending` state with a reason in `verdict.json`. The score is `N/A`.

After each of the three runs, the test checks that no SDK process remains. For case 4, it also checks that the session port is no longer listening.

## Full-run timing measurement

### Method

`npm run measure:validation -- [--repeats N]` (`scripts/measure-validation.ts`, three repetitions by default) runs N full `mutamonkey run` executions without timeout flags. Each uses a fresh copy of the validation project in a separate CLI process. Run time is the CLI process duration from launch to completion, when the report is ready; this covers C1, including the build, unmutated tests, and mutant attempts. `test/helpers/run-timing.ts` calculates the stages from evidence in the run directory:

| Stage | Source in run directory | Limited by |
| --- | --- | --- |
| build | `compile.json`: `monkeyc` process time | `--timeout-build` |
| simulator startup | `tests.json`: time from simulator launch until it listens on the port | `--timeout-start` |
| tests | `tests.json`: `monkeydo` process time | `--timeout-test` |
| simulator shutdown | `tests.json`: from test-client completion until the simulator session closes | no timeout |

The measurement rejects any repetition that exits with a nonzero code, has an incomplete score, or leaves an SDK process behind. It exits with code 1 if any run exceeds 10 minutes. The slow `validation.sdk.ts` test prints the same breakdown for its full run and has a 10-minute timeout.

### Measurement results

Translated output from `npm run measure:validation` on November 25, 2026, 14:43–14:52 UTC. `darwin 25.6.0` is the macOS 26.6.2 kernel.

```text
Run timing: examples/validation
Environment: darwin 25.6.0 arm64, 10 CPU (Apple M1 Pro), Node v24.14.1, SDK 9.2.0, mutamonkey 0.0.0, 2026-11-25T14:43:22.172Z.

Run time covers the CLI process from launch until the report is ready. Stage times come from run artifacts.
Build and test times cover the monkeyc and monkeydo processes respectively. Startup ends when the simulator
listens on its port. Shutdown starts when the client exits and ends when the simulator session closes.
Other time includes CLI startup, project loading, the input image, planning, evidence and reports.
Each stage shows its total and longest attempt. Load is the one-minute average before and after each run.

| Run | Duration | Attempts | Build (monkeyc) | Simulator startup | Tests (monkeydo) | Shutdown | Other | Load |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 159.1 s | 34 | 71.1 s (max. 3.41 s) | 5.3 s (max. 0.21 s) | 81.0 s (max. 2.59 s) | 1.0 s (max. 0.10 s) | 0.6 s | 13.4 → 12.1 |
| 2 | 159.9 s | 34 | 71.7 s (max. 4.06 s) | 5.4 s (max. 0.27 s) | 81.1 s (max. 2.70 s) | 1.1 s (max. 0.13 s) | 0.6 s | 12.1 → 8.4 |
| 3 | 156.2 s | 34 | 68.4 s (max. 2.53 s) | 5.3 s (max. 0.21 s) | 80.8 s (max. 2.66 s) | 1.0 s (max. 0.04 s) | 0.6 s | 8.4 → 5.9 |

Repetition 1, first attempt (baseline/attempts/0001, cold start): build 2.18 s, simulator startup 0.21 s, tests 2.47 s.
Repetition 2, first attempt (baseline/attempts/0001, cold start): build 2.21 s, simulator startup 0.21 s, tests 2.46 s.
Repetition 3, first attempt (baseline/attempts/0001, cold start): build 2.53 s, simulator startup 0.16 s, tests 2.43 s.

All repetitions by stage (102 attempts). “Over 3× median” counts attempts where a stage took more than three times its median; these are attempts stretched by machine load that raise the average and maximum.
  build (monkeyc)        median   1.96 s, mean   2.07 s, maximum   4.06 s, over 3× median: 0 of 102
  simulator startup           median   0.16 s, mean   0.16 s, maximum   0.27 s, over 3× median: 0 of 99
  tests (monkeydo)           median   2.45 s, mean   2.45 s, maximum   2.70 s, over 3× median: 0 of 99
  simulator shutdown     median   0.03 s, mean   0.03 s, maximum   0.13 s, over 3× median: 3 of 99

Average share of run time: build (`monkeyc`) 44.4%, simulator startup 3.4%, tests (`monkeydo`) 51.1%, simulator shutdown 0.7%, outside attempts 0.4%.
The average is 4.66 s per attempt (total run time divided by 102 attempts).
At this attempt duration, about 128 attempts fit in 10 minutes.
Run time: shortest 156.2 s, median 159.1 s, longest 159.9 s.
C1 goal, full run within 10 minutes: met.
Observed stage maxima across 102 attempts: build 4.06 s, simulator startup 0.27 s, tests 2.70 s.
```

The three repetitions took 156–160 s, about 2.7 minutes. The 10-minute goal is met with at least a 3.7× margin.

**Check runs.** An hour earlier, from 14:08 to 14:31 UTC, five full runs of the same project were made on the base-branch code (the same toolchain path, with the old default timeouts), each in a separate `mutamonkey run` process. Stage breakdowns used the same formula as `test/helpers/run-timing.ts`, but a one-off script not in the repository, so these rows cannot be reproduced with a command. The machine was under heavier load from other processes.

| Run | Time (UTC) | Load from before and after the run | Duration | Build: max | Simulator startup: max | Tests: max | Shutdown: max |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 14:08 | 19.8 after the run | 238.4 s | 22.2 s | 0.26 s | 10.1 s | 7.1 s |
| 2 | 14:15 | 15.2 → 14.5 | 192.6 s | 16.8 s | 0.21 s | 5.8 s | 7.0 s |
| 3 | 14:18 | 14.5 → 22.8 | 194.8 s | 20.1 s | 6.2 s | 11.6 s | 0.05 s |
| 4 | 14:22 | 22.8 → 10.1 | 171.5 s | 14.7 s | 0.26 s | 2.6 s | 0.06 s |
| 5, first run of the slow test | 14:28 | 5.4 → 7.9 | 170.2 s | 14.5 s | 0.22 s | 2.5 s | 0.04 s |

### What limits run time

1. **Number of attempts times fixed attempt cost.** Attempts run sequentially because each gets a fresh simulator session. In a typical attempt (the median), compilation takes 1.96 s, simulator startup 0.16 s, the test client 2.45 s, and simulator shutdown 0.03 s. Two JVM startups (the compiler and test client) account for 95.5% of run time. A full validation project run has 34 attempts at about 4.66 s each. The first attempt (cold start) is similar to the rest: builds take 2.18–2.53 s.
3. **Machine load.** In the main measurement, at an average load of 6–13, no build, simulator startup, or test attempt exceeded three times its stage median. In four check runs at a load of 10–25, individual builds took 15–22 s in every run; one simulator startup took 6.2 s and its test client took 11.6 s. The longest check run (238.4 s) took half again as long as the measurement median (159.1 s), despite having the same number of attempts. Under load, the machine limits run time, not the tool. A slow attempt can also occur at lower load: in run 5, at a load of 5–8, one build took 14.5 s.
2. **Test-suite size has little effect while tests are short.** Here the test client runs 12 tests in a median of 2.45 s. In study B4, the same client ran 2 tests in 2.46–2.61 s. Client time is therefore mostly startup and program initialization, rather than the number of tests.
4. **Occasional slow simulator shutdown.** Simulator shutdown usually takes 0.03 s. In the measurement, 3 of 99 sessions took more than three times the median to close (up to 0.13 s); in the check runs, two sessions took about 7 s.

At 4.66 s per attempt, about 128 attempts fit in 10 minutes. At the average attempt time of the longest check run (7.0 s), about 86 fit. The tool measurement is therefore within the B4 estimate (80–100 runs in 10 minutes, calculated from a small fixture and a different instrument), and exceeds its upper bound without load.

## Default timeouts

The default timeouts are 90 s for builds, 30 s for simulator startup, and 50 s for tests.

Rule: a phase timeout is at least four times the longest observed attempt for that phase, rounded up to the next 10 seconds. We use the longest attempt across all observations, the main measurement and check runs (272 attempts), because the maximum depends on machine load during measurement and the timeout must protect attempts on a loaded machine too.

| Phase | Attempt median (measurement) | Longest attempt in measurement | Longest observation overall | Timeout | Timeout ÷ longest observation | Timeout ÷ median |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| build | 1.96 s | 4.06 s | 22.2 s | 90 s | 4.0× | 46× |
| simulator startup | 0.16 s | 0.27 s | 6.2 s | 30 s | 4.8× | 188× |
| tests | 2.45 s | 2.70 s | 11.6 s | 50 s | 4.3× | 20× |

Why use a factor of four:

- The longest observation is the maximum of 272 attempts, not an upper bound. An attempt can take longer under heavier load than during measurement.
- Builds and tests take longer in larger projects. The validation project is small, and a typical attempt mostly measures compiler and test-client startup. The margin leaves room for much larger projects.
- A timeout that is too short distorts results: a compiler deadline gives `Inconclusive`, a simulator startup deadline gives `RuntimeError`, and a test deadline triggers a retry and control baseline, ending in `Inconclusive` if the retry passes. A timeout that is too long only delays detection of a genuinely hung process.

Simulator startup does not depend on the project, so its margin over the median is the largest. This is intentional: one startup under load took 6.2 s, and the previous B3 default (15 s) would leave only a 2.4× margin. The B3 build and test timeouts were both 90 s; the test timeout is now shorter (50 s), based on measurement rather than the study limit.

A project with a long build or test suite, or a heavily loaded machine, may need custom values in the `timeouts` section of `mutamonkey.config.json` or with `--timeout-build`, `--timeout-start`, and `--timeout-test`. Run `npm run measure:validation` for a new measurement, including for a custom project with `--project <directory>`. `test/timeouts.test.ts` pins the values in `run` behavior, help output, and this document.

## Limitations

- Measurements come from one computer (Apple M1 Pro, 10 cores, macOS 26.6.2), SDK 9.2.0, the `venu441mm` profile, and Node v24.14.1. Times may differ on other hardware or with another SDK.
- Machine load was not controlled. The main measurement ran at an average load of 6–13, four check runs at 10–25, and the fifth at 5–8; in every case, other user processes caused the load. The check runs cannot be reproduced with a command.
- The longest attempt observed across 272 attempts does not rule out longer individual attempts, especially under heavier load than during observation.
- Phase times use the CLI process clock and SDK process clocks on one machine, with millisecond precision. They measure elapsed time, not CPU usage.
