import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { InputError } from "./errors.ts";

const VERSION_FILE = join("bin", "version.txt");

// SDK version from the installation's bin/version.txt. The SDK determines the compiler and runtime, so the same mutant
// built with another version may change its result. The installation path is not part of the identity: it is machine-specific.
export async function readSdkVersion(sdk: string): Promise<string> {
  const path = join(sdk, VERSION_FILE);
  const text = await readFile(path, "utf8").catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    throw new InputError(`${path}: cannot read the SDK version: ${reason}`);
  });
  const version = text.trim();
  if (version === "") throw new InputError(`${path}: the SDK version file is empty`);
  return version;
}
