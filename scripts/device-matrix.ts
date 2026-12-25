import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { formatDeviceScore, readDeviceScore } from "./device-scores.ts";

const REPO = resolve(import.meta.dirname, "..");
const CLI = join(REPO, "dist", "cli.js");
const FIXTURES = join(REPO, "test", "fixtures");
const USAGE = [
  "Usage: npm run device-matrix -- --devices <id,id,...> --project <dir> --sdk <dir> --key <file> [--out <dir>]",
  "       npm run demo:device-matrix -- --devices fenix7,venu441mm [--out <dir>]",
].join("\n");

type SdkInputs = { project: string; sdk: string; key: string };
type Options = { devices: string[]; out: string; inputs: SdkInputs | null };
type ChildResult = { exitCode: number | null; signal: NodeJS.Signals | null };
type DeviceRun = ChildResult & { device: string; report: string | null; result: ReturnType<typeof readDeviceScore> };

function pathWithResolvedAncestors(path: string): string {
  for (let ancestor = path; ; ancestor = dirname(ancestor)) {
    if (lstatSync(ancestor, { throwIfNoEntry: false }) || ancestor === dirname(ancestor)) {
      return resolve(realpathSync.native(ancestor), relative(ancestor, path));
    }
  }
}

function options(): Options {
  const { values } = parseArgs({
    options: {
      devices: { type: "string", multiple: true },
      out: { type: "string" },
      fixture: { type: "boolean" },
      project: { type: "string" },
      sdk: { type: "string" },
      key: { type: "string" },
    },
  });
  const devices = values.devices?.[0]?.split(",") ?? [];
  if (values.devices?.length !== 1 || devices.some(device => !/^[a-z0-9][a-z0-9_-]*$/.test(device)) ||
      new Set(devices).size !== devices.length) {
    throw new Error("--devices requires a comma-separated list of distinct device IDs (a-z, 0-9, _ and -)");
  }
  if (values.out === "") throw new Error("--out requires a directory");
  const out = resolve(values.out ?? tmpdir());
  const { project, sdk, key } = values;
  if (values.fixture) {
    if (project !== undefined || sdk !== undefined || key !== undefined) {
      throw new Error("--fixture uses the repository fixture project and stub; omit --project, --sdk and --key");
    }
    return { devices, out, inputs: null };
  }
  if (!project || !sdk || !key) throw new Error("SDK mode requires --project, --sdk and --key");
  const projectPath = pathWithResolvedAncestors(resolve(project));
  const outPath = pathWithResolvedAncestors(out);
  const fromProject = relative(projectPath, outPath);
  if (!isAbsolute(fromProject) && fromProject !== ".." && !fromProject.startsWith(`..${sep}`)) {
    throw new Error("--out must be outside --project in SDK mode");
  }
  return { devices, out: outPath, inputs: { project: projectPath, sdk: resolve(sdk), key: resolve(key) } };
}

function copyFixture(root: string) {
  const project = join(root, "fixture-project");
  cpSync(join(FIXTURES, "b3-boundary"), project, { recursive: true });
  const manifest = join(project, "manifest.xml");
  writeFileSync(manifest, readFileSync(manifest, "utf8").replace("</iq:products>", '<iq:product id="fenix7"/></iq:products>'));
  const connectIQ = join(root, "fixture-sdk", "ConnectIQ");
  cpSync(join(FIXTURES, "sdk-stub", "ConnectIQ"), connectIQ, { recursive: true });
  return { project, sdk: join(connectIQ, "Sdks", "stub-sdk") };
}

function fixtureProgram(device: string, dir: string): string {
  const program = join(dir, "fixture-program.json");
  const bothMutantsCompile = device === "fenix7";
  writeFileSync(program, JSON.stringify({
    recordings: join(FIXTURES, "toolchain", "recordings"),
    compile: ["compile-pass", "compile-pass", bothMutantsCompile ? "compile-pass" : "compile-error-105"],
    startSimulator: Array(bothMutantsCompile ? 3 : 2).fill("simulator-start"),
    runTests: bothMutantsCompile ? ["tests-pass", "tests-fail", "tests-pass"] : ["tests-pass", "tests-fail"],
  }));
  return program;
}

function launch(args: string[], dir: string, env: NodeJS.ProcessEnv): ChildProcess {
  const stdout = openSync(join(dir, "stdout.log"), "wx", 0o600);
  try {
    const stderr = openSync(join(dir, "stderr.log"), "wx", 0o600);
    try {
      return spawn(process.execPath, [CLI, "run", ...args], { env, stdio: ["ignore", stdout, stderr] });
    } finally {
      closeSync(stderr);
    }
  } finally {
    closeSync(stdout);
  }
}

function reportFile(out: string): string | null {
  const runs = readdirSync(out, { withFileTypes: true });
  const run = runs[0];
  if (runs.length !== 1 || !run?.isDirectory()) return null;
  const report = join(out, run.name, "report.json");
  return lstatSync(report, { throwIfNoEntry: false })?.isFile() ? report : null;
}

async function matrix({ devices, out, inputs }: Options): Promise<number> {
  if (!existsSync(CLI)) throw new Error("Missing dist/cli.js. Run npm run build first.");
  mkdirSync(out, { recursive: true });
  const root = mkdtempSync(join(out, "mutamonkey-device-matrix-"));
  const mode = inputs === null ? "Fixture replay (recorded toolchain)" : "Local Connect IQ SDK";
  console.log(mode);
  console.log(`Matrix artifacts: ${root}`);
  const { project, sdk } = inputs ?? copyFixture(root);
  const toolArgs = ["--project", project, "--sdk", sdk, "--report", "json"];
  if (inputs !== null) toolArgs.push("--key", inputs.key);
  const env = { ...process.env };
  delete env.MUTAMONKEY_FAKE_TOOLCHAIN;
  const rows: DeviceRun[] = [];
  let active: ChildProcess | undefined;
  let interrupted = false;
  const interrupt = (signal: NodeJS.Signals) => {
    if (interrupted) return;
    interrupted = true;
    active?.kill(signal);
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    for (const device of devices) {
      let child: ChildResult = { exitCode: null, signal: null };
      let report = null;
      if (!interrupted) {
        const dir = join(root, "devices", device);
        const runs = join(dir, "runs");
        mkdirSync(runs, { recursive: true });
        console.error(`Running ${device}`);
        const runEnv = inputs === null ? { ...env, MUTAMONKEY_FAKE_TOOLCHAIN: fixtureProgram(device, dir) } : env;
        const running = launch([...toolArgs, "--device", device, "--out", runs], dir, runEnv);
        active = running;
        child = await new Promise<ChildResult>((done, fail) => {
          running.once("error", fail);
          running.once("close", (exitCode, signal) => done({ exitCode, signal }));
        });
        active = undefined;
        if (child.exitCode === 130 || child.signal === "SIGINT" || child.signal === "SIGTERM") interrupted = true;
        report = reportFile(runs);
      }
      rows.push({ device, ...child, report: report === null ? null : relative(root, report), result: readDeviceScore(device, report) });
    }
  } finally {
    process.off("SIGTERM", interrupt);
    process.off("SIGINT", interrupt);
  }
  const summary = rows.map(({ device, result }) => formatDeviceScore(device, result)).join("\n");
  writeFileSync(join(root, "matrix.json"), `${JSON.stringify({ mode, interrupted, devices: rows }, null, 2)}\n`);
  writeFileSync(join(root, "summary.txt"), `${mode}\n${summary}\n`);
  console.log(summary);
  if (interrupted) return 130;
  return rows.every(row => row.exitCode === 0 && row.result.kind !== "unavailable") ? 0 : 1;
}

let parsed: Options | undefined;
try {
  parsed = options();
} catch (error) {
  console.error(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
  process.exitCode = 2;
}
if (parsed) {
  try {
    process.exitCode = await matrix(parsed);
  } catch (error) {
    console.error(`device-matrix: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
