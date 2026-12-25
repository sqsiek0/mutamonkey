#!/usr/bin/env bash
set -euo pipefail

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

project=$1
report=$2
cli="$(dirname "$0")/../dist/cli.js"
prefix=${PROJECT_PREFIX:-}
set --
if [[ -n "$prefix" ]]; then
  [[ "$prefix" != /* && "$prefix" != */ && "$prefix" != *\\* && "/$prefix/" != *//* &&
     "/$prefix/" != */./* && "/$prefix/" != */../* ]] || fail "Invalid project-prefix. Use a canonical relative directory."
  set -- --project-prefix "$prefix"
fi

[[ $(git -C "$project" rev-parse HEAD) == "${HEAD_SHA:?}" ]] || fail "Project checkout does not match the PR head."
[[ $(cat "$report/head.sha") == "$HEAD_SHA" ]] || fail "Artifact head.sha does not match the PR head."

node --input-type=module - "$report" "$project" "$prefix" "$cli" <<'JS'
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [report, project, prefix, cli] = process.argv.slice(2);
const { readAnnotatedReport } = await import(new URL("./annotate/read-report.js", pathToFileURL(cli)));
const { inputFiles } = await readAnnotatedReport(join(report, "report.json"));
for (const [file, input] of inputFiles) {
  const path = prefix ? prefix + "/" + file : file;
  const oid = execFileSync("git", ["-C", project, "rev-parse", "--verify", "HEAD:" + path], { encoding: "utf8" });
  if (oid.trim() !== input.gitBlobSha1) throw new Error("Report input differs from PR head: " + path);
}
JS

diff=$(mktemp)
trap 'rm -f "$diff"' EXIT
git -C "$project" diff --no-ext-diff --no-textconv --full-index --no-color --src-prefix=a/ --dst-prefix=b/ \
  "${BASE_SHA:?}...$HEAD_SHA" -- > "$diff"
node "$cli" annotate --report "$report/report.json" --diff "$diff" --format github "$@"
