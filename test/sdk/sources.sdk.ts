import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { PlannedMutant } from "../../src/mutation/selection.ts";
import type { MutationPlan } from "../../src/plan.ts";
import type { Verdict } from "../../src/run/classify.ts";
import { projectDir, runCli, type CliResult } from "../helpers/cli.ts";
import { readJson, runDirOf, runRecord } from "../helpers/fake-run.ts";
import { JUNGLE_RESOLVER_CASES, jungleResolverProject } from "../helpers/jungle-resolver-cases.ts";
import { installedSdk } from "../helpers/real-sdk.ts";
import { brokenBuild, mcFiles, sdkSourceFiles, type SdkBuildRequest } from "../helpers/sdk-sources.ts";
import { developerKey, isSimulatorOrClient, leftovers, processes } from "../helpers/sdk-processes.ts";
import { addSourceLinks } from "../helpers/source-links.ts";

// Slow test on the real SDK (`npm run test:sdk`): the tool's list of active files equals the list of sources the compiler
// accepts in the build. The comparison method and its two independent observations are described in
// test/helpers/sdk-sources.ts. The source-selection fixture has in source hidden files, dot-named files, a file with the
// .MC extension and a syntax error (proof the compiler does not read it) and symbolic links created by the test
// (test/helpers/source-links.ts): to a file, to a directory with and without a .mc name, dangling and self-referencing.
const DEVICE = "venu441mm";
const OTHER_DEVICE = "venu3s";
const sdk = process.platform === "darwin" ? installedSdk(DEVICE) : null;

type Scenario = {
  readonly name: string;
  readonly device: string;
  // null: the fixture's monkey.jungle, with directories, annotations and a per-device sourcePath override.
  readonly jungle: readonly string[] | null;
};

const MANIFEST_ONLY = ["project.manifest = manifest.xml"];
const SCENARIOS: readonly Scenario[] = [
  { name: "directories, annotations and device overrides", device: DEVICE, jungle: null },
  { name: "directories, annotations and device overrides", device: OTHER_DEVICE, jungle: null },
  { name: "Jungle without sourcePath", device: DEVICE, jungle: MANIFEST_ONLY },
  { name: "* pattern", device: DEVICE, jungle: [...MANIFEST_ONLY, "base.sourcePath = source/*.mc;tests"] },
  { name: "single file and link entries", device: DEVICE, jungle: [...MANIFEST_ONLY, "base.sourcePath = source/SourceSelectionApp.mc;source/UPPER.MC;source/LinkedFile.mc;source/linked;source/notes.txt;source/Plain.mc;source/.Dot.mc;source/Alias.txt;source/Data.mc;source/Dangling.mc;source/Self.mc;tests"] },
  { name: "entries through a directory link", device: DEVICE, jungle: [...MANIFEST_ONLY, "base.sourcePath = source/SourceSelectionApp.mc;source/Plain.mc;source/linked/Linked.mc;tests"] },
  { name: "a file link entry", device: DEVICE, jungle: [...MANIFEST_ONLY, "base.sourcePath = source/SourceSelectionApp.mc;source/Plain.mc;source/LinkedFile.mc;tests"] },
  { name: "a pattern matching a link name", device: DEVICE, jungle: [...MANIFEST_ONLY, "base.sourcePath = source/SourceSelectionApp.mc;source/Plain.mc;source/*File.mc;tests"] },
  { name: "* pattern through a directory link", device: DEVICE, jungle: [...MANIFEST_ONLY, "base.sourcePath = source/SourceSelectionApp.mc;source/Plain.mc;source/linked/*.mc;tests"] },
  { name: "** pattern through a directory link", device: DEVICE, jungle: [...MANIFEST_ONLY, "base.sourcePath = source/SourceSelectionApp.mc;source/Plain.mc;source/linked/**.mc;tests"] },
  { name: "entering a directory again through a link", device: DEVICE, jungle: [...MANIFEST_ONLY, "base.sourcePath = more;shared;source;tests"] },
  { name: "*suffix and **suffix patterns", device: DEVICE, jungle: [...MANIFEST_ONLY, "base.sourcePath = source/*App.mc;source/**Nested.mc;source/Plain.mc;tests"] },
  { name: "** pattern", device: DEVICE, jungle: [...MANIFEST_ONLY, "base.sourcePath = source/**.mc;tests"] },
  { name: "** pattern from the root", device: DEVICE, jungle: [...MANIFEST_ONLY, "base.sourcePath = .\\**.mc"] },
  { name: "letter case in the Jungle differs from disk", device: DEVICE, jungle: [...MANIFEST_ONLY, "base.sourcePath = SOURCE;Tests"] },
  {
    name: "comments with * and several devices",
    device: DEVICE,
    jungle: [
      ...MANIFEST_ONLY,
      "#srcs=source/*/*.mc",
      "  # base.sourcePath = *.mc",
      "base.excludeAnnotations = boring",
      "venu3s.sourcePath = $(base.sourcePath);rect",
      "venu441mm.sourcePath = $(base.sourcePath);alt",
      "base.sourcePath = source;../shared;tests # every *.mc",
    ],
  },
];

// A build of the plan's input image (`<runDir>/input`) must read the same files as the project build. The compiler's list
// for the image is relative to input/, so it compares directly with the project list.
function assertImageBuildsSameFiles(planned: CliResult, projectSources: readonly string[], request: SdkBuildRequest, workDir: string, label: string): void {
  const image = sdkSourceFiles(join((JSON.parse(planned.stdout) as MutationPlan).runDir, "input"), request, workDir);
  assert.equal(image.exitCode, 0, `${label}: the input image does not build on the SDK:\n${image.output}`);
  assert.ok(image.sources !== null, `${label}: the input image compiler debug log has no source list:\n${image.output}`);
  assert.deepEqual(image.sources.toSorted(), projectSources.toSorted(), `${label}: the input image build reads other files than the project build`);
}

// A copy of the fixture with the symbolic links from test/helpers/source-links.ts.
function selection(t: TestContext): string {
  const project = projectDir(t, "source-selection");
  addSourceLinks(project);
  return project;
}

it("#101 Jungle resolver and input replay", {
  skip: sdk === null && process.env["MUTAMONKEY_REQUIRE_SDK"] !== "1" ? `no local SDK with device ${DEVICE} on macOS` : false,
  timeout: 600_000,
}, async (t) => {
  assert.ok(sdk !== null, `install the SDK and the ${DEVICE} device before running the #101 gate`);
  const request: SdkBuildRequest = { sdk, key: developerKey(projectDir(t)), device: DEVICE, typeCheckLevel: 3, optimization: 0 };
  for (const scenario of JUNGLE_RESOLVER_CASES) {
    await t.test(scenario.name, (sub) => {
      const project = jungleResolverProject(sub, scenario);
      const build = sdkSourceFiles(project, request, projectDir(sub));
      assert.equal(build.exitCode, 0, build.output);
      assert.ok(build.sources !== null, `the project compiler debug log has no source list:\n${build.output}`);
      const planned = runCli(["plan", "--json", "--sdk", request.sdk, "--device", DEVICE, "--out", projectDir(sub)], { cwd: project });
      if (scenario.refuses) {
        assert.ok(build.sources.includes(scenario.compilerReads), JSON.stringify(build.sources));
        assert.equal(planned.code, 4, planned.stdout);
        assert.match(planned.stderr, /goes outside the project directory .*input image cannot recreate it/);
        return;
      }

      assert.equal(planned.code, 0, planned.stderr);
      const expected = scenario.files.toSorted();
      assert.deepEqual(build.sources.toSorted(), expected);
      assert.deepEqual((JSON.parse(planned.stdout) as MutationPlan).files.map((file) => file.path), expected);
      assertImageBuildsSameFiles(planned, build.sources, request, projectDir(sub), scenario.name);
    });
  }
});

describe("list of active files versus the SDK build", { skip: sdk === null ? `no local SDK with device ${DEVICE} on macOS` : false }, () => {
  it("for every Jungle configuration the tool lists exactly the files the SDK compiles", { timeout: 1_800_000 }, (t) => {
    const sdkDir = sdk ?? "";
    const project = selection(t);
    const key = developerKey(projectDir(t));
    const request = (device: string): SdkBuildRequest => ({ sdk: sdkDir, key, device, typeCheckLevel: 3, optimization: 0 });
    const hasDevice = (device: string): boolean => existsSync(join(sdkDir, "..", "..", "Devices", device));

    for (const scenario of SCENARIOS) {
      const label = `${scenario.name} (${scenario.device})`;
      if (!hasDevice(scenario.device)) {
        t.diagnostic(`skipping ${label}: no device definition in the SDK installation`);
        continue;
      }
      if (scenario.jungle !== null) writeFileSync(join(project, "monkey.jungle"), `${scenario.jungle.join("\n")}\n`);

      // --out outside the project: the run directory must not enter the source list of a Jungle without sourcePath.
      const planned = runCli(["plan", "--json", "--sdk", sdkDir, "--device", scenario.device, "--out", projectDir(t)], { cwd: project });
      assert.equal(planned.code, 0, `${label}: ${planned.stderr}`);
      const ours = (JSON.parse(planned.stdout) as MutationPlan).files.map((file) => file.path).toSorted();

      const build = sdkSourceFiles(project, request(scenario.device), projectDir(t));
      assert.equal(build.exitCode, 0, `${label}: the fixture does not build on the SDK:\n${build.output}`);
      assert.ok(build.sources !== null, `${label}: the compiler debug log has no source list:\n${build.output}`);
      assert.deepEqual(ours, build.sources.toSorted(), `${label}: the tool's list differs from the compiler's list`);
      assertImageBuildsSameFiles(planned, build.sources, request(scenario.device), projectDir(t), label);
      t.diagnostic(`${label}: ${ours.length} files matching the compiler, also in the input image build`);

      for (const file of mcFiles(project)) {
        const probe = brokenBuild(project, file, request(scenario.device), projectDir(t));
        const expected = ours.includes(file);
        assert.equal(
          probe.failed,
          expected,
          `${label}: a syntax error in ${file} ${expected ? "did not stop the build although the compiler lists the file" : "stopped the build although the file is not listed"}:\n${probe.output}`,
        );
        if (expected) assert.ok(probe.mentioned, `${label}: the diagnostics do not point to the broken file ${file}:\n${probe.output}`);
      }
    }
  });

  it("the compiler skips declarations annotated with excludeAnnotations, and the plan creates no mutants in them", { timeout: 300_000 }, (t) => {
    const sdkDir = sdk ?? "";
    const project = selection(t);
    const key = developerKey(projectDir(t));
    const request: SdkBuildRequest = { sdk: sdkDir, key, device: DEVICE, typeCheckLevel: 3, optimization: 0 };
    // The fixture's monkey.jungle has base.excludeAnnotations = boring. A file referencing (:boring) declarations:
    // a class, a method, a constant and a module.
    const probe = join(project, "source", "ExcludedProbe.mc");
    writeFileSync(probe, PROBE.replace("@BODY@", "return new MixedAnnotations().kept(1, 2);"));
    const control = sdkSourceFiles(project, request, projectDir(t));

    assert.equal(control.exitCode, 0, `a reference to a declaration without the annotation must build:\n${control.output}`);
    writeFileSync(probe, PROBE.replace("@BODY@", "return new BoringClass().compare(1, 2) && new MixedAnnotations().boringMethod(1, 2) && MixedAnnotations.limit && Vendored.atLeast(1, 2);"));
    const excluded = sdkSourceFiles(project, request, projectDir(t));
    assert.notEqual(excluded.exitCode, 0, "references to skipped declarations must break the build");
    for (const symbol of ["BoringClass", "boringMethod", "limit", "Vendored"]) {
      assert.match(excluded.output, new RegExp(`Undefined symbol ':${symbol}' detected`));
    }
    // A file with skipped declarations is compiled: it is listed, only those declarations do not enter the program.
    assert.ok(excluded.sources !== null, excluded.output);
    for (const path of ["source/vendor/DeviceSpecific.mc", "source/vendor/Vendored.mc"]) assert.ok(excluded.sources.includes(path), path);
    rmSync(probe);

    const planned = runCli(["plan", "--json", "--sdk", sdkDir, "--device", DEVICE, "--out", projectDir(t)], { cwd: project });
    assert.equal(planned.code, 0, planned.stderr);
    const mutants = (JSON.parse(planned.stdout) as MutationPlan).mutants;
    const sites = (path: string): readonly string[] =>
      mutants
        .filter((mutant) => mutant.edit.path === path)
        .map((mutant) => `${mutant.location.line}:${mutant.edit.original} → ${mutant.edit.replacement}`)
        .toSorted();

    assert.deepEqual(sites("source/vendor/Vendored.mc"), [], "the whole Vendored module has the boring annotation");
    // Only kept stays in DeviceSpecific.mc: BoringClass, boringMethod and limit have the boring annotation.
    assert.deepEqual(sites("source/vendor/DeviceSpecific.mc"), ["21:!= → =="]);
    assert.deepEqual(sites("source/vendor/Generated.mc"), ["5:>= → <", "5:>= → >"]);
  });

  it("the compiler does not apply <build><exclude> from resources and rejects sourceExcludes with a syntax error", { timeout: 300_000 }, (t) => {
    const sdkDir = sdk ?? "";
    const project = selection(t);
    const key = developerKey(projectDir(t));
    const request: SdkBuildRequest = { sdk: sdkDir, key, device: DEVICE, typeCheckLevel: 3, optimization: 0 };
    const plan = (): CliResult => runCli(["plan", "--json", "--sdk", sdkDir, "--device", DEVICE, "--out", projectDir(t)], { cwd: project });

    // <build><exclude file> and <build><exclude dir annotation>: a file with a syntax error still breaks the build, and a
    // declaration annotated per resources/build.xml still enters the program (a reference to it compiles).
    writeFileSync(
      join(project, "resources", "build.xml"),
      '<resources>\n  <build>\n    <exclude file="../source/Plain.mc"/>\n    <exclude dir="../source/vendor" annotation="vendored"/>\n  </build>\n</resources>\n',
    );
    writeFileSync(join(project, "source", "vendor", "Lent.mc"), "using Toybox.Lang;\n\n(:vendored)\nmodule Lent {\n    function atLeast(a as Lang.Number, b as Lang.Number) as Lang.Boolean {\n        return a >= b;\n    }\n}\n");
    writeFileSync(join(project, "source", "LentProbe.mc"), PROBE.replace("@BODY@", "return Lent.atLeast(1, 2);").replace("ExcludedProbe", "LentProbe"));
    const resources = sdkSourceFiles(project, request, projectDir(t));
    assert.equal(resources.exitCode, 0, `a reference to a declaration annotated per build.xml must build:\n${resources.output}`);
    assert.ok(resources.sources?.includes("source/Plain.mc"), "the file from <exclude file> is on the compiler's list");
    assert.ok(resources.sources?.includes("source/vendor/Lent.mc"));
    assert.equal(brokenBuild(project, "source/Plain.mc", request, projectDir(t)).failed, true, "a syntax error in the <exclude file> file breaks the build");
    const planned = plan();
    assert.equal(planned.code, 0, planned.stderr);
    const read = JSON.parse(planned.stdout) as MutationPlan;
    assert.deepEqual(read.excludeAnnotations, ["boring"]);
    assert.ok(read.files.some((file) => file.path === "source/Plain.mc" && file.role === "mutable"));
    assert.ok(read.mutants.some((mutant) => mutant.edit.path === "source/vendor/Lent.mc"));
    rmSync(join(project, "resources", "build.xml"));
    rmSync(join(project, "source", "LentProbe.mc"));
    rmSync(join(project, "source", "vendor", "Lent.mc"));

    writeFileSync(join(project, "monkey.jungle"), "project.manifest = manifest.xml\nbase.sourcePath = source;tests\nbase.sourceExcludes = source/Plain.mc\n");
    const excludes = sdkSourceFiles(project, request, projectDir(t));
    assert.notEqual(excludes.exitCode, 0, "the compiler must reject the sourceExcludes property");
    t.diagnostic(`compiler on sourceExcludes: ${excludes.output.trim().split("\n").slice(0, 3).join(" | ")}`);
    const refused = plan();
    assert.equal(refused.code, 4);
    assert.match(refused.stderr, /sourceExcludes/);
  });

  it("a link to a directory that contains it: the compiler aborts the build, and the plan ends with code 4", { timeout: 300_000 }, (t) => {
    const sdkDir = sdk ?? "";
    // Without the shared links: with a loop the compiler also tries to read the dangling link and fails on it first.
    const project = projectDir(t, "source-selection");
    const request: SdkBuildRequest = { sdk: sdkDir, key: developerKey(projectDir(t)), device: DEVICE, typeCheckLevel: 3, optimization: 0 };
    symlinkSync(".", join(project, "source", "Loop.mc"));

    const build = sdkSourceFiles(project, request, projectDir(t));
    assert.notEqual(build.exitCode, 0);
    assert.match(build.output, /source\/Loop\.mc \(Is a directory\)/);
    const planned = runCli(["plan", "--json", "--sdk", sdkDir, "--device", DEVICE, "--out", projectDir(t)], { cwd: project });
    assert.equal(planned.code, 4);
    assert.match(planned.stderr, /symbolic link source\/Loop\.mc leads to a directory that contains it/);

    // A link to an intermediate ancestor, not the direct parent.
    rmSync(join(project, "source", "Loop.mc"));
    mkdirSync(join(project, "source", "a", "b"), { recursive: true });
    symlinkSync("../..", join(project, "source", "a", "b", "Up.mc"));
    const deeper = sdkSourceFiles(project, request, projectDir(t));
    assert.notEqual(deeper.exitCode, 0);
    assert.match(deeper.output, /source\/a\/b\/Up\.mc \(Is a directory\)/);
    const refused = runCli(["plan", "--json", "--sdk", sdkDir, "--device", DEVICE, "--out", projectDir(t)], { cwd: project });
    assert.equal(refused.code, 4);
    assert.match(refused.stderr, /symbolic link source\/a\/b\/Up\.mc leads to a directory that contains it/);
  });

  it("the input image builds the same files as the project: a link shared by sources and resources, to the root, nested .mc directories", { timeout: 900_000 }, (t) => {
    const sdkDir = sdk ?? "";
    const request: SdkBuildRequest = { sdk: sdkDir, key: developerKey(projectDir(t)), device: DEVICE, typeCheckLevel: 3, optimization: 0 };
    // Each layout on its own fixture copy, without the shared links (B2 turns shared into a link).
    const layouts: readonly { readonly name: string; readonly setup: (project: string) => void; readonly jungle: readonly string[] }[] = [
      { name: "a directory link as an entry in sourcePath and resourcePath", setup: sharedLib, jungle: ["base.sourcePath = source;tests;shared", "base.resourcePath = resources;shared/resources"] },
      { name: "a directory link in a pattern and in resourcePath", setup: sharedLib, jungle: ["base.sourcePath = source;tests;shared/*.mc", "base.resourcePath = resources;shared/resources"] },
      { name: "a resource directory through a link, sources without it", setup: sharedLib, jungle: ["base.sourcePath = source;tests", "base.resourcePath = resources;shared/resources"] },
      {
        name: "a link to a subdirectory with code and resources",
        setup: (project) => {
          mkdirSync(join(project, "lib", "common"), { recursive: true });
          writeFileSync(join(project, "lib", "common", "Common.mc"), "module Common {}\n");
          writeFileSync(join(project, "lib", "common", "common.xml"), '<strings><string id="C">c</string></strings>\n');
          symlinkSync("lib/common", join(project, "common"));
        },
        jungle: ["base.sourcePath = source;tests;common", "base.resourcePath = resources;common"],
      },
      {
        name: "links to the project root",
        setup: (project) => {
          symlinkSync(".", join(project, "rootlink"));
          mkdirSync(join(project, "deep"));
          symlinkSync("..", join(project, "deep", "up"));
        },
        jungle: ["base.sourcePath = source;rootlink/shared/*.mc;deep/up/alt;tests"],
      },
      {
        name: "a directory outside the project without sources",
        setup: (project) => {
          const outside = projectDir(t);
          writeFileSync(join(outside, "notes.txt"), "no code\n");
          symlinkSync(outside, join(project, "source", "ext.mc"));
          symlinkSync(outside, join(project, "ext"));
        },
        jungle: ["base.sourcePath = source;ext;tests"],
      },
      {
        name: "nested directories named .mc",
        setup: (project) => {
          const deep = join(project, "source", "n0.mc", "n1.mc", "n2.mc", "n3.mc");
          mkdirSync(deep, { recursive: true });
          writeFileSync(join(deep, "Deep.mc"), "module Deep {}\n");
          writeFileSync(join(project, "source", "n0.mc", "n1.mc", "Mid.mc"), "module Mid {}\n");
        },
        jungle: ["base.sourcePath = source;tests"],
      },
    ];
    for (const layout of layouts) {
      const project = projectDir(t, "source-selection");
      layout.setup(project);
      writeFileSync(join(project, "monkey.jungle"), `${[...MANIFEST_ONLY, ...layout.jungle].join("\n")}\n`);
      const planned = runCli(["plan", "--json", "--sdk", sdkDir, "--device", DEVICE, "--out", projectDir(t)], { cwd: project });
      assert.equal(planned.code, 0, `${layout.name}: ${planned.stderr}`);
      const build = sdkSourceFiles(project, request, projectDir(t));
      assert.equal(build.exitCode, 0, `${layout.name}: the project does not build on the SDK:\n${build.output}`);
      assert.ok(build.sources !== null, build.output);
      const ours = (JSON.parse(planned.stdout) as MutationPlan).files.map((file) => file.path).toSorted();
      assert.deepEqual(ours, build.sources.toSorted(), `${layout.name}: the tool's list differs from the compiler's list`);
      assertImageBuildsSameFiles(planned, build.sources, request, projectDir(t), layout.name);
      t.diagnostic(`${layout.name}: ${ours.length} files, the image build matches the project build`);
    }
  });

  it("a project entry reached through a directory outside the project: the compiler reads it, and the plan ends with code 4", { timeout: 300_000 }, (t) => {
    const sdkDir = sdk ?? "";
    const request: SdkBuildRequest = { sdk: sdkDir, key: developerKey(projectDir(t)), device: DEVICE, typeCheckLevel: 3, optimization: 0 };
    const project = projectDir(t, "source-selection");
    const outside = projectDir(t);
    mkdirSync(join(outside, "lib"));
    symlinkSync(join(project, "shared", "Extra.mc"), join(outside, "lib", "Back.mc"));
    symlinkSync(join(outside, "lib"), join(project, "source", "out.mc"));

    const build = sdkSourceFiles(project, request, projectDir(t));
    assert.equal(build.exitCode, 0, build.output);
    assert.ok(build.sources?.includes(`${relative(project, outside)}/lib/Back.mc`), JSON.stringify(build.sources));
    const refused = runCli(["plan", "--json", "--sdk", sdkDir, "--device", DEVICE, "--out", projectDir(t)], { cwd: project });
    assert.equal(refused.code, 4, refused.stdout);
    assert.match(refused.stderr, /reads shared\/Extra\.mc through .*\/lib\/Back\.mc, a path that goes outside the project directory/);
  });

  it("pattern shapes rejected by the compiler's Jungle parser are rejected by the plan with code 4", { timeout: 600_000 }, (t) => {
    const sdkDir = sdk ?? "";
    const project = selection(t);
    const request: SdkBuildRequest = { sdk: sdkDir, key: developerKey(projectDir(t)), device: DEVICE, typeCheckLevel: 3, optimization: 0 };
    const lines = [
      ...["source/*/*.mc", "source/**/*.mc", "source/**/*App.mc", "source/*App*.mc", "source/**App*.mc", "source/***.mc", "source/Plain*", "source/Plain*.mc", "source/*", "source/**", "*.mc", "/*.mc", "\\*.mc", "/**.mc", "\\**.mc", "**.mc", "*App.mc", "**App.mc"].map(
        (shape) => `base.sourcePath = source;${shape};tests`,
      ),
      // A bad shape breaks the whole file: also in another device's qualifier, in a variable, in quotes and in another property.
      "base.sourcePath = source;tests\nvenu3s.sourcePath = source/**/*.mc",
      "base.sourcePath = source;tests\nsrcs = source/**/*.mc",
      'base.sourcePath = "source/**/*.mc";tests',
      "base.sourcePath = source;tests\nbase.excludeAnnotations = bo*ring",
      // A star with no directory before it.
      "base.sourcePath = source;tests\nbase.excludeAnnotations = *debug",
      "base.sourcePath = source;tests\nvenu3s.sourcePath = $(base.sourcePath);*.mc",
      "all = **.mc\nbase.sourcePath = $(all)",
    ];
    for (const line of lines) {
      writeFileSync(join(project, "monkey.jungle"), `project.manifest = manifest.xml\n${line}\n`);
      const build = sdkSourceFiles(project, request, projectDir(t));
      assert.equal(build.exitCode, 104, `${line}: the compiler must reject the Jungle file:\n${build.output}`);
      assert.match(build.output, /monkey\.jungle:\d+: (no viable alternative|mismatched input|extraneous input|token recognition error)/, line);
      const planned = runCli(["plan", "--json", "--sdk", sdkDir, "--device", DEVICE, "--out", projectDir(t)], { cwd: project });
      assert.equal(planned.code, 4, `${line}: ${planned.stderr}`);
      assert.match(planned.stderr, /is not compatible with the SDK compiler/, line);
    }
  });

  it("Jungle comments after a value are rejected when followed by an assignment", { timeout: 60_000 }, (t) => {
    const sdkDir = sdk ?? "";
    const project = selection(t);
    const request: SdkBuildRequest = { sdk: sdkDir, key: developerKey(projectDir(t)), device: DEVICE, typeCheckLevel: 3, optimization: 0 };
    writeFileSync(join(project, "monkey.jungle"), [
      ...MANIFEST_ONLY,
      "base.sourcePath = source;tests # inline",
      "base.excludeAnnotations = boring",
      "",
    ].join("\n"));

    const build = sdkSourceFiles(project, request, projectDir(t));
    assert.equal(build.exitCode, 104, build.output);
    const planned = runCli(["plan", "--json", "--sdk", sdkDir, "--device", DEVICE, "--out", projectDir(t)], { cwd: project });
    assert.equal(planned.code, 4, planned.stderr);
    assert.match(planned.stderr, /monkey\.jungle:2: .*comment.*assignment/);
  });

  it("tilde paths and a root-level * pattern select the same files in the SDK and the plan", { timeout: 60_000 }, (t) => {
    const sdkDir = sdk ?? "";
    const request: SdkBuildRequest = { sdk: sdkDir, key: developerKey(projectDir(t)), device: DEVICE, typeCheckLevel: 3, optimization: 0 };
    for (const [pattern, target] of [["~/x/*.mc", "~/x/Plain.mc"], ["./*.mc", ".Plain.mc"]] as const) {
      const project = selection(t);
      if (target.startsWith("~/")) mkdirSync(join(project, "~", "x"), { recursive: true });
      renameSync(join(project, "source", "Plain.mc"), join(project, target));
      writeFileSync(join(project, "monkey.jungle"), [
        ...MANIFEST_ONLY,
        `base.sourcePath = source/SourceSelectionApp.mc;${pattern};tests`,
        "",
      ].join("\n"));

      const planned = runCli(["plan", "--json", "--sdk", sdkDir, "--device", DEVICE, "--out", projectDir(t)], { cwd: project });
      assert.equal(planned.code, 0, planned.stderr);
      const build = sdkSourceFiles(project, request, projectDir(t));
      assert.equal(build.exitCode, 0, build.output);
      assert.ok(build.sources !== null && build.sources.includes(target), `${pattern}: the SDK did not select ${target}\n${build.output}`);
      const paths = (JSON.parse(planned.stdout) as MutationPlan).files.map((file) => file.path);
      assert.deepEqual(paths.toSorted(), build.sources.toSorted(), pattern);
      assertImageBuildsSameFiles(planned, build.sources, request, projectDir(t), pattern);
    }
  });

  it("run: a test that is a symbolic link runs in every attempt and detects mutants", { timeout: 600_000 }, (t) => {
    const sdkDir = sdk ?? "";
    const before = processes();
    assert.deepEqual(before.filter(isSimulatorOrClient), [], "a simulator or monkeydo already runs before the test");
    // The project's only test lies in linked-tests, and the Jungle (source;tests) sees it through the link tests/PlainTest.mc.
    const project = projectDir(t, "source-selection");
    mkdirSync(join(project, "linked-tests"));
    renameSync(join(project, "tests", "PlainTest.mc"), join(project, "linked-tests", "PlainTest.mc"));
    symlinkSync("../linked-tests/PlainTest.mc", join(project, "tests", "PlainTest.mc"));
    writeFileSync(join(project, "mutamonkey.config.json"), JSON.stringify({ configVersion: 1, device: DEVICE, tests: { sources: ["linked-tests/"] } }));

    const result = runCli(["run", "--sdk", sdkDir, "--key", developerKey(projectDir(t)), "--scope", "source/Plain.mc"], { cwd: project });
    t.diagnostic(`stdout:\n${result.stdout}`);
    assert.equal(result.code, 0, result.stderr);
    const runDir = runDirOf(project);
    const record = runRecord(project);
    assert.deepEqual(record.baseline, { attempt: "baseline/attempts/0001", valid: true, expectedTests: ["plain_at_least"] });
    const verdicts = record.mutants.map((entry) => ({
      mutant: readJson<PlannedMutant>(join(runDir, entry.dir, "mutant.json")),
      verdict: readJson<Verdict>(join(runDir, entry.dir, "verdict.json")),
    }));
    assert.equal(verdicts.length, 2);
    for (const { mutant, verdict } of verdicts) {
      assert.equal(mutant.edit.path, "source/Plain.mc");
      assert.deepEqual(verdict.state === "Killed" ? verdict.detectedBy : verdict.state, ["plain_at_least"]);
    }
    assert.deepEqual(record.outcome?.score, { kind: "percent", percent: 100, detected: 2, evaluated: 2, binding: true });
    const manifest = JSON.parse(readFileSync(join(runDir, "input", "manifest.json"), "utf8")) as { links: unknown };
    assert.deepEqual(manifest.links, [{ path: "tests/PlainTest.mc", target: "linked-tests/PlainTest.mc" }]);
    assert.deepEqual(leftovers(sdkDir, before), [], "SDK processes remained after the run");
  });

  it("known limitations: a source outside the project and an output directory in the project", { timeout: 300_000 }, (t) => {
    const sdkDir = sdk ?? "";
    const project = selection(t);
    const key = developerKey(projectDir(t));
    const request: SdkBuildRequest = { sdk: sdkDir, key, device: DEVICE, typeCheckLevel: 3, optimization: 0 };
    // --out outside the project, so subsequent plan calls do not add files to the project.
    const plan = (): CliResult => runCli(["plan", "--json", "--sdk", sdkDir, "--device", DEVICE, "--out", projectDir(t)], { cwd: project });
    const outside = projectDir(t);
    writeFileSync(join(outside, "Outside.mc"), "using Toybox.Lang;\n\nmodule Outside {\n    function atLeast(a as Lang.Number, b as Lang.Number) as Lang.Boolean {\n        return a >= b;\n    }\n}\n");
    const beyond = relative(project, outside);
    symlinkSync(join(outside, "Outside.mc"), join(project, "tests", "Out.mc"));
    symlinkSync(outside, join(project, "source", "out"));
    for (const sourcePath of [`source;tests/PlainTest.mc;${beyond}`, "source;tests", "source;tests/PlainTest.mc;source/out/*.mc"]) {
      writeFileSync(join(project, "monkey.jungle"), `project.manifest = manifest.xml\nbase.sourcePath = ${sourcePath}\n`);
      const outsideBuild = sdkSourceFiles(project, request, projectDir(t));
      assert.equal(outsideBuild.exitCode, 0, outsideBuild.output);
      assert.ok(outsideBuild.sources?.includes(`${beyond}/Outside.mc`), sourcePath);
      const refused = plan();
      assert.equal(refused.code, 4, sourcePath);
      assert.match(refused.stderr, /is outside the project directory/);
    }
    rmSync(join(project, "tests", "Out.mc"));
    rmSync(join(project, "source", "out"));

    // A Jungle without sourcePath and an output directory in the project: the compiler also reads .mc files left by the
    //    tool. In a real project these are module copies, so the project's own build stops passing after a run (module
    //    redefinition, code 100). The tool leaves that directory out of its list. Here we leave a module with a new name
    //    so that the build passes.
    writeFileSync(join(project, "monkey.jungle"), "project.manifest = manifest.xml\n");
    const stale = join(project, ".mutamonkey", "20260101T000000Z-abcdef", "input", "source");
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, "Stale.mc"), "using Toybox.Lang;\n\nmodule Stale {\n    function atLeast(a as Lang.Number, b as Lang.Number) as Lang.Boolean {\n        return a >= b;\n    }\n}\n");
    const withStale = sdkSourceFiles(project, request, projectDir(t));
    assert.equal(withStale.exitCode, 0, withStale.output);
    assert.ok(withStale.sources?.includes(".mutamonkey/20260101T000000Z-abcdef/input/source/Stale.mc"));
    const inProject = runCli(["plan", "--json", "--sdk", sdkDir, "--device", DEVICE, "--out", ".mutamonkey"], { cwd: project });
    assert.equal(inProject.code, 0, inProject.stderr);
    assert.match(inProject.stderr, /warning: output directory .* lies inside Jungle sourcePath "\."/);
    assert.equal((JSON.parse(inProject.stdout) as MutationPlan).files.some((file) => file.path.startsWith(".mutamonkey/")), false);
  });
});

// shared as a link to lib, with resources in lib too. source/UseShared.mc references a resource from lib, so an image
// build without that resource fails.
function sharedLib(project: string): void {
  renameSync(join(project, "shared"), join(project, "lib"));
  symlinkSync("lib", join(project, "shared"));
  mkdirSync(join(project, "lib", "resources"));
  writeFileSync(join(project, "lib", "resources", "shared.xml"), '<strings><string id="SharedText">s</string></strings>\n');
  writeFileSync(
    join(project, "source", "UseShared.mc"),
    "using Toybox.Lang;\n\nmodule UseShared {\n    function text() as Lang.ResourceId {\n        return Rez.Strings.SharedText;\n    }\n}\n",
  );
}

const PROBE = `using Toybox.Lang;

module ExcludedProbe {
    function use() as Lang.Boolean {
        @BODY@
    }
}
`;
