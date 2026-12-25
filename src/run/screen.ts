import type { ReportFormat } from "../invocation.ts";
import { COLOR, PLAIN, type Style } from "../report/style.ts";

// Process streams and whether the terminal supports colors (main resolves TTY, FORCE_COLOR, NO_COLOR).
export type Output = {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly color: boolean;
};

// What `run` shows in the terminal. Progress (stages and attempts) disappears with --quiet, and together with the summary
// when `terminal` is not a report format. Warnings and errors always go to stderr.
export type Screen = {
  readonly progress: (text: string) => void;
  readonly summary: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly style: Style;
};

export type ScreenOptions = {
  readonly formats: readonly ReportFormat[];
  readonly quiet: boolean;
  readonly noColor: boolean;
};

const SILENT = (): void => undefined;

export function createScreen(output: Output, options: ScreenOptions): Screen {
  const terminal = options.formats.includes("terminal");
  return {
    progress: terminal && !options.quiet ? output.stdout : SILENT,
    summary: terminal ? output.stdout : SILENT,
    stderr: output.stderr,
    style: output.color && !options.noColor ? COLOR : PLAIN,
  };
}

// FORCE_COLOR forces color even in a pipe (tests, CI), NO_COLOR disables it (no-color.org); NO_COLOR wins.
export function supportsColor(env: Readonly<Record<string, string | undefined>>, isTTY: boolean): boolean {
  if ((env["NO_COLOR"] ?? "") !== "") return false;
  const forced = env["FORCE_COLOR"];
  if (forced !== undefined) return forced !== "0" && forced !== "false";
  return isTTY;
}
