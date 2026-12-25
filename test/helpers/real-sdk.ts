import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const CONNECT_IQ = join(homedir(), "Library", "Application Support", "Garmin", "ConnectIQ");

// The current SDK from the SDK Manager (`current-sdk.cfg`), if it has the device definition. null when either is missing.
export function installedSdk(device: string): string | null {
  try {
    const sdk = readFileSync(join(CONNECT_IQ, "current-sdk.cfg"), "utf8").trim().replace(/\/+$/, "");
    return existsSync(join(sdk, "bin", "projectInfo.xml")) && existsSync(join(CONNECT_IQ, "Devices", device)) ? sdk : null;
  } catch {
    return null;
  }
}
