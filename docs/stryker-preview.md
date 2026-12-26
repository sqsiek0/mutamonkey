# Local export of Stryker states and badge

From the repository directory, run the script with Node.js 24.14.1 or later. Provide a saved mutamonkey [`report.json`](report.md) and an existing parent directory for previews.

```sh
preview=$(node scripts/stryker-export.ts /path/to/run/report.json /path/to/previews)
```

After the command succeeds, open `"$preview/mutation-score.svg"` in a browser. The `"$preview/stryker-states.json"` file contains mutant IDs and their state mapping. It also contains run completeness and the mutamonkey score. Both files are generated from the same report. Each subsequent invocation creates a new directory, and the contents of both files are identical for the same input.

| Report result | Badge text |
| --- | --- |
| Complete, with a calculable score | Percentage from the report, displayed with mutamonkey precision |
| Complete, with a zero score denominator | `N/A` |
| Partial | `Incomplete` |
| Invalid | `Invalid` |

For a partial result, the JSON marks any percentage as `binding: false`. `Inconclusive` and `NotRun(limit)` are placed in `omitted` with their original states because Stryker has no corresponding states. For an invalid run, the `mapped` and `omitted` lists are empty. If the input is corrupt or the score does not agree with the mutant states, the script exits with code 1 and does not print a new directory path. Use the path from the current successful invocation.

## Optional publication

The script writes files locally and works without a network connection. The export maps states for a future integration. The Stryker dashboard needs a separate adapter for its format, which may require full file text, paths, and change contents. Do not upload the input report or run directory. They may contain code, test names, and diagnostic data.

If the owner decides to publish, first identify the recipients and check the contents of the file to be shared. The SVG alone reveals the score or run state, while the JSON also reveals individual mutant IDs and states. Publication to an external dashboard and configuration of its credentials require a separate owner decision.
