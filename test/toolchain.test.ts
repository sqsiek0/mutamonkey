import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, type TestContext } from "node:test";
import type { DriverOp, DriverRun } from "./helpers/toolchain-driver.ts";
import { projectDir, runCli } from "./helpers/cli.ts";
import { createStubSdk } from "./helpers/stub-sdk.ts";
import { waitFor } from "./helpers/wait.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RECORDINGS = join(REPO_ROOT, "test", "fixtures", "toolchain", "recordings");
const DRIVER = join(REPO_ROOT, "test", "helpers", "toolchain-driver.ts");
const FAKE_ENV = "MUTAMONKEY_FAKE_TOOLCHAIN";

type Workbench = { readonly dir: string; readonly sdk: string };

function workbench(t: TestContext): Workbench {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "mutamonkey-toolchain-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, sdk: createStubSdk(dir) };
}

function logs(dir: string, name: string): { stdout: string; stderr: string } {
  return { stdout: join(dir, "logs", `${name}.stdout.log`), stderr: join(dir, "logs", `${name}.stderr.log`) };
}

function compileOp(dir: string, name: string, extra: Record<string, unknown> = {}): DriverOp {
  return {
    op: "compile",
    request: {
      cwd: dir,
      jungle: "monkey.jungle",
      device: "venu441mm",
      outputPrg: join(dir, "bin", `${name}.prg`),
      signingKey: "key.der",
      typeCheckLevel: 3,
      optimization: null,
      timeoutMs: 10_000,
      logs: logs(dir, name),
      ...extra,
    },
  };
}

function listOp(dir: string, name: string): DriverOp {
  const compile = compileOp(dir, name);
  return { op: "listSources", request: { ...(compile as { request: Record<string, unknown> }).request, debugLog: join(dir, "logs", name) } };
}

// The client directory of a test run; the real toolchain fills it, so every run gets its own.
const clientDir = (dir: string, name: string): string => join(dir, "client", name);

function testsOp(dir: string, name: string, extra: Record<string, unknown> = {}): DriverOp {
  mkdirSync(clientDir(dir, name), { recursive: true });
  return {
    op: "runTests",
    request: {
      cwd: dir,
      port: 1234,
      clientDir: clientDir(dir, name),
      prg: join(dir, "bin", `${name}.prg`),
      device: "venu441mm",
      testName: null,
      timeoutMs: 10_000,
      logs: logs(dir, name),
      pushLog: join(dir, `${name}.push.log`),
      ...extra,
    },
  };
}

function simulatorOp(dir: string, port: number, extra: Record<string, unknown> = {}): DriverOp {
  return {
    op: "startSimulator",
    request: { port, startTimeoutMs: 5000, tmpDir: null, logs: logs(dir, "simulator"), ...extra },
  };
}

function runDriver(
  bench: Workbench,
  ops: readonly DriverOp[],
  env: Record<string, string> = {},
): Record<string, any>[] {
  const scriptPath = join(bench.dir, "driver-script.json");
  writeFileSync(scriptPath, JSON.stringify({ sdk: bench.sdk, ops }));
  const result = spawnSync(process.execPath, [DRIVER, scriptPath], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as Record<string, any>[];
}

function fakeProgram(bench: Workbench, program: Record<string, readonly string[]>): Record<string, string> {
  const path = join(bench.dir, "fake-program.json");
  writeFileSync(path, JSON.stringify({ recordings: RECORDINGS, ...program }));
  return { [FAKE_ENV]: path };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}

function isListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: "127.0.0.1" });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

function bytes(run: DriverRun, stream: "stdout" | "stderr"): Buffer {
  return Buffer.from(run[stream], "base64");
}

function recorded(scenario: string, file: "stdout.log" | "stderr.log"): Buffer {
  return readFileSync(join(RECORDINGS, scenario, file));
}

describe("toolchain substitution point", () => {
  it("is not documented in the CLI help", (t) => {
    const dir = projectDir(t);
    for (const args of [["--help"], ["plan", "--help"], ["run", "--help"], ["report", "--help"]]) {
      const help = runCli(args, { cwd: dir });
      assert.equal(help.code, 0, args.join(" "));
      assert.doesNotMatch(help.stdout, /MUTAMONKEY_|FAKE|toolchain/i, `${args.join(" ")} reveals the substitution`);
    }
  });

  it("without the environment variable picks the real toolchain, with it the fake one", (t) => {
    const bench = workbench(t);
    const ops = [compileOp(bench.dir, "build")];

    const [real] = runDriver(bench, ops, { STUB_STDOUT_B64: Buffer.from("stub\n").toString("base64") });
    assert.equal(real?.["argv"][0], join(bench.sdk, "bin", "monkeyc"));
    assert.equal(bytes(real as DriverRun, "stdout").toString(), "stub\n");
    assert.equal(real?.["pid"] > 0, true);

    const [fake] = runDriver(bench, ops, fakeProgram(bench, { compile: ["compile-pass"] }));
    assert.equal(fake?.["pid"], -1);
    assert.deepEqual(bytes(fake as DriverRun, "stdout"), recorded("compile-pass", "stdout.log"));
  });

  it("an invalid fake toolchain program ends with ToolchainError, not silence", (t) => {
    const bench = workbench(t);
    const [empty, mismatch] = runDriver(
      bench,
      [compileOp(bench.dir, "a"), testsOp(bench.dir, "b")],
      fakeProgram(bench, { runTests: ["compile-pass"] }),
    );
    assert.match(empty?.["error"], /no next recording for operation compile/);
    assert.match(mismatch?.["error"], /compile-pass.*records operation compile.*runTests/);
  });
});

describe("real toolchain on the stub SDK", () => {
  it("builds argv explicitly, in the order from the B2 and B4 recordings", (t) => {
    const bench = workbench(t);
    const argvOut = join(bench.dir, "argv.txt");
    const [build, build2, tests, tests2] = runDriver(
      bench,
      [
        compileOp(bench.dir, "build"),
        compileOp(bench.dir, "build2", { signingKey: null, typeCheckLevel: null, optimization: "z" }),
        testsOp(bench.dir, "tests"),
        testsOp(bench.dir, "tests2", { testName: "b2_first" }),
      ],
      { STUB_ARGV_OUT: argvOut },
    );
    const lines = readFileSync(argvOut, "utf8").trim().split("\n");
    const monkeyc = join(bench.sdk, "bin", "monkeyc");
    // The SDK monkeydo through its link in the client directory (testClientFiles).
    const monkeydo = join(clientDir(bench.dir, "tests"), "monkeydo");
    const monkeydo2 = join(clientDir(bench.dir, "tests2"), "monkeydo");
    assert.deepEqual(lines, [
      monkeyc, "-f", "monkey.jungle", "-d", "venu441mm", "-o", join(bench.dir, "bin", "build.prg"), "-y", "key.der", "-t", "-l", "3",
      monkeyc, "-f", "monkey.jungle", "-d", "venu441mm", "-o", join(bench.dir, "bin", "build2.prg"), "-t", "-O", "z",
      monkeydo, join(bench.dir, "bin", "tests.prg"), "venu441mm", "-t",
      monkeydo2, join(bench.dir, "bin", "tests2.prg"), "venu441mm", "-t", "b2_first",
    ]);
    assert.deepEqual(
      [build, build2, tests, tests2].map((run) => run?.["argv"][0]),
      [monkeyc, monkeyc, monkeydo, monkeydo2],
    );
    assert.equal(realpathSync(monkeydo), join(bench.sdk, "bin", "monkeydo"));
  });

  // MonkeyDoDeux asks `shell` for a simulator on ports 1234-1238 and pushes through the first that answers. The
  // launcher's `shell` sends every question to the session port, so the client never reaches another simulator.
  it("the test client launcher sends every shell call to the session port", (t) => {
    const bench = workbench(t);
    const port = 54321;
    runDriver(bench, [testsOp(bench.dir, "client", { port })]);
    const dir = clientDir(bench.dir, "client");
    assert.equal(realpathSync(join(dir, "monkeybrains.jar")), join(bench.sdk, "bin", "monkeybrains.jar"));
    const argvOut = join(bench.dir, "shell-argv.txt");
    for (const probe of [1234, 1238]) {
      const call = spawnSync(join(dir, "shell"), ["--transport=tcp", `--transport_args=127.0.0.1:${probe}`, "push", "a b.prg", "0:/GARMIN/APPS/a b.prg"], {
        env: { ...process.env, STUB_ARGV_OUT: argvOut },
      });
      assert.equal(call.status, 0, call.stderr.toString());
    }
    // Without the argument the SDK shell would fall back to 127.0.0.1:1234; the launcher refuses instead.
    const bare = spawnSync(join(dir, "shell"), ["--transport=tcp", "push", "a.prg", "0:/GARMIN/APPS/a.prg"], {
      env: { ...process.env, STUB_ARGV_OUT: argvOut },
    });
    assert.equal(bare.status, 2);
    assert.match(bare.stderr.toString(), /refusing the default port/);
    const call = ["--transport=tcp", `--transport_args=127.0.0.1:${port}`, "push", "a b.prg", "0:/GARMIN/APPS/a b.prg"];
    assert.deepEqual(readFileSync(argvOut, "utf8").trim().split("\n"), [join(bench.sdk, "bin", "shell"), ...call, join(bench.sdk, "bin", "shell"), ...call]);
  });

  // MonkeyDoDeux waits for each `shell ... push` to end and ignores its output, and SDK 9.2.0 `shell` reports a file it
  // could not open with exit code 0 (#81). The launcher passes the push through unchanged and keeps a copy for the attempt.
  it("the test client launcher passes a push through unchanged and copies its output to the push log", (t) => {
    const bench = workbench(t);
    runDriver(bench, [testsOp(bench.dir, "client")]);
    const shell = join(clientDir(bench.dir, "client"), "shell");
    const pushLog = join(bench.dir, "client.push.log");
    assert.equal(existsSync(pushLog), false);

    const probe = spawnSync(shell, ["--transport=tcp", "--transport_args=127.0.0.1:1234"], {
      env: { ...process.env, STUB_STDOUT_B64: Buffer.from("Shell Version 0.1.0\n").toString("base64") },
    });
    assert.equal(probe.stdout.toString(), "Shell Version 0.1.0\n");
    assert.equal(existsSync(pushLog), false, "only a push goes to the push log");

    const output = "Shell Version 0.1.0\nCould not open file: /tmp/a b.prg Error: 1\nConnection Finished\n";
    const args = ["--transport=tcp", "--transport_args=127.0.0.1:1234", "push", '"/tmp/a b.prg"', '"0:/GARMIN/APPS/a b.prg"'];
    const push = spawnSync(shell, args, { env: { ...process.env, STUB_STDOUT_B64: Buffer.from(output).toString("base64"), STUB_EXIT: "3" } });
    assert.equal(push.status, 3);
    assert.equal(push.stdout.toString(), output);
    assert.equal(push.stderr.toString(), "");
    const header = '--transport=tcp --transport_args=127.0.0.1:1234 push "/tmp/a b.prg" "0:/GARMIN/APPS/a b.prg"';
    assert.equal(readFileSync(pushLog, "utf8"), `$ push exit 3: ${header}\n${output}`);

    // Each stream stays on its own descriptor, and output without a final newline does not swallow the next header.
    const debug = spawnSync(shell, args, {
      env: {
        ...process.env,
        STUB_STDOUT_B64: Buffer.from("Could not open file: /tmp/a b.prg Error: 1").toString("base64"),
        STUB_STDERR_B64: Buffer.from("stderr line").toString("base64"),
      },
    });
    assert.equal(debug.status, 0);
    assert.equal(debug.stdout.toString(), "Could not open file: /tmp/a b.prg Error: 1");
    assert.equal(debug.stderr.toString(), "stderr line");
    assert.equal(
      readFileSync(pushLog, "utf8"),
      `$ push exit 3: ${header}\n${output}$ push exit 0: ${header}\nCould not open file: /tmp/a b.prg Error: 1\nstderr line\n`,
    );
  });

  // The attempt reads the push log while the launcher may be killed (phase limit, #84). A record goes to the log in one
  // write, so a launcher killed while it builds the record leaves no header without its output.
  it("the test client launcher killed while building a push record leaves nothing in the push log", async (t) => {
    const bench = workbench(t);
    runDriver(bench, [testsOp(bench.dir, "client")]);
    const shell = join(clientDir(bench.dir, "client"), "shell");
    const pushLog = join(bench.dir, "client.push.log");
    // A `tail` that blocks: the launcher calls it only while it builds the record, after the SDK shell ended.
    const bin = join(bench.dir, "slow-bin");
    const blocked = join(bench.dir, "tail-blocked");
    mkdirSync(bin);
    writeFileSync(join(bin, "tail"), `#!/bin/sh\ntouch '${blocked}'\nexec sleep 30\n`);
    chmodSync(join(bin, "tail"), 0o755);

    const args = ["--transport=tcp", "--transport_args=127.0.0.1:1234", "push", "/tmp/a.prg", "0:/GARMIN/APPS/a.prg"];
    const launcher = spawn(shell, args, {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, PATH: `${bin}:${process.env["PATH"] ?? ""}`, STUB_STDOUT_B64: Buffer.from("Shell Version 0.1.0\n").toString("base64") },
    });
    const ended = new Promise((resolve) => launcher.once("exit", resolve));
    t.after(() => {
      try {
        process.kill(-(launcher.pid as number), "SIGKILL");
      } catch {}
    });
    await waitFor("the launcher building the record", () => existsSync(blocked));
    process.kill(-(launcher.pid as number), "SIGKILL");
    await ended;

    assert.equal(existsSync(pushLog) ? readFileSync(pushLog, "utf8") : "", "");
  });

  // The compiler debug log is a ZIP archive (SDK 9.2.0 writes config.txt, debug.txt and error.txt). `zip` builds one
  // deflated and one stored, so both ways of storing an entry are read.
  it("the source listing compiles with the debug log flags last and reads config.txt from the archive", (t) => {
    const bench = workbench(t);
    const config = "Project Source Files: \n    /p/source/App.mc\n\n";
    writeFileSync(join(bench.dir, "config.txt"), config.repeat(20));
    writeFileSync(join(bench.dir, "debug.txt"), "Debug verbosity level = BASIC");
    const archive = (name: string, level: string): Buffer => {
      const zip = spawnSync("zip", ["-q", level, join(bench.dir, name), "debug.txt", "config.txt"], { cwd: bench.dir });
      assert.equal(zip.status, 0, zip.stderr.toString());
      return readFileSync(join(bench.dir, name));
    };
    const argvOut = join(bench.dir, "argv.txt");
    for (const [name, level] of [["deflated.zip", "-9"], ["stored.zip", "-0"]] as const) {
      const [listed] = runDriver(bench, [listOp(bench.dir, name)], { STUB_ARGV_OUT: argvOut, STUB_DEBUG_LOG_B64: archive(name, level).toString("base64") });
      assert.deepEqual(listed?.["log"], { kind: "config", text: config.repeat(20) }, name);
    }
    const lines = readFileSync(argvOut, "utf8").trim().split("\n");
    assert.deepEqual(lines.slice(0, 16), [
      join(bench.sdk, "bin", "monkeyc"), "-f", "monkey.jungle", "-d", "venu441mm", "-o", join(bench.dir, "bin", "deflated.zip.prg"), "-y", "key.der", "-t", "-l", "3",
      "--debug-log-level", "1", "--debug-log-output", join(bench.dir, "logs", "deflated.zip"),
    ]);
  });

  it("a source listing without an archive or with an unreadable one says so", (t) => {
    const bench = workbench(t);
    const [missing] = runDriver(bench, [listOp(bench.dir, "missing")], { STUB_EXIT: "101" });
    assert.deepEqual(missing?.["log"], { kind: "no-archive" });
    assert.equal(missing?.["run"].exitCode, 101);
    const [broken] = runDriver(bench, [listOp(bench.dir, "broken")], { STUB_DEBUG_LOG_B64: Buffer.from("not a zip").toString("base64") });
    assert.equal(broken?.["log"].kind, "no-config");
    assert.match(broken?.["log"].detail, /not a ZIP archive/);
    writeFileSync(join(bench.dir, "debug.txt"), "Debug verbosity level = BASIC");
    assert.equal(spawnSync("zip", ["-q", "other.zip", "debug.txt"], { cwd: bench.dir }).status, 0);
    const other = readFileSync(join(bench.dir, "other.zip")).toString("base64");
    const [withoutConfig] = runDriver(bench, [listOp(bench.dir, "other")], { STUB_DEBUG_LOG_B64: other });
    assert.match(withoutConfig?.["log"].detail, /has no config\.txt/);
  });

  // One byte changed in a stored config.txt: `unzip -t` reports a bad CRC, and so must the reader, or a corrupt log
  // would name files the compiler never listed.
  it("a source listing whose config.txt fails its CRC is unreadable, not a list", (t) => {
    const bench = workbench(t);
    const config = "Project Source Files: \n    /p/source/App.mc\n\n";
    writeFileSync(join(bench.dir, "config.txt"), config);
    assert.equal(spawnSync("zip", ["-q", "-0", "stored.zip", "config.txt"], { cwd: bench.dir }).status, 0);
    const archive = readFileSync(join(bench.dir, "stored.zip"));
    const at = archive.indexOf("App.mc");
    assert.ok(at > 0);
    archive[at] = "B".charCodeAt(0);
    const [corrupt] = runDriver(bench, [listOp(bench.dir, "corrupt")], { STUB_DEBUG_LOG_B64: archive.toString("base64") });
    assert.equal(corrupt?.["log"].kind, "no-config");
    assert.match(corrupt?.["log"].detail, /config\.txt: CRC-32/);
  });

  // A central directory that declares fewer bytes than the entry holds: the stored entry fails the size check, and the
  // deflated one stops inflating one byte past the declared size.
  it("a source listing whose config.txt is larger than the central directory says is unreadable", (t) => {
    const bench = workbench(t);
    writeFileSync(join(bench.dir, "config.txt"), "Project Source Files: \n    /p/source/App.mc\n\n");
    for (const [name, level, detail] of [
      ["stored", "-0", /config\.txt: \d+ bytes, the central directory gives 10/],
      ["deflated", "-9", /config\.txt: cannot inflate/],
    ] as const) {
      assert.equal(spawnSync("zip", ["-q", level, `${name}.zip`, "config.txt"], { cwd: bench.dir }).status, 0);
      const archive = readFileSync(join(bench.dir, `${name}.zip`));
      const central = archive.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
      assert.ok(central > 0);
      archive.writeUInt32LE(10, central + 24);
      const [listed] = runDriver(bench, [listOp(bench.dir, name)], { STUB_DEBUG_LOG_B64: archive.toString("base64") });
      assert.equal(listed?.["log"].kind, "no-config", name);
      assert.match(listed?.["log"].detail, detail, name);
    }
  });

  it("returns the real process exit code and writes the log byte for byte", (t) => {
    const bench = workbench(t);
    const raw = Buffer.from([0x41, 0xff, 0xfe, 0x00, 0xc3, 0x0d, 0x0a, 0x80]);
    const [run] = runDriver(bench, [testsOp(bench.dir, "raw")], {
      STUB_STDOUT_B64: raw.toString("base64"),
      STUB_EXIT: "1",
    }) as DriverRun[];
    assert.equal(run?.exitCode, 1);
    assert.deepEqual(bytes(run as DriverRun, "stdout"), raw);
    assert.deepEqual(readFileSync(join(bench.dir, "logs", "raw.stdout.log")), raw);
    assert.deepEqual(readFileSync(join(bench.dir, "logs", "raw.stderr.log")), Buffer.alloc(0));
  });

  for (const host of ["127.0.0.1", "::1"]) {
    it(`a busy port (listener on ${host}) is detected before starting the simulator`, async (t) => {
      const bench = workbench(t);
      const port = await freePort();
      const holder = createServer();
      await new Promise<void>((done) => holder.listen(port, host, () => done()));
      t.after(() => holder.close());
      const touched = join(bench.dir, "simulator-touched");

      const [check, start] = runDriver(
        bench,
        [{ op: "checkPort", port }, simulatorOp(bench.dir, port)],
        { STUB_TOUCH: touched, STUB_LISTEN_PORT: String(port) },
      );
      assert.equal(check?.["busy"], true);
      assert.equal(check?.["port"], port);
      assert.equal(start?.["kind"], "port-busy");
      assert.equal(existsSync(touched), false, "the simulator started despite a busy port");
    });
  }

  it("a free port is reported as free", async (t) => {
    const bench = workbench(t);
    const port = await freePort();
    const [check] = runDriver(bench, [{ op: "checkPort", port }]);
    assert.deepEqual(check, { port, busy: false });
  });

  it("starts the simulator from the ConnectIQ.app layout, waits for it to listen and ends the session with owner-stop", async (t) => {
    const bench = workbench(t);
    const port = await freePort();
    const touched = join(bench.dir, "simulator-touched");
    const tmpDir = join(bench.dir, "sim-tmp");
    mkdirSync(tmpDir);
    const shared = dirname(dirname(bench.sdk));
    mkdirSync(join(shared, "Devices"));
    // Capitalised on purpose: on the default macOS file system it is the same file as simulator.ini.
    writeFileSync(join(shared, "Simulator.ini"), "WindowX=1\n");
    const envOut = join(bench.dir, "simulator-env.json");
    const [start] = runDriver(
      bench,
      [simulatorOp(bench.dir, port, { tmpDir })],
      { STUB_TOUCH: touched, STUB_LISTEN_PORT: String(port), STUB_ENV_OUT: envOut },
    );
    assert.equal(start?.["kind"], "started");
    // The session has its own port and home: the single-instance lock, simulator.ini and the device file system stay in tmpDir.
    // During the session the Connect IQ directory holds links to the shared entries, without simulator.ini.
    assert.deepEqual(JSON.parse(readFileSync(envOut, "utf8")), {
      SHELL_SERVER_PORT: String(port),
      TMPDIR: tmpDir,
      HOME: tmpDir,
      CFFIXED_USER_HOME: tmpDir,
      entries: ["Devices", "Sdks"],
    });
    // After the session the links are gone, so the attempt directory holds no paths into the user's Connect IQ directory.
    const support = join(tmpDir, "Library", "Application Support", "Garmin", "ConnectIQ");
    assert.deepEqual(readdirSync(support), []);
    assert.ok(start?.["readyAfterMs"] >= 0);
    assert.equal(existsSync(touched), true);
    const stopped = start?.["stopped"] as DriverRun;
    assert.equal(stopped.argv[0], join(bench.sdk, "bin", "ConnectIQ.app", "Contents", "MacOS", "simulator"));
    assert.equal(stopped.termination, "owner-stop");
    assert.equal(stopped.signal, "SIGTERM");
    assert.equal(stopped.leftoverKilled, false);
  });

  // The port is free at the check, but the listener the probe reaches is not the simulator (someone took the port
  // in between). The session would talk to a foreign process, so the start is a busy port and the simulator is stopped.
  it("a listener on the session port that is not the simulator itself makes the start port-busy", async (t) => {
    const bench = workbench(t);
    const port = await freePort();
    const [start] = runDriver(bench, [simulatorOp(bench.dir, port)], { STUB_LISTEN_PORT: String(port), STUB_CHILD_LISTENS: "1" });
    assert.deepEqual(start, { kind: "port-busy", check: { port, busy: true } });
    assert.equal(await isListening(port), false, "the foreign listener in the simulator's group survived the stop");
  });

  // Reviewer reproduction from fix round 2 of #40: the simulator listens, exits on its own with code 42, and its
  // descendant holds the pipes, so `close` does not arrive before our `stop()`. Then the end belongs to the simulator,
  // not the owner; owner-stop would hide a tool failure and the classifier would count the client deadline as Timeout.
  it("a simulator that exits on its own before stop, with a descendant holding the pipes, yields process-exit with code 42", async (t) => {
    const bench = workbench(t);
    const port = await freePort();
    const holderPid = join(bench.dir, "holder-pid");
    const [start] = runDriver(
      bench,
      [{ op: "startSimulator", request: { port, startTimeoutMs: 5000, tmpDir: null, logs: logs(bench.dir, "simulator") }, holdMs: 2000 }],
      { STUB_LISTEN_PORT: String(port), STUB_SIM_DIE_MS: "500", STUB_HOLDER_PID: holderPid },
    );
    assert.equal(start?.["kind"], "started");
    const stopped = start?.["stopped"] as DriverRun;
    assert.equal(stopped.termination, "process-exit");
    assert.equal(stopped.exitCode, 42);
    assert.equal(stopped.signal, null);
    const holder = Number(readFileSync(holderPid, "utf8"));
    const alive = (): boolean => {
      try {
        process.kill(holder, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let attempt = 0; attempt < 40 && alive(); attempt += 1) await new Promise((done) => setTimeout(done, 50));
    assert.equal(alive(), false, `descendant ${holder} holding the pipes survived the group sweep`);
  });

  it("a simulator that exits before listening is start-failed with process-exit", async (t) => {
    const bench = workbench(t);
    const [start] = runDriver(bench, [simulatorOp(bench.dir, await freePort(), { startTimeoutMs: 8000 })], {
      STUB_SIM_EXIT: "9",
    });
    assert.equal(start?.["kind"], "start-failed");
    assert.equal(start?.["run"].termination, "process-exit");
    assert.equal(start?.["run"].exitCode, 9);
  });

  it("a simulator that does not listen before the limit is start-failed with external-deadline", async (t) => {
    const bench = workbench(t);
    const [start] = runDriver(bench, [simulatorOp(bench.dir, await freePort(), { startTimeoutMs: 400 })]);
    assert.equal(start?.["kind"], "start-failed");
    assert.equal(start?.["run"].termination, "external-deadline");
  });

  it("a missing file in the SDK is a ToolchainError", (t) => {
    const bench = workbench(t);
    rmSync(join(bench.sdk, "bin", "monkeyc"));
    const [build] = runDriver(bench, [compileOp(bench.dir, "build")]);
    assert.match(build?.["error"], /did not start/);
  });
});

describe("fake toolchain replays recordings", () => {
  const replayed: readonly {
    readonly op: "compile" | "runTests";
    readonly scenario: string;
    readonly exitCode: number | null;
    readonly signal: string | null;
    readonly termination: string;
  }[] = [
    { op: "compile", scenario: "compile-pass", exitCode: 0, signal: null, termination: "process-exit" },
    { op: "compile", scenario: "compile-no-prg", exitCode: 0, signal: null, termination: "process-exit" },
    { op: "compile", scenario: "compile-error-100", exitCode: 100, signal: null, termination: "process-exit" },
    { op: "compile", scenario: "compile-error-105", exitCode: 105, signal: null, termination: "process-exit" },
    { op: "runTests", scenario: "tests-pass", exitCode: 1, signal: null, termination: "process-exit" },
    { op: "runTests", scenario: "exit-1-pass", exitCode: 1, signal: null, termination: "process-exit" },
    { op: "runTests", scenario: "tests-fail", exitCode: 1, signal: null, termination: "process-exit" },
    { op: "runTests", scenario: "assertion-error", exitCode: 1, signal: null, termination: "process-exit" },
    { op: "runTests", scenario: "runtime-error", exitCode: 1, signal: null, termination: "process-exit" },
    { op: "runTests", scenario: "no-verdict", exitCode: 1, signal: null, termination: "process-exit" },
    { op: "runTests", scenario: "no-tests", exitCode: 1, signal: null, termination: "process-exit" },
    { op: "runTests", scenario: "contradictory-counters", exitCode: 1, signal: null, termination: "process-exit" },
    { op: "runTests", scenario: "select-missing", exitCode: 1, signal: null, termination: "process-exit" },
    { op: "runTests", scenario: "truncated-log", exitCode: null, signal: "SIGTERM", termination: "process-exit" },
    { op: "runTests", scenario: "tests-crash", exitCode: null, signal: "SIGKILL", termination: "process-exit" },
    { op: "runTests", scenario: "tests-hang", exitCode: null, signal: "SIGTERM", termination: "external-deadline" },
  ];

  it("every recording yields the recorded process facts and identical bytes in the result and logs", (t) => {
    const bench = workbench(t);
    const ops = replayed.map(({ op, scenario }) =>
      op === "compile" ? compileOp(bench.dir, scenario, { timeoutMs: 750 }) : testsOp(bench.dir, scenario, { timeoutMs: 750 }),
    );
    const results = runDriver(
      bench,
      ops,
      fakeProgram(bench, {
        compile: replayed.filter((entry) => entry.op === "compile").map((entry) => entry.scenario),
        runTests: replayed.filter((entry) => entry.op === "runTests").map((entry) => entry.scenario),
      }),
    ) as DriverRun[];

    for (const [index, expected] of replayed.entries()) {
      const run = results[index] as DriverRun;
      const label = expected.scenario;
      assert.equal(run.exitCode, expected.exitCode, `${label}: exitCode`);
      assert.equal(run.signal, expected.signal, `${label}: signal`);
      assert.equal(run.termination, expected.termination, `${label}: termination`);
      assert.equal(run.durationMs, expected.termination === "external-deadline" ? 750 : 0, `${label}: durationMs`);
      for (const [stream, file] of [["stdout", "stdout.log"], ["stderr", "stderr.log"]] as const) {
        const original = recorded(expected.scenario, file);
        assert.deepEqual(bytes(run, stream), original, `${label}: ${stream} in the result`);
        assert.deepEqual(readFileSync(join(bench.dir, "logs", `${label}.${stream}.log`)), original, `${label}: ${stream} in the file`);
      }
    }
  });

  it("the argv of a replayed run is what the real toolchain would run", (t) => {
    const bench = workbench(t);
    const program = fakeProgram(bench, { compile: ["compile-pass"], runTests: ["tests-pass"] });
    const ops = [compileOp(bench.dir, "build"), testsOp(bench.dir, "tests", { testName: "b2_first" })];
    const fakeRuns = runDriver(bench, ops, program) as DriverRun[];
    const realRuns = runDriver(bench, ops, {}) as DriverRun[];
    assert.deepEqual(fakeRuns.map((run) => run.argv), realRuns.map((run) => run.argv));
  });

  it("a successful compile leaves a PRG, while a missing PRG after a build and compile errors do not create it", (t) => {
    const bench = workbench(t);
    const scenarios = ["compile-pass", "compile-no-prg", "compile-error-100", "compile-error-105"];
    runDriver(
      bench,
      scenarios.map((scenario) => compileOp(bench.dir, scenario)),
      fakeProgram(bench, { compile: scenarios }),
    );
    const prg = (scenario: string): string => join(bench.dir, "bin", `${scenario}.prg`);
    assert.equal(existsSync(prg("compile-pass")), true);
    assert.equal(existsSync(prg("compile-no-prg")), false);
    assert.equal(existsSync(prg("compile-error-100")), false);
    assert.equal(existsSync(prg("compile-error-105")), false);
  });

  it("a failed compile leaves the old PRG untouched", (t) => {
    const bench = workbench(t);
    const stale = join(bench.dir, "bin", "stale.prg");
    mkdirSync(dirname(stale), { recursive: true });
    writeFileSync(stale, "old program");
    runDriver(bench, [compileOp(bench.dir, "stale")], fakeProgram(bench, { compile: ["compile-error-100"] }));
    assert.equal(readFileSync(stale, "utf8"), "old program");
  });

  it("a busy port from a recording blocks the simulator start, and a free one allows replaying it", (t) => {
    const bench = workbench(t);
    const [busyCheck, busyStart, freeStart] = runDriver(
      bench,
      [
        { op: "checkPort", port: 1234 },
        simulatorOp(bench.dir, 1234),
        simulatorOp(bench.dir, 1234),
      ],
      fakeProgram(bench, { checkPort: ["port-busy", "port-busy", "port-free"], startSimulator: ["simulator-start"] }),
    );
    assert.deepEqual(busyCheck, { port: 1234, busy: true });
    assert.equal(busyStart?.["kind"], "port-busy");
    assert.equal(freeStart?.["kind"], "started");
    assert.equal(freeStart?.["stopped"].termination, "owner-stop");
    assert.deepEqual(
      bytes(freeStart?.["stopped"], "stderr"),
      recorded("simulator-start", "stderr.log"),
    );
  });

  for (const [termination, exitCode, signal] of [
    ["external-deadline", null, "SIGTERM"],
    ["process-exit", 9, null],
    ["aborted", null, "SIGTERM"],
  ] as const) {
    it(`a simulator start recorded as ${termination} returns at once as start-failed, as in the real toolchain`, (t) => {
      const bench = workbench(t);
      const recordings = join(bench.dir, "recordings");
      mkdirSync(join(recordings, "sim-failed"), { recursive: true });
      writeFileSync(join(recordings, "sim-failed", "stderr.log"), "not listening\n");
      writeFileSync(
        join(recordings, "sim-failed", "recording.json"),
        JSON.stringify({
          scenario: "sim-failed",
          operation: "startSimulator",
          description: "The simulator did not start listening.",
          stdout: null,
          stderr: "stderr.log",
          exitCode,
          signal,
          termination,
          producesPrg: false,
          busy: null,
        }),
      );
      const programPath = join(bench.dir, "failed-program.json");
      writeFileSync(programPath, JSON.stringify({ recordings, startSimulator: ["sim-failed"] }));

      const [start] = runDriver(bench, [simulatorOp(bench.dir, 1234, { startTimeoutMs: 750 })], { [FAKE_ENV]: programPath });
      assert.equal(start?.["kind"], "start-failed");
      const run = start?.["run"] as DriverRun;
      assert.equal(run.termination, termination);
      assert.equal(run.exitCode, exitCode);
      assert.equal(run.signal, signal);
      assert.equal(run.durationMs, termination === "external-deadline" ? 750 : 0);
      assert.equal(bytes(run, "stderr").toString(), "not listening\n");
      assert.equal(readFileSync(join(bench.dir, "logs", "simulator.stderr.log"), "utf8"), "not listening\n");
    });
  }

  it("a simulator start in the fake toolchain does not touch the real port", async (t) => {
    const bench = workbench(t);
    const port = await freePort();
    const holder = createServer();
    await new Promise<void>((done) => holder.listen(port, "127.0.0.1", () => done()));
    t.after(() => holder.close());
    const [start] = runDriver(
      bench,
      [simulatorOp(bench.dir, port)],
      fakeProgram(bench, { startSimulator: ["simulator-start"] }),
    );
    assert.equal(start?.["kind"], "started");
  });
});
