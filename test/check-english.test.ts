import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { EXCEPTIONS, findPolish } from "../scripts/check-english.ts";
import { projectDir, REPO_ROOT } from "./helpers/cli.ts";

const WORD = "za\u017c\u00f3\u0142\u0107";

describe("check:english", () => {
  it("finds no Polish letters in src/, scripts/ and test/**/*.ts", () => {
    assert.deepEqual(findPolish(REPO_ROOT, EXCEPTIONS), []);
  });

  it("reports a Polish letter outside the listed exceptions and an exception that matches nothing", (t) => {
    const root = projectDir(t);
    for (const dir of ["src", "scripts", "test/deep"]) mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, "src", "a.ts"), `const kept = "${WORD}";\nconst found = "${WORD} two";\n`);
    writeFileSync(join(root, "test", "deep", "b.ts"), `// ${WORD}\n`);
    writeFileSync(join(root, "test", "deep", "c.mc"), `// ${WORD}\n`);

    const findings = findPolish(root, [
      { file: "src/a.ts", text: `kept = "${WORD}"` },
      { file: "src/a.ts", text: "gone" },
    ]);

    assert.deepEqual(findings, [
      { file: "src/a.ts", line: 2, text: `const found = "${WORD} two";` },
      { file: "test/deep/b.ts", line: 1, text: `// ${WORD}` },
      { file: "src/a.ts", line: 0, text: "unused exception: gone" },
    ]);
  });
});
