import { parseArgs } from "node:util";
import { InputError } from "./errors.ts";
import { ANNOTATE_FORMATS } from "./invocation.ts";
import { DEFAULT_TIMEOUTS_SECONDS } from "./timeouts.ts";

export const COMMAND_NAMES = ["plan", "run", "report", "annotate", "preview"] as const;
export type CommandName = (typeof COMMAND_NAMES)[number];

export type FlagSpec = {
  readonly name: string;
  readonly valueLabel: string | null;
  readonly description: string;
};

export type CommandSpec = {
  readonly summary: string;
  readonly flags: readonly FlagSpec[];
};

const SHARED_FLAGS: readonly FlagSpec[] = [
  { name: "project", valueLabel: "<dir>", description: "project root (default: current directory)" },
  { name: "config", valueLabel: "<file>", description: "config file (default: mutamonkey.config.json in the project)" },
  { name: "device", valueLabel: "<profile>", description: "device profile; required unless the config sets it" },
  { name: "sdk", valueLabel: "<dir>", description: "Connect IQ SDK installation; required unless the config sets it" },
  { name: "scope", valueLabel: "<paths>", description: "mutate only these files or folders, comma-separated" },
  { name: "has-to-false", valueLabel: null, description: "also replace each receiver has :symbol expression with false" },
  { name: "remove-null-guards", valueLabel: null, description: "also replace null comparisons in if conditions with the non-null result" },
  { name: "limit", valueLabel: "<N>", description: "attempt at most N mutants" },
  { name: "out", valueLabel: "<dir>", description: "output directory (default: user cache directory outside the project)" },
];

const KEY_FLAG = { name: "key", valueLabel: "<file>", description: "developer key passed to the compiler" };
const BUILD_TIMEOUT_FLAG = {
  name: "timeout-build",
  valueLabel: "<s>",
  description: `build timeout in seconds (default ${DEFAULT_TIMEOUTS_SECONDS.build})`,
};

export const COMMANDS: Readonly<Record<CommandName, CommandSpec>> = {
  plan: {
    summary: "show the mutation plan without running the SDK",
    flags: [
      ...SHARED_FLAGS,
      { name: "json", valueLabel: null, description: "print the plan as JSON to standard output" },
    ],
  },
  preview: {
    summary: "compile selected mutants and find byte-identical PRGs without running tests",
    flags: [
      ...SHARED_FLAGS,
      KEY_FLAG,
      BUILD_TIMEOUT_FLAG,
      { name: "json", valueLabel: null, description: "print the PRG comparison as JSON to standard output" },
    ],
  },
  run: {
    summary: "run a full mutation study",
    flags: [
      ...SHARED_FLAGS,
      KEY_FLAG,
      { name: "threshold", valueLabel: "<percent>", description: "mutation score threshold; exit code 1 below it" },
      { name: "report", valueLabel: "<list>", description: "report formats: terminal,json,html (default: all); without terminal, stdout stays silent" },
      BUILD_TIMEOUT_FLAG,
      {
        name: "timeout-start",
        valueLabel: "<s>",
        description: `simulator start timeout in seconds (default ${DEFAULT_TIMEOUTS_SECONDS.start})`,
      },
      {
        name: "timeout-test",
        valueLabel: "<s>",
        description: `test timeout in seconds (default ${DEFAULT_TIMEOUTS_SECONDS.test})`,
      },
      { name: "keep-workspaces", valueLabel: null, description: "keep source working copies and PRGs after attempts (default: only hashes remain)" },
      { name: "no-color", valueLabel: null, description: "disable colors, even with FORCE_COLOR" },
      { name: "quiet", valueLabel: null, description: "skip stages and attempt lines, keep the summary" },
    ],
  },
  report: {
    summary: "rebuild the report from saved artifacts without the SDK",
    flags: [
      { name: "run", valueLabel: "<dir>", description: "run directory; required" },
      { name: "format", valueLabel: "<list>", description: "formats to rebuild: terminal,json,html (default: all); terminal prints the summary" },
    ],
  },
  annotate: {
    summary: "preview surviving mutants on changed lines of a unified diff",
    flags: [
      { name: "report", valueLabel: "<file>", description: "path to report.json; required" },
      { name: "diff", valueLabel: "<file>", description: "path to unified diff file, or - for stdin; required" },
      {
        name: "format",
        valueLabel: "<format>",
        description: `output format (${ANNOTATE_FORMATS.join(", ")}). Defaults to terminal. Use github for GitHub Actions warnings.`,
      },
      { name: "project-prefix", valueLabel: "<dir>", description: "repo-relative path prefix of the Connect IQ project in the diff" },
    ],
  },
};

export type FlagValues = Readonly<Record<string, string | boolean | undefined>>;

export type ParsedArgv =
  | { readonly kind: "help"; readonly topic: CommandName | null }
  | { readonly kind: "command"; readonly command: CommandName; readonly values: FlagValues };

export function parseArgv(argv: readonly string[]): ParsedArgv {
  const [first, ...rest] = argv;
  if (first === undefined) throw new InputError("missing command; run `mutamonkey --help`");
  if (first === "--help" || first === "-h") return { kind: "help", topic: null };

  const command = COMMAND_NAMES.find((name) => name === first);
  if (command === undefined) {
    throw new InputError(`unknown command: ${first} (available commands: ${COMMAND_NAMES.join(", ")})`);
  }

  const options: Record<string, { type: "string" | "boolean"; short?: string }> = {
    help: { type: "boolean", short: "h" },
  };
  for (const flag of COMMANDS[command].flags) {
    options[flag.name] = { type: flag.valueLabel === null ? "boolean" : "string" };
  }

  let values: FlagValues;
  try {
    values = parseArgs({ args: [...rest], options, strict: true, allowPositionals: false }).values;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new InputError(`invalid arguments for command ${command}: ${reason}`);
  }
  if (values["help"] === true) return { kind: "help", topic: command };
  return { kind: "command", command, values };
}
