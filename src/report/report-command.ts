import { ExitCode } from "../exit-codes.ts";
import type { ReportInvocation } from "../invocation.ts";
import type { Output } from "../run/screen.ts";
import { COLOR, PLAIN } from "./style.ts";
import { buildRunReport, parseRunRecord, readRunText } from "./read-run.ts";
import { renderSummary } from "./render-terminal.ts";
import { removeReportFiles, writeReportFiles } from "./write-reports.ts";

// `report`: rebuilds reports from the run directory. It reads neither the config nor the SDK, and the exit code only says
// whether rebuilding succeeded. The study result stays in run.json and in the report.
// A `run` on the same directory may replace run.json while the reports are built and written (#96): after writing,
// run.json is read again, and the reports are rebuilt until they were written from the run.json that is still there.
// Any error after this command started writing removes its report files before the error ends it, so none from an
// earlier run.json stays. An error before the first write removes nothing: the files there belong to another command.
export async function reportCommand(invocation: ReportInvocation, output: Output): Promise<ExitCode> {
  const { runDir, formats } = invocation;
  let writing = false;
  try {
    let text = await readRunText(runDir);
    for (;;) {
      const report = await buildRunReport(runDir, parseRunRecord(runDir, text));
      writing = true;
      const files = await writeReportFiles(runDir, report, formats);
      const after = await readRunText(runDir);
      if (after === text) {
        if (formats.includes("terminal")) output.stdout(renderSummary(report, { runDir, files }, output.color ? COLOR : PLAIN));
        return ExitCode.Complete;
      }
      text = after;
    }
  } catch (error) {
    if (writing) await removeReportFiles(runDir, formats);
    throw error;
  }
}
