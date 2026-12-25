import { join } from "node:path";
import { shellQuote } from "../shell-quote.ts";
import type { CompileRequest, LogPaths, SourceListRequest, TestRequest } from "./types.ts";

// Arguments of SDK calls. The real and fake toolchains build them with the same code,
// so the fake's ProcessRun.argv is what the real one would run.

export function monkeycPath(sdkDir: string): string {
  return join(sdkDir, "bin", "monkeyc");
}

export function monkeydoPath(sdkDir: string): string {
  return join(sdkDir, "bin", "monkeydo");
}

export function simulatorAppPath(sdkDir: string): string {
  return join(sdkDir, "bin", "ConnectIQ.app");
}

export function simulatorPath(sdkDir: string): string {
  return join(simulatorAppPath(sdkDir), "Contents", "MacOS", "simulator");
}

// How the simulator is started. `direct` runs its executable as a child process. `hidden` asks Launch Services
// (`open`) to start the application hidden (-j) and in the background (-g), so no window appears and focus stays
// where it was: a process started directly is a regular application to macOS and shows its window. `open -n` starts
// a new instance next to any other simulator, `-W` waits until it ends, and `--env`, `--stdout` and `--stderr` give
// the instance its session variables and log files.
export type SimulatorLaunch = "direct" | "hidden";

export function hiddenSimulatorArgv(
  sdkDir: string,
  env: Readonly<Record<string, string>>,
  logs: LogPaths,
): [string, ...string[]] {
  return [
    "open",
    "-W",
    "-j",
    "-g",
    "-n",
    "-a",
    simulatorAppPath(sdkDir),
    ...Object.entries(env).flatMap(([name, value]) => ["--env", `${name}=${value}`]),
    "--stdout",
    logs.stdout,
    "--stderr",
    logs.stderr,
  ];
}

// Order as in the B2 and B4 recordings: -f -d -o [-y] -t [-l] [-O].
export function compileArgv(sdkDir: string, request: CompileRequest): [string, ...string[]] {
  const argv: [string, ...string[]] = [
    monkeycPath(sdkDir),
    "-f",
    request.jungle,
    "-d",
    request.device,
    "-o",
    request.outputPrg,
  ];
  if (request.signingKey !== null) argv.push("-y", request.signingKey);
  argv.push("-t");
  if (request.typeCheckLevel !== null) argv.push("-l", String(request.typeCheckLevel));
  if (request.optimization !== null) argv.push("-O", String(request.optimization));
  return argv;
}

// The compile argv with the debug log flags last. Verified on SDK 9.2.0; level 1 (basic) is enough for config.txt.
export function listSourcesArgv(sdkDir: string, request: SourceListRequest): [string, ...string[]] {
  return [...compileArgv(sdkDir, request), "--debug-log-level", "1", "--debug-log-output", request.debugLog];
}

// The SDK monkeydo runs from the client directory: the script takes monkeybrains.jar and `shell` from its own directory,
// so a `shell` placed next to it is the one it uses (testClientFiles).
export function testArgv(request: TestRequest): [string, ...string[]] {
  const argv: [string, ...string[]] = [join(request.clientDir, "monkeydo"), request.prg, request.device, "-t"];
  if (request.testName !== null) argv.push(request.testName);
  return argv;
}

// Files of the client directory. `link` entries are symbolic links to the SDK; `shell` is a script that runs the SDK
// shell against the session port. The client (MonkeyDoDeux) finds a simulator by asking `shell` on ports 1234-1238
// in turn and pushes the program through the first that answers, passing `--transport_args=127.0.0.1:<port>`. The
// script replaces that argument, so every question reaches the session and never another simulator on the machine.
export type TestClientFiles = {
  readonly links: readonly { readonly name: string; readonly target: string }[];
  readonly shell: string;
};

//
// The client pushes the program with `shell ... push <file> <destination>`, waits for it to end and reads neither its
// output nor its exit code. SDK 9.2.0 `shell` reports a file it could not open with exit code 0, and the client then
// waits for an app that never starts (#81). So a push runs as a child of the script, with its output and exit code
// passed on unchanged (stdout and stderr each to its own stream) and copied to `pushLog`. Every other call keeps `exec`: the client stops the port probe by
// destroying the process it started, which must be the SDK shell itself.
export function testClientFiles(sdkDir: string, port: number, pushLog: string): TestClientFiles {
  const shell = shellQuote(join(sdkDir, "bin", "shell"));
  return {
    links: [
      { name: "monkeydo", target: monkeydoPath(sdkDir) },
      { name: "monkeybrains.jar", target: join(sdkDir, "bin", "monkeybrains.jar") },
    ],
    shell: [
      "#!/bin/sh",
      "# mutamonkey: the SDK shell, always against the simulator session port.",
      "routed=",
      "command=",
      "for arg; do",
      "  shift",
      "  case \"$arg\" in",
      `    --transport_args=*) set -- "$@" "--transport_args=127.0.0.1:${port}"; routed=1 ;;`,
      "    --*) set -- \"$@\" \"$arg\" ;;",
      "    *) [ -n \"$command\" ] || command=$arg; set -- \"$@\" \"$arg\" ;;",
      "  esac",
      "done",
      // Without the argument the SDK shell would use its default 127.0.0.1:1234, i.e. maybe a foreign simulator.
      `[ -n "$routed" ] || { echo "mutamonkey: shell called without --transport_args=, refusing the default port" >&2; exit 2; }`,
      `[ "$command" = push ] || exec ${shell} "$@"`,
      `out="$0.push.out"`,
      `err="$0.push.err"`,
      `rec="$0.push.rec"`,
      `${shell} "$@" > "$out" 2> "$err"`,
      "code=$?",
      "cat \"$out\"",
      "cat \"$err\" >&2",
      // Each stream ends with a newline in the log, so the next header starts its own line. The record is built aside
      // and appended in one write: the attempt reads the log while the launcher may be killed, and a header without
      // its output would read as a failed push.
      `{ printf '$ push exit %s:' "$code"; printf ' %s' "$@"; echo; for f in "$out" "$err"; do cat "$f"; [ -z "$(tail -c 1 "$f")" ] || echo; done; } > "$rec"`,
      `cat "$rec" >> ${shellQuote(pushLog)}`,
      "rm -f \"$out\" \"$err\" \"$rec\"",
      "exit $code",
      "",
    ].join("\n"),
  };
}
