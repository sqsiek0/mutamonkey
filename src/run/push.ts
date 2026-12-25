// Reads the push log of an attempt (`tests.push.log`, written by the test client launcher in testClientFiles): did
// the program reach the simulator? Only the push of the program counts, i.e. the one to `0:/GARMIN/APPS/`; the
// `.debug.xml` push stays in the log as evidence.
//
// SDK 9.2.0 `shell` ends a push with exit code 0 also when it could not open the file (#81), so a push counts as done
// only with exit code 0 and the `File pushed successfully` line.

export type PushReading =
  // No push log (the fake toolchain without one, runs from before #81) or no push of the program in it.
  | { readonly kind: "unknown" }
  | { readonly kind: "pushed" }
  | { readonly kind: "failed"; readonly reason: string };

const HEADER = /^\$ push exit (\d+):(.*)$/;
const PROGRAM_DESTINATION = '"0:/GARMIN/APPS/';
const PUSHED = "File pushed successfully";
const ERROR_LINE = /could not|unable|error|fail/i;

type Push = { readonly exitCode: number; readonly argv: string; readonly output: readonly string[] };

export function readPushLog(log: string | null): PushReading {
  if (log === null) return { kind: "unknown" };
  return readProgramPush(pushes(log).find((push) => push.argv.includes(PROGRAM_DESTINATION)));
}

function readProgramPush(program: Push | undefined): PushReading {
  if (program === undefined) return { kind: "unknown" };
  if (program.exitCode === 0 && program.output.some((line) => line.trim() === PUSHED)) return { kind: "pushed" };
  const error = program.output.find((line) => ERROR_LINE.test(line))?.trim();
  return { kind: "failed", reason: error ?? `shell push ended with exit code ${program.exitCode} without "${PUSHED}"` };
}

function pushes(log: string): readonly Push[] {
  const found: { exitCode: number; argv: string; output: string[] }[] = [];
  for (const line of log.split(/\r\n|\r|\n/)) {
    const header = HEADER.exec(line);
    if (header !== null) found.push({ exitCode: Number(header[1]), argv: header[2] as string, output: [] });
    else found.at(-1)?.output.push(line);
  }
  return found;
}

// The same reading while the client still runs, used to stop it early (#83). The launcher appends a record in one write,
// but a read of a file under append is not guaranteed to see that write whole, and a header with exit 0 without
// `File pushed successfully` would read as a failed push. The client starts
// the next push only after the launcher of the previous one ended, and after the program it always pushes its
// `.debug.xml`, so the program record counts once another header follows it. Until then the reading is `unknown`.
export function readSettledPushLog(log: string | null): PushReading {
  if (log === null) return { kind: "unknown" };
  const all = pushes(log);
  const program = all.findIndex((push) => push.argv.includes(PROGRAM_DESTINATION));
  return program === -1 || program === all.length - 1 ? { kind: "unknown" } : readProgramPush(all[program]);
}
