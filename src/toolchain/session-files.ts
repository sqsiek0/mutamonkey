import { chmod, lstat, mkdir, readdir, symlink, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ToolchainError } from "../errors.ts";
import { testClientFiles } from "./commands.ts";

// The simulator keeps per-user state under `~/Library/Application Support/Garmin/ConnectIQ` (CFFIXED_USER_HOME
// moves it) and its single-instance lock in `$HOME`. The session gets a private home with the shared, read-only
// parts of that directory linked in (devices, fonts), and without `simulator.ini`: the simulator writes it when it
// exits, so a shared copy would carry settings between attempts and overwrite those of other simulators.
const SUPPORT_DIR = ["Library", "Application Support", "Garmin", "ConnectIQ"] as const;
// Compared case-insensitively: on the default macOS file system `Simulator.ini` is the same file as `simulator.ini`.
const PRIVATE_ENTRIES = new Set(["simulator.ini"]);
const isPrivate = (name: string): boolean => PRIVATE_ENTRIES.has(name.toLowerCase());

// `sdkDir` is `<ConnectIQ>/Sdks/<sdk>`, so the shared directory is two levels up.
export async function prepareSimulatorHome(sdkDir: string, home: string): Promise<void> {
  const shared = resolve(sdkDir, "..", "..");
  const support = join(home, ...SUPPORT_DIR);
  try {
    await mkdir(support, { recursive: true });
    const entries = await readdir(shared).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    await Promise.all(
      entries.filter((name) => !isPrivate(name)).map((name) => symlink(join(shared, name), join(support, name))),
    );
  } catch (error) {
    throw new ToolchainError(`could not prepare the simulator home ${home}: ${messageOf(error)}`);
  }
}

// Removes the links from the session home once the simulator ended, so the attempt directory holds no paths into the
// user's Connect IQ directory (a copy that follows links would pull in the whole SDK). The private simulator.ini stays.
// Best effort: a link that cannot be removed does not change the attempt result.
export async function releaseSimulatorHome(home: string): Promise<void> {
  const support = join(home, ...SUPPORT_DIR);
  const entries = await readdir(support).catch(() => []);
  await Promise.all(
    entries.map(async (name) => {
      const path = join(support, name);
      if ((await lstat(path).catch(() => null))?.isSymbolicLink() === true) await unlink(path).catch(() => undefined);
    }),
  );
}

// Puts the test client launcher into `clientDir` (testClientFiles in commands.ts).
export async function prepareTestClient(sdkDir: string, port: number, clientDir: string, pushLog: string): Promise<void> {
  const files = testClientFiles(sdkDir, port, pushLog);
  try {
    await Promise.all(files.links.map((link) => symlink(link.target, join(clientDir, link.name))));
    const shell = join(clientDir, "shell");
    await writeFile(shell, files.shell, { flag: "wx" });
    await chmod(shell, 0o755);
  } catch (error) {
    throw new ToolchainError(`could not prepare the test client in ${clientDir}: ${messageOf(error)}`);
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
