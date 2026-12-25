import { existsSync, readFileSync, writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";

// Test preload (NODE_OPTIONS=--import): holds a chosen CLI file operation so a test can send a signal in a window that
// cannot be hit from outside. The gate is a path from env; on reaching the operation the preload writes `<gate>.reached`
// and waits for `<gate>.release`.
//   MUTAMONKEY_TEST_STALL_LISTING: reading `baseline/attempts`, from which the first attempt number is computed.
//   MUTAMONKEY_TEST_STALL_FINAL_SAVE: replacing run.json with the final write (content with `finishedAt`).
//   MUTAMONKEY_TEST_STALL_REPORT_WRITE: the first publish of report.json (a write to report.json or the rename that
//     replaces it), i.e. the window before the final write of run.json. MUTAMONKEY_TEST_STALL_REPORT_WRITE_NTH holds the
//     Nth publish instead.
//   MUTAMONKEY_TEST_STALL_REPORT_REMOVE: the Nth removal of report.json (MUTAMONKEY_TEST_STALL_REPORT_REMOVE_NTH, default 1).
//   MUTAMONKEY_TEST_STALL_SOURCE_CHECK_SAVE: right after source-check.json is written.
//   MUTAMONKEY_TEST_STALL_SOURCE_CHECK_REALPATH: any realpath call after source-check.json is written.
const listingGate = process.env["MUTAMONKEY_TEST_STALL_LISTING"];
const finalSaveGate = process.env["MUTAMONKEY_TEST_STALL_FINAL_SAVE"];
const reportWriteGate = process.env["MUTAMONKEY_TEST_STALL_REPORT_WRITE"];
const reportWriteNth = Number(process.env["MUTAMONKEY_TEST_STALL_REPORT_WRITE_NTH"] ?? "1");
const reportRemoveGate = process.env["MUTAMONKEY_TEST_STALL_REPORT_REMOVE"];
const reportRemoveNth = Number(process.env["MUTAMONKEY_TEST_STALL_REPORT_REMOVE_NTH"] ?? "1");
const sourceCheckSaveGate = process.env["MUTAMONKEY_TEST_STALL_SOURCE_CHECK_SAVE"];
const sourceCheckRealpathGate = process.env["MUTAMONKEY_TEST_STALL_SOURCE_CHECK_REALPATH"];

// If the test process dies, nobody writes the release file; the held CLI must still end.
const STALL_LIMIT_MS = 120_000;

async function stall(gate: string): Promise<void> {
  writeFileSync(`${gate}.reached`, "");
  const deadline = Date.now() + STALL_LIMIT_MS;
  while (!existsSync(`${gate}.release`)) {
    if (Date.now() > deadline) {
      console.error(`stall: no ${gate}.release within ${STALL_LIMIT_MS} ms`);
      process.exit(1);
    }
    await sleep(10);
  }
}

type Fn = (...args: unknown[]) => Promise<unknown>;

if (listingGate !== undefined) {
  const readdir = fsp.readdir as unknown as Fn;
  fsp.readdir = (async (path: unknown, ...rest: unknown[]) => {
    const outcome = await readdir(path, ...rest).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    if (String(path).endsWith("/baseline/attempts")) await stall(listingGate);
    if ("error" in outcome) throw outcome.error;
    return outcome.value;
  }) as unknown as typeof fsp.readdir;
}

if (finalSaveGate !== undefined) {
  const rename = fsp.rename as unknown as Fn;
  fsp.rename = (async (from: unknown, to: unknown) => {
    if (String(to).endsWith("/run.json") && readFileSync(String(from), "utf8").includes('"finishedAt": "')) await stall(finalSaveGate);
    return rename(from, to);
  }) as unknown as typeof fsp.rename;
}

if (reportWriteGate !== undefined) {
  let published = 0;
  const publish = async (path: unknown): Promise<void> => {
    if (String(path).endsWith("/report.json") && ++published === reportWriteNth) await stall(reportWriteGate);
  };
  const writeFile = fsp.writeFile as unknown as Fn;
  fsp.writeFile = (async (path: unknown, ...rest: unknown[]) => {
    await publish(path);
    return writeFile(path, ...rest);
  }) as unknown as typeof fsp.writeFile;
  const rename = fsp.rename as unknown as Fn;
  fsp.rename = (async (from: unknown, to: unknown) => {
    await publish(to);
    return rename(from, to);
  }) as unknown as typeof fsp.rename;
}

if (reportRemoveGate !== undefined) {
  let removed = 0;
  const rm = fsp.rm as unknown as Fn;
  fsp.rm = (async (path: unknown, ...rest: unknown[]) => {
    if (String(path).endsWith("/report.json") && ++removed === reportRemoveNth) await stall(reportRemoveGate);
    return rm(path, ...rest);
  }) as unknown as typeof fsp.rm;
}

if (sourceCheckSaveGate !== undefined || sourceCheckRealpathGate !== undefined) {
  let saved = false;
  const writeFile = fsp.writeFile as unknown as Fn;
  fsp.writeFile = (async (path: unknown, ...rest: unknown[]) => {
    const result = await writeFile(path, ...rest);
    if (String(path).endsWith("/source-check.json")) {
      saved = true;
      if (sourceCheckSaveGate !== undefined) await stall(sourceCheckSaveGate);
    }
    return result;
  }) as unknown as typeof fsp.writeFile;
  if (sourceCheckRealpathGate !== undefined) {
    const realpath = fsp.realpath as unknown as Fn;
    fsp.realpath = (async (path: unknown, ...rest: unknown[]) => {
      if (saved) await stall(sourceCheckRealpathGate);
      return realpath(path, ...rest);
    }) as unknown as typeof fsp.realpath;
  }
}

syncBuiltinESMExports();
