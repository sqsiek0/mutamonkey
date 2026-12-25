import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { InputError } from "../errors.ts";
import { simulatorAppPath, type SimulatorLaunch } from "./commands.ts";
import { FakeSdkToolchain } from "./fake.ts";
import { RealSdkToolchain } from "./real.ts";
import { FAKE_TOOLCHAIN_ENV, type FakeProgram, type SdkToolchain } from "./types.ts";

export * from "./types.ts";

// The single substitution point for the toolchain. The FAKE_TOOLCHAIN_ENV variable points to a FakeProgram file;
// without it we get the real toolchain from `sdkDir`.
export function createToolchain(sdkDir: string, env: NodeJS.ProcessEnv = process.env): SdkToolchain {
  const programPath = env[FAKE_TOOLCHAIN_ENV];
  if (programPath === undefined || programPath === "") return new RealSdkToolchain(sdkDir, simulatorLaunch(sdkDir));
  const program = loadProgram(programPath);
  return new FakeSdkToolchain(sdkDir, resolve(dirname(programPath), program.recordings), program);
}

// On macOS the simulator starts hidden through Launch Services, which needs an application bundle (Info.plist).
// An installation without one (the test stub SDK) and other systems start the executable directly.
function simulatorLaunch(sdkDir: string): SimulatorLaunch {
  return process.platform === "darwin" && existsSync(join(simulatorAppPath(sdkDir), "Contents", "Info.plist")) ? "hidden" : "direct";
}

// A wrong value is an input error of whoever sets the variable (a test author): code 4 with a message, not a tool error.
function loadProgram(path: string): FakeProgram {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new InputError(
      `${FAKE_TOOLCHAIN_ENV}: cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (typeof raw !== "object" || raw === null) {
    throw new InputError(`${FAKE_TOOLCHAIN_ENV}: ${path} is not a JSON object.`);
  }
  const record = raw as Record<string, unknown>;
  if (typeof record["recordings"] !== "string") {
    throw new InputError(`${FAKE_TOOLCHAIN_ENV}: ${path} requires a "recordings" field (the recordings directory).`);
  }
  return {
    recordings: record["recordings"],
    checkPort: scenarioList(record, "checkPort", path),
    compile: scenarioList(record, "compile", path),
    listSources: scenarioList(record, "listSources", path),
    startSimulator: scenarioList(record, "startSimulator", path),
    runTests: scenarioList(record, "runTests", path),
  };
}

function scenarioList(record: Record<string, unknown>, field: string, path: string): readonly string[] {
  // Only an omitted field means no scenarios; an explicit null is a wrong value.
  const value = field in record ? record[field] : [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new InputError(`${FAKE_TOOLCHAIN_ENV}: ${path}: field "${field}" must be a list of scenario names.`);
  }
  return value as string[];
}
