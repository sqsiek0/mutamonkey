import { rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ReportFormat } from "../invocation.ts";
import type { RunReport } from "./model.ts";
import { renderHtml } from "./render-html.ts";

export const REPORT_JSON = "report.json";
export const REPORT_HTML = "report.html";

export const renderJson = (report: RunReport): string => `${JSON.stringify(report, null, 2)}\n`;

// Writes the report files of the selected formats into the run directory and returns their names. `terminal` has no file.
// Overwriting is intended: `report` rebuilds files from a previous `run`.
export async function writeReportFiles(runDir: string, report: RunReport, formats: readonly ReportFormat[]): Promise<readonly string[]> {
  const written: string[] = [];
  if (formats.includes("json")) {
    await replaceFile(join(runDir, REPORT_JSON), renderJson(report));
    written.push(REPORT_JSON);
  }
  if (formats.includes("html")) {
    await replaceFile(join(runDir, REPORT_HTML), renderHtml(report));
    written.push(REPORT_HTML);
  }
  return written;
}

// Through a temporary file of this process and rename: `run` and a parallel `report` may write the same file, and each
// replacement is whole, never a mix of two versions.
async function replaceFile(path: string, content: string): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, content);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

const FILE_FORMATS = [
  ["json", REPORT_JSON],
  ["html", REPORT_HTML],
] as const satisfies readonly (readonly [ReportFormat, string])[];

// The file formats whose report file is in the run directory now, also ones that another command wrote.
export async function existingReportFormats(runDir: string): Promise<readonly ReportFormat[]> {
  const found: ReportFormat[] = [];
  for (const [format, name] of FILE_FORMATS) {
    if (await stat(join(runDir, name)).then((s) => s.isFile(), () => false)) found.push(format);
  }
  return found;
}

// Removes the report files of the given formats (by default all) that can be removed. A path taken by something other
// than a file stays as it is.
export async function removeReportFiles(runDir: string, formats: readonly ReportFormat[] = ["json", "html"]): Promise<void> {
  for (const [format, name] of FILE_FORMATS) {
    if (formats.includes(format)) await rm(join(runDir, name), { force: true }).catch(() => undefined);
  }
}
