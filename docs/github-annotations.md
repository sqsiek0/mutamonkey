# Mutant annotations in GitHub Actions

Call the [workflow](../.github/workflows/mutant-annotations.yml) from a `pull_request` workflow that already has a report for the commit at `github.event.pull_request.head.sha`. The workflow uses the [GitHub.com job context](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#job-context). GitHub Enterprise Server does not provide the required `job.workflow_repository` and `job.workflow_sha` fields. The workflow requires only `contents: read`. It uses Node.js and Git. It does not run the SDK, add comments, or set a score threshold.

## Pass the report from the same run

In the `mutations` job, check out code using `ref: ${{ github.event.pull_request.head.sha }}`. The default PR checkout may point to a test merge. Save the SHA **when the report is created** in the run directory. Keep this file with the report if you move it between machines.

```bash
git rev-parse HEAD > "$RUN_DIR/head.sha"
```

After preparing the report, copy regular files into an empty directory and upload it as an artifact. Use a runner with `rsync`. The `--no-links` option skips symlinks, including symlinks to the project root. Destination files are already at the paths in the manifest. Set `RUN_DIR` in the job environment to the specific run directory. The artifact contains project code and resources. Share it only where recipients are allowed to read those files.

```yaml
- name: Stage mutation report
  shell: bash
  run: |
    stage=$(mktemp -d)
    cp "$RUN_DIR/head.sha" "$RUN_DIR/report.json" "$stage/"
    rsync -r --no-links "$RUN_DIR/input/" "$stage/input/"
    echo "MUTATION_ARTIFACT=$stage" >> "$GITHUB_ENV"
- uses: actions/upload-artifact@v7
  with:
    name: mutamonkey-${{ github.event.pull_request.head.sha }}
    path: ${{ env.MUTATION_ARTIFACT }}
    include-hidden-files: true
    if-no-files-found: error
    retention-days: 1
```

Add the following job under `jobs`. In another repository, replace `<SHA>` with the full SHA of the mutamonkey version containing this workflow. For a private mutamonkey repository, allow the project repository to call the workflow in its Actions settings. The tool checkout then requires a separate `MUTAMONKEY_READ_TOKEN` secret with permission to read contents only from the mutamonkey repository. Use it only in trusted runs. A fork PR without access to the secret cannot check out the private tool.

In mutamonkey itself, use `uses: ./.github/workflows/mutant-annotations.yml` and omit `secrets`.

```yaml
annotations:
  needs: mutations
  permissions:
    contents: read
  uses: sqsiek0/mutamonkey/.github/workflows/mutant-annotations.yml@<SHA>
  secrets:
    tool-read-token: ${{ secrets.MUTAMONKEY_READ_TOKEN }}
  with:
    project-prefix: apps/watch
```

Omit `with` if the project is at the repository root. For a subdirectory, provide its path from the root using `/` separators, with no trailing slash and no `.` or `..` segments. One run handles one report. The calling job determines how the report is produced. The mutamonkey repository does not automatically generate one for every PR.

## Read the result

For each mutant in state `Survived` on an added line, GitHub shows the operator change and the first 12 characters of the ID. The full ID remains in `report.json` and in the `--format json` output. GitHub may limit the number of annotations shown. This example from the CLI test is for line 5 in `source/GoalBoundary.mc`.

```text
::warning file=source/GoalBoundary.mc,line=5::Tests didn't detect >= → >%0AMutant: daf01e5fb970
```

If an expression spans multiple lines, `annotate` adds an annotation when the diff adds the expression's first line. `lineText` contains that line. The tool compares the entire `change.before` with the input image, including lines outside the portion shown in the diff.

You can recreate the full result locally in the project repository after extracting the artifact into `report/`.

```bash
git diff --full-index "$BASE_SHA...$HEAD_SHA" -- > changes.diff
mutamonkey annotate --report report/report.json --diff changes.diff --format github --project-prefix apps/watch
```

No matches produces the message `No surviving mutants on changed lines.` A missing artifact, version mismatch, binary diff of a `.mc` source file, unresolved mutant on a changed line, or tool error produces an unavailable-result notice. The job has `continue-on-error: true`. It does not change the rules for the `mutations` job.

If an error occurs, check the `Annotate the pull request` step log. The workflow compares the files listed in the manifest's `files` and `buildSupport` with Git objects in the PR commit. Generated files outside Git, line-ending changes, and resources fetched through Git LFS may prevent it from confirming consistency. The report producer is responsible for completeness of the input image and correctness of the test results.
