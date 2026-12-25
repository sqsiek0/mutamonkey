import { COMMAND_NAMES, COMMANDS, type CommandName, type FlagSpec } from "./commands.ts";
import { EXIT_CODE_TABLE } from "./exit-codes.ts";

export function renderHelp(topic: CommandName | null): string {
  const body = topic === null ? renderOverview() : renderCommand(topic);
  return `${body}\n${renderExitCodes(topic)}`;
}

function renderOverview(): string {
  const commands = COMMAND_NAMES.map((name) => `  ${name.padEnd(10)}${COMMANDS[name].summary}`);
  return [
    "mutamonkey (alias: mmk) - mutation testing for Monkey C",
    "",
    "Usage:",
    "  mutamonkey <command> [flags]",
    "",
    "Commands:",
    ...commands,
    "",
    "Run `mutamonkey <command> --help` to see the flags of a command.",
    "",
  ].join("\n");
}

function renderCommand(name: CommandName): string {
  const spec = COMMANDS[name];
  return [
    `mutamonkey ${name} - ${spec.summary}`,
    "",
    "Usage:",
    `  mutamonkey ${name} [flags]`,
    "",
    "Flags:",
    ...renderFlags(spec.flags),
    "  -h, --help".padEnd(FLAG_COLUMN) + "show this help",
    "",
  ].join("\n");
}

const FLAG_COLUMN = 30;

function renderFlags(flags: readonly FlagSpec[]): string[] {
  return flags.map((flag) => {
    const label = flag.valueLabel === null ? `--${flag.name}` : `--${flag.name} ${flag.valueLabel}`;
    return `  ${label}`.padEnd(FLAG_COLUMN) + flag.description;
  });
}

const PREVIEW_EXIT_CODES = [
  { code: 0, meaning: "PRG comparison complete" },
  { code: 2, meaning: "incomplete mutant compilation, no estimate" },
  { code: 3, meaning: "failed or inconsistent baseline builds, no estimate" },
  ...EXIT_CODE_TABLE.filter(({ code }) => code >= 4),
];

function renderExitCodes(topic: CommandName | null): string {
  const table = topic === "preview" ? PREVIEW_EXIT_CODES : EXIT_CODE_TABLE;
  const rows = table.map((row) => `  ${String(row.code).padEnd(5)}${row.meaning}`);
  return ["Exit codes:", ...rows, ""].join("\n");
}
