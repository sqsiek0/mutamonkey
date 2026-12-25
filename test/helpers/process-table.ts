import { execFileSync } from "node:child_process";

// Value for the node:test `skip` option: false when `ps` works, otherwise the reason. The Codex sandbox on macOS refuses
// to run `ps`; without it the boundary cannot see processes that left the group, so such a test would leak them.
export const SKIP_WITHOUT_PS: string | false = psFailure();

function psFailure(): string | false {
  try {
    execFileSync("ps", ["-A", "-o", "pid="], { stdio: "ignore" });
    return false;
  } catch (error) {
    return `needs a working ps: ${error instanceof Error ? error.message : String(error)}`;
  }
}
