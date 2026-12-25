import { symlinkSync } from "node:fs";
import { join } from "node:path";

// Symbolic links in a copy of the source-selection fixture, shared by the fast tests (test/project-read.test.ts)
// and the slow comparison with the SDK compiler (test/sdk/sources.sdk.ts). Each leads to an existing target unless
// its name says otherwise. The rules they pin are described by expandSourcePath in src/jungle-adapter.ts.
export const SOURCE_LINKS: readonly { readonly path: string; readonly target: string }[] = [
  // A link to a directory whose name has no .mc: directory scanning skips it; an entry and a pattern path go through it.
  { path: "source/linked", target: "../shared" },
  // A link to a .mc file: the compiler reads shared/Linked.mc.
  { path: "source/LinkedFile.mc", target: "../shared/Linked.mc" },
  // A name without .mc: directory scanning skips it; an entry leads to shared/Extra.mc.
  { path: "source/Alias.txt", target: "../shared/Extra.mc" },
  // A target without .mc: the compiler reads it neither in a directory nor as an entry.
  { path: "source/Data.mc", target: "../shared/data.txt" },
  // A link to a directory with a .mc name in a subdirectory: the compiler scans more/.
  { path: "source/sub/More.mc", target: "../../more" },
  // A dangling link and a link to itself: they yield nothing.
  { path: "source/Dangling.mc", target: "../missing/Missing.mc" },
  { path: "source/Self.mc", target: "Self.mc" },
];

export function addSourceLinks(project: string): void {
  for (const link of SOURCE_LINKS) symlinkSync(link.target, join(project, link.path));
}
