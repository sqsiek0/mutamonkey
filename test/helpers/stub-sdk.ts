import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// A stub SDK in the `<ConnectIQ>/Sdks/<sdk>` layout, generated in the test directory so that it does
// not share fixtures with project reading. Variables control its behaviour:
//   STUB_ARGV_OUT      file the stub appends argv to (one argument per line)
//   STUB_STDOUT_B64    bytes written to stdout, base64
//   STUB_STDERR_B64    bytes written to stderr, base64
//   STUB_EXIT          monkeyc and monkeydo exit code
//   STUB_TOUCH         file created when the simulator starts
//   STUB_LISTEN_PORT   port the simulator starts listening on
//   STUB_SIM_EXIT      the simulator exits with this code without listening
//   STUB_SIM_DIE_MS    after listening the simulator starts a descendant holding its pipes and exits with code 42 after this many ms
//   STUB_HOLDER_PID    file the simulator writes that descendant's pid to
//   STUB_ENV_OUT       file the simulator writes its session variables to, and the entries of its Connect IQ directory (JSON)
//   STUB_CHILD_LISTENS the simulator does not listen itself: a child process listens on STUB_LISTEN_PORT
//   STUB_DEBUG_LOG_B64 bytes monkeyc writes to the --debug-log-output path, base64
const STUB_JS = `
const fs = require("node:fs");
const env = process.env;
const debugLog = process.argv.indexOf("--debug-log-output");
if (env.STUB_DEBUG_LOG_B64 && debugLog !== -1) fs.writeFileSync(process.argv[debugLog + 1], Buffer.from(env.STUB_DEBUG_LOG_B64, "base64"));
if (env.STUB_ARGV_OUT) fs.appendFileSync(env.STUB_ARGV_OUT, process.argv.slice(2).join("\\n") + "\\n");
if (env.STUB_TOUCH && process.argv[2].endsWith("simulator")) fs.writeFileSync(env.STUB_TOUCH, "started");
if (env.STUB_STDOUT_B64) fs.writeSync(1, Buffer.from(env.STUB_STDOUT_B64, "base64"));
if (env.STUB_STDERR_B64) fs.writeSync(2, Buffer.from(env.STUB_STDERR_B64, "base64"));
if (process.argv[2].endsWith("simulator")) {
  if (env.STUB_ENV_OUT) {
    const names = ["SHELL_SERVER_PORT", "TMPDIR", "HOME", "CFFIXED_USER_HOME"];
    const support = env.CFFIXED_USER_HOME ? require("node:path").join(env.CFFIXED_USER_HOME, "Library", "Application Support", "Garmin", "ConnectIQ") : null;
    const entries = support === null ? null : fs.readdirSync(support).sort();
    fs.writeFileSync(env.STUB_ENV_OUT, JSON.stringify({ ...Object.fromEntries(names.map((name) => [name, env[name] ?? null])), entries }));
  }
  if (env.STUB_SIM_EXIT) process.exit(Number(env.STUB_SIM_EXIT));
  if (env.STUB_LISTEN_PORT && env.STUB_CHILD_LISTENS) {
    const listen = 'require("node:net").createServer().listen(' + Number(env.STUB_LISTEN_PORT) + ', "127.0.0.1")';
    require("node:child_process").spawn(process.execPath, ["-e", listen], { stdio: "ignore" });
    setTimeout(() => {}, 120_000);
  } else if (env.STUB_LISTEN_PORT) require("node:net").createServer().listen(Number(env.STUB_LISTEN_PORT), "127.0.0.1");
  else setTimeout(() => {}, 120_000);
  if (env.STUB_SIM_DIE_MS) {
    const holder = require("node:child_process").spawn("sleep", ["30"], { stdio: "inherit" });
    if (env.STUB_HOLDER_PID) fs.writeFileSync(env.STUB_HOLDER_PID, String(holder.pid));
    setTimeout(() => process.exit(42), Number(env.STUB_SIM_DIE_MS));
  }
} else {
  process.exit(Number(env.STUB_EXIT || 0));
}
`;

export function createStubSdk(root: string): string {
  const sdk = join(root, "ConnectIQ", "Sdks", "stub-sdk");
  const bin = join(sdk, "bin");
  const simulatorDir = join(bin, "ConnectIQ.app", "Contents", "MacOS");
  mkdirSync(simulatorDir, { recursive: true });
  writeFileSync(join(bin, "stub.cjs"), STUB_JS);
  // The test client launcher links it next to monkeydo; the stub monkeydo does not read it.
  writeFileSync(join(bin, "monkeybrains.jar"), "");
  for (const path of [join(bin, "monkeyc"), join(bin, "monkeydo"), join(bin, "shell"), join(simulatorDir, "simulator")]) {
    writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${join(bin, "stub.cjs")}" "$0" "$@"\n`);
    chmodSync(path, 0o755);
  }
  return sdk;
}
