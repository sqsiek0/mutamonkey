import { annotateCommand } from "./annotate/annotate-command.ts";
import { parseArgv } from "./commands.ts";
import { InputError } from "./errors.ts";
import { ExitCode } from "./exit-codes.ts";
import { renderHelp } from "./help.ts";
import { planCommand } from "./plan.ts";
import { previewCommand } from "./preview.ts";
import { resolveInvocation } from "./resolve.ts";
import { reportCommand } from "./report/report-command.ts";
import { Interruption } from "./run/interruption.ts";
import { runStudy } from "./run/run-study.ts";
import { supportsColor } from "./run/screen.ts";

export async function main(argv: readonly string[], cwd: string): Promise<ExitCode> {
  try {
    const parsed = parseArgv(argv);
    if (parsed.kind === "help") {
      process.stdout.write(renderHelp(parsed.topic));
      return ExitCode.Complete;
    }

    const invocation = resolveInvocation(parsed.command, parsed.values, cwd);
    const output = {
      stdout: (text: string) => process.stdout.write(text),
      stderr: (text: string) => process.stderr.write(text),
      color: supportsColor(process.env, process.stdout.isTTY === true),
    };
    switch (invocation.command) {
      case "preview":
      case "run": {
        const interruption = Interruption.listen(output.stderr);
        try {
          if (invocation.command === "preview") return await previewCommand(invocation, output, interruption.signal);
          return await runStudy(invocation, output, interruption);
        } finally {
          interruption.dispose();
        }
      }
      case "plan": {
        const planned = await planCommand(invocation.study, invocation.json);
        process.stderr.write(planned.stderr);
        process.stdout.write(planned.stdout);
        return ExitCode.Complete;
      }
      case "report":
        return await reportCommand(invocation, output);
      case "annotate":
        return await annotateCommand(invocation, output);
      default: {
        const _exhaustive: never = invocation;
        throw new Error(`unexpected command: ${String(_exhaustive)}`);
      }
    }
  } catch (error) {
    if (error instanceof InputError) {
      process.stderr.write(`mutamonkey: ${error.message}\n`);
      return ExitCode.InputError;
    }
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`mutamonkey: unexpected internal error\n${detail}\n`);
    return ExitCode.InternalError;
  }
}
