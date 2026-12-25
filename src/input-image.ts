import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";

export const INPUT_DIR = "input";
export const MANIFEST_FILE = "manifest.json";
const MANIFEST_VERSION = 1;

export type ManifestEntry = {
  // Relative to the project root, with `/` as the separator. The copy in input/ lies under the same path.
  readonly path: string;
  // SHA-256 of the original bytes, without line ending normalization.
  readonly sha256: string;
  readonly size: number;
};

export type InputManifest = {
  readonly manifestVersion: typeof MANIFEST_VERSION;
  // Monkey C sources active in the build.
  readonly files: readonly ManifestEntry[];
  // Other files needed to build the program from the image (Jungle, manifest, resources).
  readonly buildSupport: readonly ManifestEntry[];
  // Project symbolic links through which the build reaches files. The image and the attempt workspace have them under
  // the same paths, as links relative to the target.
  readonly links: readonly ImageLink[];
  // Directories needed by build paths but absent from the parents of copied files and links.
  readonly directories?: readonly string[];
};

// Both paths relative to the project root, with `/` as the separator. `target` is the real path the link leads to.
export type ImageLink = { readonly path: string; readonly target: string };

// Marker written into every new run directory before any input copy, so source-check recognizes mutamonkey's own run
// directories by identity rather than name.
export const RUN_DIR_MARKER = ".mutamonkey-run";

export async function createRunDir(out: string, now: Date): Promise<string> {
  const stamp = now.toISOString().replace(/\.\d+Z$/, "Z").replaceAll(/[-:]/g, "");
  const runDir = join(out, `${stamp}-${randomBytes(3).toString("hex")}`);
  await mkdir(out, { recursive: true });
  await mkdir(runDir);
  await writeFile(join(runDir, RUN_DIR_MARKER), "", { flag: "wx" });
  return runDir;
}

// Copies project files to <runDir>/input/. The hash is computed from the same bytes that are written.
// The manifest is written last, so its presence means the image is complete.
export async function writeInputImage(
  projectRoot: string,
  runDir: string,
  image: {
    readonly sources: readonly string[];
    readonly buildSupport: readonly string[];
    readonly links: readonly ImageLink[];
    readonly directories: readonly string[];
  },
): Promise<InputManifest> {
  const inputDir = join(runDir, INPUT_DIR);
  const manifest: InputManifest = {
    manifestVersion: MANIFEST_VERSION,
    files: await copyFiles(projectRoot, inputDir, image.sources),
    buildSupport: await copyFiles(projectRoot, inputDir, image.buildSupport),
    links: image.links,
    ...(image.directories.length === 0 ? {} : { directories: image.directories }),
  };
  await createImagePaths(inputDir, manifest);
  await writeFile(join(inputDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
  return manifest;
}

async function copyFiles(projectRoot: string, inputDir: string, paths: readonly string[]): Promise<ManifestEntry[]> {
  const entries: ManifestEntry[] = [];
  for (const path of paths) {
    const bytes = await readFile(join(projectRoot, path));
    const target = join(inputDir, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes, { flag: "wx" });
    entries.push({ path, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.byteLength });
  }
  return entries;
}

// Recreates links in directory `dir` (input image or attempt workspace) as relative links.
export async function createImagePaths(dir: string, image: Pick<InputManifest, "directories" | "links">): Promise<void> {
  for (const directory of image.directories ?? []) {
    await mkdir(join(dir, directory), { recursive: true });
  }
  for (const link of image.links) {
    const path = join(dir, link.path);
    await mkdir(dirname(path), { recursive: true });
    await symlink(posix.relative(posix.dirname(link.path), link.target) || ".", path);
  }
}
