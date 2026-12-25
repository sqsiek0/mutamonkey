// The process boundary tested with plain processes (`node -e`, `sh -c`), without the SDK.
// The exception to the rule "tests do not import src/" is named in AGENTS.md: killing the
// tree and raw bytes have no other seam than the process engine itself.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { ToolchainError } from "../src/errors.ts";
import { runProcess, startProcess, type ProcessSpec } from "../src/toolchain/process.ts";
import type { ProcessRun } from "../src/toolchain/types.ts";
import { SKIP_WITHOUT_PS } from "./helpers/process-table.ts";

function scratch(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "mutamonkey-process-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function spec(dir: string, argv: readonly [string, ...string[]], extra: Partial<ProcessSpec> = {}): ProcessSpec {
  return {
    argv,
    cwd: dir,
    env: undefined,
    logs: { stdout: join(dir, "logs", "out.log"), stderr: join(dir, "logs", "err.log") },
    timeoutMs: 20_000,
    signal: undefined,
    ...extra,
  };
}

function sh(script: string): [string, ...string[]] {
  return ["sh", "-c", script];
}

function node(script: string): [string, ...string[]] {
  return [process.execPath, "-e", script];
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// SIGKILL is asynchronous, and a killed process stays visible until init reaps it.
async function assertGone(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 40 && alive(pid); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(alive(pid), false, `process ${pid} survived the tree kill`);
}

// Waits for the subprocess to finish writing its readiness marker.
async function waitForLine(path: string, timeoutMs = 10_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    try {
      if (readFileSync(path, "utf8").includes("\n")) return;
    } catch {
      // The log does not exist yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`${path} got no line within ${timeoutMs} ms`);
}

// Live (non-zombie) processes in group `pgid`.
function groupMembers(pgid: number): number[] {
  return execFileSync("ps", ["-A", "-o", "pid=,pgid=,stat="], { encoding: "utf8" })
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(([pid, group, stat]) => pid !== "" && Number(group) === pgid && stat !== undefined && !stat.startsWith("Z"))
    .map(([pid]) => Number(pid));
}

// The scripts print the descendant pid as the last stdout line.
function lastPid(run: ProcessRun): number {
  return Number(run.stdout.toString("utf8").trim().split("\n").at(-1));
}

describe("raw bytes", () => {
  it("the log equals the output byte for byte, also >1 MiB of non-UTF-8 right before process.exit", async (t) => {
    const dir = scratch(t);
    const script = `
      const out = Buffer.alloc((1 << 20) + 4096);
      for (let i = 0; i < out.length; i += 1) out[i] = (i * 31 + 7) & 0xff;
      const err = Buffer.from([0xff, 0xfe, 0x00, 0x0d, 0x0a, 0xc3]);
      // Exit in a callback: process.exit right after write cuts the pipe at 64 KiB, which would be a script bug, not a boundary one.
      process.stderr.write(err);
      process.stdout.write(out, () => process.exit(3));
    `;
    const run = await runProcess(spec(dir, node(script)));

    const expected = Buffer.alloc((1 << 20) + 4096);
    for (let i = 0; i < expected.length; i += 1) expected[i] = (i * 31 + 7) & 0xff;
    assert.equal(run.exitCode, 3);
    assert.equal(run.signal, null);
    assert.equal(run.termination, "process-exit");
    assert.ok(run.stdout.equals(expected), "ProcessRun.stdout differs from the output");
    assert.ok(readFileSync(join(dir, "logs", "out.log")).equals(expected), "the stdout file differs from the output");
    assert.ok(readFileSync(join(dir, "logs", "err.log")).equals(Buffer.from([0xff, 0xfe, 0x00, 0x0d, 0x0a, 0xc3])));
    assert.ok(readFileSync(join(dir, "logs", "err.log")).equals(run.stderr));
  });

  it("keeps a missing trailing newline and separates stdout from stderr", async (t) => {
    const dir = scratch(t);
    const run = await runProcess(spec(dir, sh("printf 'a\\r\\nb'; printf 'x' >&2")));
    assert.equal(run.stdout.toString("latin1"), "a\r\nb");
    assert.equal(run.stderr.toString("latin1"), "x");
  });
});

describe("codes and signals", () => {
  it("returns the real exit code", async (t) => {
    const run = await runProcess(spec(scratch(t), sh("exit 7")));
    assert.equal(run.exitCode, 7);
    assert.equal(run.signal, null);
    assert.equal(run.termination, "process-exit");
    assert.equal(run.leftoverKilled, false);
  });

  it("a process crash by signal yields a signal, not a code", async (t) => {
    const run = await runProcess(spec(scratch(t), sh("kill -9 $$")));
    assert.equal(run.exitCode, null);
    assert.equal(run.signal, "SIGKILL");
    assert.equal(run.termination, "process-exit");
  });

  it("a process that does not exist is a ToolchainError", async (t) => {
    await assert.rejects(
      runProcess(spec(scratch(t), ["/does/not/exist/monkeyc"])),
      (error: unknown) => error instanceof ToolchainError && /did not start/.test(error.message),
    );
  });

  it("a log that cannot be opened is a ToolchainError", async (t) => {
    const dir = scratch(t);
    await assert.rejects(
      runProcess(spec(dir, sh("true"), { logs: { stdout: join(dir, "out.log"), stderr: dir } })),
      (error: unknown) => error instanceof ToolchainError && /process logs/.test(error.message),
    );
  });
});

describe("killing the process tree", () => {
  it("a time limit kills a hung process, and the partial log stays", async (t) => {
    const dir = scratch(t);
    const started = Date.now();
    const run = await runProcess(
      spec(dir, node("process.stdout.write('marker\\n'); setTimeout(() => {}, 120_000);"), { timeoutMs: 700 }),
    );
    assert.equal(run.termination, "external-deadline");
    assert.equal(run.exitCode, null);
    assert.equal(run.signal, "SIGTERM");
    assert.ok(run.durationMs >= 700, `durationMs ${run.durationMs} shorter than the limit`);
    assert.ok(Date.now() - started < 5000);
    assert.equal(run.stdout.toString(), "marker\n");
    assert.equal(readFileSync(join(dir, "logs", "out.log"), "utf8"), "marker\n");
  });

  it("a time limit kills a descendant that ignores SIGTERM and holds no pipes", async (t) => {
    const dir = scratch(t);
    // The leader dies from SIGTERM while the descendant (trap "" TERM survives exec) stays:
    // before, the boundary finished cleanup together with the leader.
    const run = await runProcess(
      spec(dir, sh(`(trap "" TERM; exec sleep 300) >/dev/null 2>&1 & echo $!; wait`), { timeoutMs: 700 }),
    );
    const orphan = lastPid(run);
    assert.equal(run.termination, "external-deadline");
    assert.ok(orphan > 1);
    assert.equal(run.leftoverKilled, true);
    await assertGone(orphan);
  });

  it("a time limit escalates to SIGKILL when the leader ignores SIGTERM", async (t) => {
    const run = await runProcess(
      spec(scratch(t), sh(`trap "" TERM; sleep 300 & echo $!; wait`), { timeoutMs: 500 }),
    );
    assert.equal(run.termination, "external-deadline");
    assert.equal(run.signal, "SIGKILL");
    await assertGone(lastPid(run));
  });

  it("a time limit sends a group member one SIGTERM, so its cleanup finishes", async (t) => {
    // Many processes in the group lengthen signal delivery, so a second SIGTERM did not
    // merge with the first and interrupted handling the first one.
    const leader = `
      const { writeSync } = require("node:fs");
      let requests = 0;
      process.on("SIGTERM", () => {
        writeSync(1, "TERM " + (++requests) + "\\n");
        if (requests === 2) process.exit(42);
        setTimeout(() => { writeSync(1, "cleanup complete\\n"); process.exit(0); }, 130);
      });
      writeSync(1, "ready\\n");
      setTimeout(() => {}, 120_000);`;
    const script = `trap "" TERM; i=0; while [ "$i" -lt 64 ]; do sleep 15 & i=$((i+1)); done; exec "${process.execPath}" -e '${leader}'`;
    const run = await runProcess(spec(scratch(t), sh(script), { timeoutMs: 500 }));
    assert.equal(run.termination, "external-deadline");
    assert.equal(run.stdout.toString(), "ready\nTERM 1\ncleanup complete\n");
    assert.equal(run.exitCode, 0);
  });

  it("after a normal end the boundary kills orphaned group processes", async (t) => {
    const run = await runProcess(spec(scratch(t), sh("sleep 300 >/dev/null 2>&1 & echo $!; exit 0")));
    assert.equal(run.exitCode, 0);
    assert.equal(run.termination, "process-exit");
    assert.equal(run.leftoverKilled, true);
    await assertGone(lastPid(run));
  });

  // The middle process (node) detaches a grandchild with setsid (`detached`), so it leaves the
  // leader's group, ignores SIGTERM and moves under PID 1 after its parent dies.
  const ESCAPEE_PARENT = `
    const { spawn } = require("node:child_process");
    const grandchild = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 120_000);'], {
      detached: true,
      stdio: "ignore",
    });
    grandchild.unref();
    require("node:fs").writeFileSync(process.argv[1], String(grandchild.pid));
    console.log(grandchild.pid);
    setTimeout(() => {}, 120_000);
  `;
  const escapeeArgv = (pidFile: string): [string, ...string[]] => [
    "sh",
    "-c",
    '"$0" -e "$1" "$2"; echo done',
    process.execPath,
    ESCAPEE_PARENT,
    pidFile,
  ];
  // The leader ends once the middle process has detached the grandchild, while the middle stays in the group
  // with PPID 1: the tree from the leader PID alone no longer sees it.
  const leaderGoneArgv = (pidFile: string, redirect: string): [string, ...string[]] => [
    "sh",
    "-c",
    `"$0" -e "$1" "$2" ${redirect} & while [ ! -s "$2" ]; do sleep 0.05; done; exit 0`,
    process.execPath,
    ESCAPEE_PARENT,
    pidFile,
  ];

  // The cleanup hook is registered before scratch(), so it still finds the PID file.
  const escapeeScratch = (t: TestContext): { dir: string; pidFile: string } => {
    let pidFile: string | null = null;
    t.after(() => {
      if (pidFile === null || !existsSync(pidFile)) return;
      const escapee = Number(readFileSync(pidFile, "utf8"));
      if (escapee > 1 && alive(escapee)) process.kill(escapee, "SIGKILL");
    });
    const dir = scratch(t);
    pidFile = join(dir, "pid");
    return { dir, pidFile };
  };

  it("a time limit kills a descendant that left the group with setsid and ignores SIGTERM", { skip: SKIP_WITHOUT_PS }, async (t) => {
    const { dir, pidFile } = escapeeScratch(t);
    const run = await runProcess(spec(dir, escapeeArgv(pidFile), { timeoutMs: 3000 }));
    const escapee = lastPid(run);
    assert.equal(run.termination, "external-deadline");
    assert.ok(escapee > 1);
    assert.equal(run.leftoverKilled, true);
    await assertGone(escapee);
  });

  it("stop kills a descendant that left the group with setsid", { skip: SKIP_WITHOUT_PS }, async (t) => {
    const { dir, pidFile } = escapeeScratch(t);
    const started = startProcess(spec(dir, escapeeArgv(pidFile), { timeoutMs: null }));
    await waitForLine(join(dir, "logs", "out.log"));
    started.stop("owner-stop");
    const run = await started.done;
    assert.equal(run.termination, "owner-stop");
    await assertGone(lastPid(run));
  });

  // The leader exited on its own with code 0, so that is its end (process-exit), although `close` came only after the
  // time limit that swept the child holding the pipes (fix round 2 of #40; before it was external-deadline).
  it("a time limit kills an escapee when the leader is already dead and its child in the group holds the pipes", { skip: SKIP_WITHOUT_PS }, async (t) => {
    const { dir, pidFile } = escapeeScratch(t);
    const run = await runProcess(spec(dir, leaderGoneArgv(pidFile, ""), { timeoutMs: 3000 }));
    assert.equal(run.termination, "process-exit");
    assert.equal(run.exitCode, 0);
    assert.ok(run.durationMs >= 3000, `durationMs ${run.durationMs}: sweep before the time limit`);
    assert.equal(run.leftoverKilled, true);
    await assertGone(Number(readFileSync(pidFile, "utf8")));
  });

  it("after a normal leader end the boundary kills an escapee of an orphaned group process", { skip: SKIP_WITHOUT_PS }, async (t) => {
    const { dir, pidFile } = escapeeScratch(t);
    const run = await runProcess(spec(dir, leaderGoneArgv(pidFile, ">/dev/null 2>&1"), { timeoutMs: 20_000 }));
    assert.equal(run.termination, "process-exit");
    assert.equal(run.exitCode, 0);
    assert.equal(run.leftoverKilled, true);
    await assertGone(Number(readFileSync(pidFile, "utf8")));
  });

  // A group member leaves the group through setsid only after SIGTERM: at snapshot time
  // it is still in the group, and SIGKILL on -pgid no longer reaches it.
  const LATE_ESCAPEE = `
    use POSIX ();
    alarm 120;
    open(my $f, ">", $ARGV[0]) or die; print $f $$; close($f);
    $SIG{TERM} = sub { POSIX::setsid() or die "setsid: $!"; $SIG{TERM} = "IGNORE"; };
    sleep 1 while 1;`;
  const lateEscapeeArgv = (pidFile: string, onTerm: string): [string, ...string[]] => [
    "sh",
    "-c",
    `perl -e "$0" "$1" >/dev/null 2>&1 & while [ ! -s "$1" ]; do sleep 0.05; done; trap '${onTerm}' TERM; echo ready; wait`,
    LATE_ESCAPEE,
    pidFile,
  ];
  const stopLateEscapee = async (t: TestContext, onTerm: string): Promise<{ run: ProcessRun; escapee: number }> => {
    const dir = scratch(t);
    const pidFile = join(dir, "pid");
    const started = startProcess(spec(dir, lateEscapeeArgv(pidFile, onTerm)));
    await waitForLine(join(dir, "logs", "out.log"));
    const escapee = Number(readFileSync(pidFile, "utf8"));
    t.after(() => {
      if (alive(escapee)) process.kill(escapee, "SIGKILL");
    });
    started.stop("owner-stop");
    return { run: await started.done, escapee };
  };

  it("SIGKILL escalation kills a group member that detached through setsid after SIGTERM", { skip: SKIP_WITHOUT_PS }, async (t) => {
    // The leader ignores SIGTERM, so it dies only from escalation, together with the escapee.
    const { run, escapee } = await stopLateEscapee(t, "");
    assert.equal(run.termination, "owner-stop");
    assert.equal(run.signal, "SIGKILL");
    await assertGone(escapee);
  });

  const childBornOnTerm = `
    const { spawn } = require("node:child_process");
    const { writeSync } = require("node:fs");
    process.once("SIGTERM", () => {
      writeSync(1, "TERM\\n");
      const child = spawn(process.execPath, ["-e", process.argv[1]], { detached: true, stdio: "ignore" });
      child.once("spawn", () => {
        writeSync(1, child.pid + "\\n");
        if (process.argv[2] === "exit") process.exit(0);
      });
      child.unref();
    });
    writeSync(1, "ready\\n");
    setTimeout(() => process.exit(1), 5000);`;
  const releaseOnRequest = `
    const { existsSync, writeFileSync } = require("node:fs");
    setInterval(() => {
      if (!existsSync("release")) return;
      writeFileSync("released", "released\\n");
      process.exit(0);
    }, 20);
    setTimeout(() => process.exit(1), 8000);`;

  for (const parent of ["stay", "exit"] as const) {
    const title = parent === "stay"
      ? "escalation finds a detached child born during SIGTERM handling"
      : "a detached child born during SIGTERM can outlive close after reparenting";
    it(title, { skip: SKIP_WITHOUT_PS, timeout: 7000 }, async (t) => {
      const dir = scratch(t);
      const release = join(dir, "release");
      const started = startProcess(spec(dir, [...node(childBornOnTerm), releaseOnRequest, parent], { timeoutMs: 3000 }));
      try {
        await waitForLine(join(dir, "logs", "out.log"), 2000);
        started.stop("owner-stop");
        const run = await started.done;
        assert.equal(run.termination, "owner-stop");
        assert.match(run.stdout.toString(), /^ready\nTERM\n\d+\n$/);
        if (parent === "stay") {
          assert.equal(run.signal, "SIGKILL");
        } else {
          assert.equal(run.exitCode, 0);
          assert.equal(run.leftoverKilled, false);
          writeFileSync(release, "");
          await waitForLine(join(dir, "released"), 2000);
        }
        await assertGone(lastPid(run));
      } finally {
        writeFileSync(release, "");
        started.stop("owner-stop");
        const run = await started.done;
        const pid = lastPid(run);
        if (pid > 1) await assertGone(pid);
      }
    });
  }

  it("the boundary kills a group member that detached through setsid after SIGTERM when the leader exited on its own", { skip: SKIP_WITHOUT_PS }, async (t) => {
    // The leader waits until the escapee leaves the group and exits before escalation.
    const { run, escapee } = await stopLateEscapee(t, `while [ "$(ps -o pgid= -p $!)" -eq $$ ]; do sleep 0.05; done; exit 0`);
    assert.equal(run.termination, "owner-stop");
    assert.equal(run.exitCode, 0);
    await assertGone(escapee);
  });

  it("the time limit ends the run when a daemon outside the snapshot holds the pipes", async (t) => {
    const dir = scratch(t);
    const pidFile = join(dir, "daemon.pid");
    // Double fork: the intermediate perl exits at once, so at snapshot time the daemon has
    // PPID 1 and its own session. It inherits stdout and would hold it longer than the whole test.
    const daemonScript = `use POSIX (); exit 0 if fork; POSIX::setsid() or die; open(my $f, ">", $ARGV[0]) or die; print $f $$; close($f); exec "sleep", 300;`;
    const argv: [string, ...string[]] = [
      "sh",
      "-c",
      `perl -e "$0" "$1"; while [ ! -s "$1" ]; do sleep 0.05; done; echo ready; sleep 120`,
      daemonScript,
      pidFile,
    ];
    const timeoutMs = 800;
    const started = startProcess(spec(dir, argv, { timeoutMs }));
    await waitForLine(join(dir, "logs", "out.log"));
    const daemon = Number(readFileSync(pidFile, "utf8"));
    t.after(() => {
      if (alive(daemon)) process.kill(daemon, "SIGKILL");
    });
    let timer: NodeJS.Timeout | undefined;
    const hung = new Promise<"hung">((resolve) => {
      timer = setTimeout(() => resolve("hung"), 10_000);
    });
    const run = await Promise.race([started.done, hung]);
    clearTimeout(timer);
    if (run === "hung") assert.fail("done did not finish within 10 s despite the time limit");
    assert.equal(run.termination, "external-deadline");
    assert.equal(run.signal, "SIGTERM");
    assert.equal(run.pipesSevered, true);
    assert.equal(run.stdout.toString(), "ready\n");
    // limit + grace before SIGKILL (750 ms) + waiting for the pipes (1000 ms) + margin for `ps`.
    assert.ok(run.durationMs < timeoutMs + 750 + 1000 + 1500, `durationMs ${run.durationMs}`);
    assert.equal(alive(daemon), true, "a daemon outside the snapshot should not be visible to the boundary");
  });

  it("the sweep finishes off children of forks that were in progress at the moment of SIGKILL", { skip: SKIP_WITHOUT_PS }, async (t) => {
    // Group members ignore SIGTERM and fork in a tight loop; the leader dies from SIGTERM.
    // The child of a fork in progress does not get the group SIGKILL and stays in it with PPID 1.
    // A single pass catches it about 14 times in 15, so the scenario runs twice.
    const forker = `alarm 120; $SIG{TERM} = "IGNORE"; $SIG{CHLD} = "IGNORE"; open(my $f, ">>", $ARGV[0]) or die; print $f "$$\\n"; close($f); my $prev = 0; while (1) { my $pid = fork(); if ($pid == 0) { exec "sleep", 300; } kill "KILL", $prev if $prev; $prev = $pid; }`;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const dir = scratch(t);
      const pidFile = join(dir, "forkers");
      const argv: [string, ...string[]] = [
        "sh",
        "-c",
        `for n in 1 2 3 4; do perl -e "$0" "$1" >/dev/null 2>&1 & done; wait`,
        forker,
        pidFile,
      ];
      const started = startProcess(spec(dir, argv, { timeoutMs: null }));
      for (let wait = 0; wait < 200; wait += 1) {
        try {
          if (readFileSync(pidFile, "utf8").split("\n").length > 4) break;
        } catch {
          // The file does not exist yet.
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      started.stop("owner-stop");
      const run = await started.done;
      t.after(() => {
        try {
          process.kill(-run.pid, "SIGKILL");
        } catch {
          // The group is empty.
        }
      });
      assert.equal(run.termination, "owner-stop");
      assert.equal(run.leftoverKilled, true);
      let left = groupMembers(run.pid);
      for (let poll = 0; poll < 40 && left.length > 0; poll += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        left = groupMembers(run.pid);
      }
      assert.deepEqual(left, [], `run ${attempt}: processes left in the leader's group: ${left.join(", ")}`);
      assert.equal(run.pipesSevered, false);
    }
  });

  it("AbortSignal kills the tree with reason aborted", async (t) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const run = await runProcess(
      spec(scratch(t), sh("sleep 300 & echo $!; wait"), { signal: controller.signal }),
    );
    assert.equal(run.termination, "aborted");
    await assertGone(lastPid(run));
  });

  it("an AbortSignal aborted before start also ends the process", async (t) => {
    const run = await runProcess(spec(scratch(t), sh("sleep 300"), { signal: AbortSignal.abort() }));
    assert.equal(run.termination, "aborted");
    assert.ok(run.durationMs < 5000);
  });

  it("does not report severed pipes when the timer fires after EOF but before close", async (t) => {
    const launches = channel("child_process");
    let child!: ChildProcess;
    const capture = (event: unknown) => {
      child = (event as { process: ChildProcess }).process;
    };
    launches.subscribe(capture);
    const started = startProcess(spec(scratch(t), sh("sleep 10 & exit 42"), { timeoutMs: null }));
    launches.unsubscribe(capture);
    assert.ok(child.stdout && child.stderr);
    await once(child, "exit");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    started.stop("owner-stop");
    t.mock.timers.tick(750);
    await Promise.all([once(child.stdout, "end"), once(child.stderr, "end")]);
    t.mock.timers.tick(1000);
    const run = await started.done;
    assert.equal(run.exitCode, 42);
    assert.equal(run.pipesSevered, false);
  });

  it("stop after natural completion leaves the old process group alone", async (t) => {
    const started = startProcess(spec(scratch(t), sh("exit 0")));
    await started.done;
    const kill = t.mock.method(process, "kill", () => true);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    started.stop("owner-stop");
    started.stop("aborted");
    t.mock.timers.tick(2000);
    assert.deepEqual(kill.mock.calls.map((call) => call.arguments), []);
  });

  it("stop ends a process without a limit with the given reason", async (t) => {
    const started = startProcess(spec(scratch(t), sh("sleep 300"), { timeoutMs: null }));
    started.stop("owner-stop");
    const run = await started.done;
    assert.equal(run.termination, "owner-stop");
    assert.equal(run.signal, "SIGTERM");
  });

  // Fix round 2 of #40: the leader exited on its own, but its child in the group holds the pipes, so `close` has not
  // arrived yet. `stop` in this window sweeps the group but must not attribute the end to the owner.
  it("stop after the leader's own exit does not yield owner-stop, even with a child holding the pipes", async (t) => {
    const started = startProcess(spec(scratch(t), sh("sleep 30 & echo $!; exit 42"), { timeoutMs: null }));
    await new Promise((resolve) => setTimeout(resolve, 500));
    started.stop("owner-stop");
    const run = await started.done;
    assert.equal(run.termination, "process-exit");
    assert.equal(run.exitCode, 42);
    assert.equal(run.signal, null);
    await assertGone(lastPid(run));
  });

  it("a second end reason after the leader's own exit does not override process-exit either", async (t) => {
    const controller = new AbortController();
    const started = startProcess(
      spec(scratch(t), sh("sleep 30 & echo $!; exit 42"), { timeoutMs: null, signal: controller.signal }),
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    started.stop("owner-stop");
    controller.abort();
    const run = await started.done;
    assert.equal(run.termination, "process-exit");
    assert.equal(run.exitCode, 42);
    await assertGone(lastPid(run));
  });

  it("a second reason after the leader's own exit does not send a group member a second SIGTERM", async (t) => {
    // A group member holds the pipes and cleans up for 300 ms after SIGTERM; a second SIGTERM then would be a second sweep.
    const member = `
      const { writeSync } = require("node:fs");
      let requests = 0;
      process.on("SIGTERM", () => {
        writeSync(1, "TERM " + (++requests) + "\\n");
        if (requests === 1) setTimeout(() => { writeSync(1, "cleanup complete\\n"); process.exit(0); }, 300);
      });
      writeSync(1, "ready\\n");
      setTimeout(() => {}, 120_000);`;
    const controller = new AbortController();
    const script = `"${process.execPath}" -e '${member}' & sleep 0.3; exit 42`;
    const started = startProcess(spec(scratch(t), sh(script), { timeoutMs: null, signal: controller.signal }));
    await new Promise((resolve) => setTimeout(resolve, 600));
    started.stop("owner-stop");
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    const run = await started.done;
    assert.equal(run.termination, "process-exit");
    assert.equal(run.exitCode, 42);
    assert.equal(run.stdout.toString(), "ready\nTERM 1\ncleanup complete\n");
    assert.equal(run.pipesSevered, false);
  });
});
