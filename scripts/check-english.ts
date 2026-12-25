import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The tool speaks English only: `npm run check:english` fails on any Polish letter in src/, scripts/ and test/**/*.ts.
// It catches letters with diacritics, not Polish words spelled without them.

// Written as escapes so that this file passes its own check.
const POLISH_LETTER = /[\u0105\u0119\u0142\u0144\u015b\u017a\u017c\u00f3\u0107\u0104\u0118\u0141\u0143\u015a\u0179\u017b\u00d3\u0106]/;
const SCANNED_DIRS: readonly string[] = ["src", "scripts", "test"];

// An exact substring of one file that may keep Polish letters: text read from a file outside the translated scope,
// or input that deliberately exercises Unicode handling. An entry that matches nothing fails the check.
export type Exception = { readonly file: string; readonly text: string };

export const EXCEPTIONS: readonly Exception[] = [
  // The sentence the timeouts test looks up in docs/validation.md, which stays in Polish.
  { file: "test/timeouts.test.ts", text: "Domy\u015blne limity czasu to budowanie" },
];

export type Finding = { readonly file: string; readonly line: number; readonly text: string };

export function findPolish(root: string, exceptions: readonly Exception[]): readonly Finding[] {
  const used = new Set<Exception>();
  const findings: Finding[] = [];
  for (const file of typeScriptFiles(root)) {
    const own = exceptions.filter((exception) => exception.file === file);
    for (const [index, text] of readFileSync(join(root, file), "utf8").split("\n").entries()) {
      let rest = text;
      for (const exception of own) {
        if (!rest.includes(exception.text)) continue;
        used.add(exception);
        rest = rest.replaceAll(exception.text, "");
      }
      if (POLISH_LETTER.test(rest)) findings.push({ file, line: index + 1, text });
    }
  }
  const stale = exceptions.filter((exception) => !used.has(exception));
  return [...findings, ...stale.map(({ file, text }) => ({ file, line: 0, text: `unused exception: ${text}` }))];
}

function typeScriptFiles(root: string): readonly string[] {
  return SCANNED_DIRS.flatMap((dir) =>
    readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
      .filter((path) => path.endsWith(".ts"))
      .map((path) => `${dir}/${path}`),
  ).toSorted();
}

if (import.meta.main) {
  const findings = findPolish(resolve(dirname(fileURLToPath(import.meta.url)), ".."), EXCEPTIONS);
  for (const { file, line, text } of findings) process.stdout.write(`${file}:${line}: ${text.trim()}\n`);
  process.stdout.write(`check:english: ${findings.length} finding(s)\n`);
  process.exitCode = findings.length === 0 ? 0 : 1;
}
