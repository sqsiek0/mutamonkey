import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { CatalogueRule } from "../../src/mutation/catalogue.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DOCS_CATALOGUE = join(REPO_ROOT, "docs", "research", "wayfinder", "c5-catalogue", "catalogue-v1.json");

// The catalogue file in docs/research is the source of truth for the rules in the code; the test reads it explicitly.
export function docsRules(): readonly CatalogueRule[] {
  const catalogue = JSON.parse(readFileSync(DOCS_CATALOGUE, "utf8")) as {
    groups: readonly { id: string; mutations: readonly { id: string; before: string; after: string }[] }[];
  };
  return catalogue.groups.flatMap((group) =>
    group.mutations.map((mutation) => ({
      operator: mutation.id,
      group: group.id,
      original: mutation.before,
      replacement: mutation.after,
    })),
  );
}
