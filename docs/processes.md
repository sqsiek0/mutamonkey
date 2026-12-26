# Stopping SDK processes

This document covers processes started by [startProcess](../src/toolchain/process.ts).
On macOS, the simulator started through Launch Services is managed separately by
[hidden-simulator.ts](../src/toolchain/hidden-simulator.ts).

## Event sequence

1. The first `stop()` takes a `ps` snapshot before sending signals. It records
   group members and their descendants. It sends one SIGTERM to the group. A
   separate SIGTERM by PID is sent only to descendants outside the group.
2. If `close` has not occurred 750 ms after SIGTERM was sent, the process
   boundary reads `ps` again. It sends SIGKILL to the group and to processes
   selected by `killTargets`. The function considers the current tree, live
   PIDs from the earlier snapshot, and their descendants. If `ps` fails,
   escalation uses the group number and previously recorded PIDs.
   [SIGKILL target selection](../src/toolchain/tree.ts)
3. If the leader has already exited and escalation has occurred, the boundary
   waits up to 1000 ms for the pipes to close. It sets `pipesSevered` only after
   an open pipe has been severed.
4. On `close`, the boundary cleans up remaining processes even after the leader
   exits naturally. If `close` happens earlier, cleanup may send SIGKILL before
   750 ms have elapsed. Final cleanup performs up to ten rounds. Each round can
   scan `ps`, retry SIGKILL, and stop the loop once the detected processes have
   disappeared. If the check finds no group and the earlier snapshot is empty,
   cleanup skips `ps`. After `done`, later calls to `stop()` skip scans and
   signals.

The leader can exit before the pipes close. If `stop()` arrives after the
`exit` event, the boundary cleans up processes and preserves
`termination: "process-exit"`.

Tests cover natural EOF
and calling `stop()` again after `done`. Process-boundary tests also check that
exactly one SIGTERM is sent, escalation to SIGKILL occurs, and a pipe held open
by an otherwise invisible descendant is severed.

## Cost of final cleanup

Run `node scripts/measure-process-sweep.ts` with Node.js 24. The script measures
a real synchronous `ps` scan and target selection using a snapshot with one
synthetic process present in all ten rounds. The 50 ms variant uses the same
timings and checks the threshold before starting another round. The scan and
target selection are measured; the model omits signal costs. Four shells each
run short `sleep` processes, up to 200 per shell. The script stops rotation when
the measurement ends and waits for all shells. A separate measurement covers a
real exit through `runProcess`. In that run, the leader exits immediately, and
the descendant that needs cleanup has its own 1 s limit.

Sampled on Linux 6.8 and Node.js 24.14.1 on a VPS with six CPUs and load 8.12
in the last minute before the run. Seven runs per variant, with alternating
order. Times in ms are median and range. In rotating runs, scans saw 17 to 25
different load PIDs per run and 188 to 199 live processes in the table. All
scans and exit attempts passed the script's checks.

| Measurement | Without rotation | With rotation |
| --- | ---: | ---: |
| One `ps` scan with parsing | 46.72 (22.65–528.93) | 54.70 (21.70–415.06) |
| Ten scans with target selection | 531.79 (318.16–1758.11) | 752.01 (573.41–1078.10) |
| Same scans at a 50 ms threshold | 97.10 (52.18–343.90) | 102.68 (73.79–275.54) |

With real `runProcess`, time from start to result was 64.89 ms
(16.35–147.67) for an empty group and 206.88 ms (98.56–835.33) with a
descendant to remove. A second series of seven rotating runs took 713.52 ms
(467.23–1083.97) for ten rounds. The 50 ms threshold took 96.26 ms
(67.81–450.90) and again allowed one or two rounds.
Scans accounted for most of the time in the ten-round model. The ranges of both
variants overlap, so the measurement does not isolate rotation from VPS load.
These results apply to simple processes on Linux. Cost in SDK runs and on macOS
has not been measured.

We keep ten rounds. The 50 ms threshold cut eight or nine rounds, even without
rotation. Under load, the chosen threshold was close to the median time of one
scan. The threshold limits retries, and synchronous `ps` can itself exceed the
specified time. Removed rounds reduce the chance of finding a descendant
created during SIGKILL. We will revisit the time limit if the cost appears in
SDK runs. That measurement should also include the cost of one scan and cleanup
effectiveness when a scan is interrupted.

## Process identification limits

In two controlled runs, the leader created a new descendant in a separate
session only while handling SIGTERM. When the leader remained alive through
escalation, the second scan found the descendant by PPID and SIGKILL ended it.
When the leader exited before escalation, the descendant lost its relationship
before the final scan. After `done`, it still responded to a test file and
exited on its own. In that run, `leftoverKilled` was `false`. This reproduces
the limitation from assumption 13.
[Process-boundary tests](../test/toolchain-process.test.ts)

For assumption 17, the script supplies a synthetic process table. After the
original processes disappear, a foreign process with the same PGID appears in
the group tree. When the group is empty, a foreign process with a PID from an
earlier snapshot appears among the SIGKILL targets. The run sends no signals
for this data. A number identifies a process or group at the time of a scan or
signal 0. The system can reassign that number before the next signal. The risk
covers `stop()` between `exit` and `close`, and cleanup at `close`.
[Measurement script](../scripts/measure-process-sweep.ts)

Both limitations remain open. An additional scan would narrow the window for a
process to escape, while checking with signal 0 would still leave a window for
the number to be reused. Closing these cases requires a mechanism that
maintains process identity or group membership between scans. We will revisit
the topic if SDK processes remain behind, SDK shutdown behavior changes, or a
signal arrives outside the run.
