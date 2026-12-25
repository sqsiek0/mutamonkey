import { readFile } from "node:fs/promises";
import { InputError } from "../errors.ts";
import { ExitCode } from "../exit-codes.ts";
import type { AnnotateInvocation, DiffSource } from "../invocation.ts";
import type { Output } from "../run/screen.ts";
import { parseUnifiedDiff } from "./diff.ts";
import { matchAnnotations } from "./match.ts";
import { readAnnotatedReport } from "./read-report.ts";
import { renderAnnotationsGithub, renderAnnotationsJson, renderAnnotationsTerminal } from "./render.ts";

export async function annotateCommand(invocation: AnnotateInvocation, output: Output): Promise<ExitCode> {
  // Load and validate the report before reading stdin so an invalid --report never hangs waiting on an open pipe.
  const loaded = await readAnnotatedReport(invocation.reportPath);
  const diffText = await readDiffText(invocation.diff);

  const parsed = parseUnifiedDiff(diffText);
  if (!parsed.ok) throw new InputError(`invalid unified diff: ${parsed.reason}`);

  const matched = matchAnnotations(loaded.report, parsed.files, loaded.inputFiles, invocation.projectPrefix);
  if (!matched.ok) throw new InputError(matched.reason);

  switch (invocation.format) {
    case "terminal":
      output.stdout(renderAnnotationsTerminal(matched.annotations));
      return ExitCode.Complete;
    case "json":
      output.stdout(renderAnnotationsJson(matched.annotations));
      return ExitCode.Complete;
    case "github":
      output.stdout(renderAnnotationsGithub(matched.annotations));
      return ExitCode.Complete;
    default: {
      const _exhaustive: never = invocation.format;
      throw new Error(`unexpected format: ${String(_exhaustive)}`);
    }
  }
}

async function readDiffText(source: DiffSource): Promise<string> {
  switch (source.kind) {
    case "file":
      try {
        return await readFile(source.path, "utf8");
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new InputError(`cannot read diff file ${source.path}: ${detail}`);
      }
    case "stdin":
      return readStdin();
    default: {
      const _exhaustive: never = source;
      throw new Error(`unexpected diff source: ${String(_exhaustive)}`);
    }
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
