import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { describe, it, type TestContext } from "node:test";
import { basename, join, relative } from "node:path";
import type { InputManifest } from "../src/input-image.ts";
import type { MutationPlan } from "../src/plan.ts";
import { defaultOutOf, projectDir, runCli, stubSdk, treeSnapshot, type CliResult } from "./helpers/cli.ts";
import { fakeRun } from "./helpers/fake-run.ts";
import { addExternalResourceAliases, EXTERNAL_RESOURCE_PATH, JUNGLE_RESOLVER_CASES, jungleResolverProject } from "./helpers/jungle-resolver-cases.ts";
import { addSourceLinks } from "./helpers/source-links.ts";

const COMPLETE = 0;
const INPUT_ERROR = 4;

type Setup = { readonly cwd: string; readonly sdk: string };

function setup(t: TestContext, fixture: string): Setup {
  return { cwd: projectDir(t, fixture), sdk: stubSdk(t) };
}

function plan(env: Setup, ...args: string[]): CliResult {
  return runCli(["plan", "--sdk", env.sdk, ...args], { cwd: env.cwd });
}

function planJson(env: Setup, ...args: string[]): MutationPlan {
  const result = plan(env, "--json", ...args);
  assert.equal(result.code, COMPLETE, result.stderr);
  return JSON.parse(result.stdout) as MutationPlan;
}

// The full image manifest is in input/manifest.json; plan.json and stdout carry its hash.
const imageManifest = (read: MutationPlan): InputManifest =>
  JSON.parse(readFileSync(join(read.runDir, "input", "manifest.json"), "utf8")) as InputManifest;

const rolesOf = (read: MutationPlan): Record<string, string> =>
  Object.fromEntries(read.files.map((file) => [file.path, file.role]));

describe("list of active files", () => {
  it("honors sourcePath, device overrides and test configuration", (t) => {
    const read = planJson(setup(t, "jungle-app"));

    assert.deepEqual(rolesOf(read), {
      "alt/Alt.mc": "mutable",
      "source/A.mc": "mutable",
      "source/sub/B.mc": "mutable",
      "source/subway/C.mc": "mutable",
      "test/AppTest.mc": "test-source",
      "test/Helpers.mc": "test-helper",
    });
    // The file is in the project but not in sourcePath: the compiler does not include it, so the plan does not either.
    assert.equal(rolesOf(read)["source/Skip.mc"], undefined);
    assert.deepEqual(read.excludeAnnotations, ["noVenu", "extra"]);
    assert.equal(read.device, "venu441mm");
    assert.equal(read.jungleFile, "monkey.jungle");
  });

  it("for another device takes its own sourcePath and excludeAnnotations", (t) => {
    const read = planJson(setup(t, "jungle-app"), "--device", "fenix7");

    assert.equal(rolesOf(read)["alt/Alt.mc"], undefined);
    assert.deepEqual(read.excludeAnnotations, ["noVenu"]);
  });

  it("keeps files and annotations from <build><exclude> in resources active, because the compiler does not apply that element", (t) => {
    const read = planJson(setup(t, "resource-excludes"), "--device", "venu441mm");

    assert.deepEqual(rolesOf(read), {
      "source/App.mc": "mutable",
      "source/Generated.mc": "mutable",
      "source/vendor/Lib.mc": "mutable",
    });
    assert.deepEqual(read.excludeAnnotations, []);
  });

  it("ends the plan with code 4 when the Jungle has a sourceExcludes property, which the SDK compiler does not know", (t) => {
    const env = setup(t, "jungle-app");
    writeFileSync(
      join(env.cwd, "monkey.jungle"),
      "project.manifest = manifest.xml\nbase.sourcePath = source\nbase.sourceExcludes = source/Skip.mc\n",
    );

    const result = plan(env, "--device", "venu441mm");

    assert.equal(result.code, INPUT_ERROR);
    assert.match(result.stderr, /monkey\.jungle:3: property "base\.sourceExcludes" does not exist in the Jungle language/);
    assert.equal(existsSync(join(env.cwd, ".mutamonkey")), false);
  });

  it("prints the list to standard output also without --json", (t) => {
    const result = plan(setup(t, "jungle-app"));

    assert.equal(result.code, COMPLETE);
    assert.match(result.stdout, /mutable\s+source\/A\.mc/);
    assert.doesNotMatch(result.stdout, /Skip\.mc/);
    assert.match(result.stdout, /test-helper\s+test\/Helpers\.mc.*tests\.helpers/);
    assert.match(result.stdout, /Mutants: 2 unique/);
  });
});

describe("#101 Jungle resolver and input replay", () => {
  for (const scenario of JUNGLE_RESOLVER_CASES) {
    it(scenario.name, (t) => {
      const env = { cwd: jungleResolverProject(t, scenario), sdk: stubSdk(t) };
      const out = projectDir(t);
      const result = plan(env, "--json", "--out", out);
      if (scenario.refuses) {
        assert.equal(result.code, INPUT_ERROR, result.stdout);
        assert.match(result.stderr, /goes outside the project directory .*input image cannot recreate it/);
        assert.deepEqual(readdirSync(out), []);
        return;
      }

      assert.equal(result.code, COMPLETE, result.stderr);
      const read = JSON.parse(result.stdout) as MutationPlan;
      assert.deepEqual(read.files.map((file) => file.path), scenario.files.toSorted());
      const input = join(read.runDir, "input");
      for (const dir of scenario.directories ?? []) {
        assert.ok(imageManifest(read).directories?.includes(dir));
        assert.deepEqual(readdirSync(join(input, dir)), []);
      }
      for (const file of scenario.replayResources ?? []) {
        assert.deepEqual(readFileSync(join(input, file)), readFileSync(join(env.cwd, file)));
      }
      for (const file of scenario.support ?? []) {
        assert.ok(read.buildSupport.includes(file));
        assert.deepEqual(readFileSync(join(input, file)), readFileSync(join(env.cwd, file)));
      }
      if (scenario.manifest !== undefined) {
        const replayPath = `${input}/${scenario.manifest}`;
        assert.deepEqual(readFileSync(replayPath), readFileSync(join(env.cwd, "manifest.xml")));
      }
    });
  }

  for (const kind of ["external", "detour", "ancestor", "cycle", "nested external"] as const) {
    it(`refuses a discovered ${kind} resource directory link instead of dropping assets`, (t) => {
      const env = setup(t, "source-selection");
      const outside = projectDir(t);
      const resources = join(env.cwd, "resources");
      const link = join(resources, "images");
      if (kind === "nested external") {
        symlinkSync(outside, join(env.cwd, "ext"));
        mkdirSync(join(outside, "assets"));
        symlinkSync("assets", join(outside, "images"));
        writeFileSync(join(env.cwd, "monkey.jungle"), "project.manifest = manifest.xml\nbase.sourcePath = source;tests\nbase.resourcePath = ext\n");
      } else if (kind === "cycle") {
        symlinkSync("../alt", link);
        symlinkSync("../resources", join(env.cwd, "alt", "back"));
      } else if (kind === "detour") {
        symlinkSync(`../../${basename(env.cwd)}/alt`, link);
      } else {
        symlinkSync(kind === "ancestor" ? ".." : outside, link);
      }
      const result = plan(env);
      assert.equal(result.code, INPUT_ERROR, result.stderr);
      assert.match(result.stderr, /monkey[.]jungle:3: .*resource directory link .*(images|back).*cannot be replayed/);
    });
  }

  it("replays both paths at every level of a shared resource tree", (t) => {
    const env = setup(t, "source-selection");
    const depth = 14;
    for (let i = 0; i <= depth; i++) {
      const dir = join(env.cwd, `assets${i}`);
      mkdirSync(dir);
      if (i === depth) writeFileSync(join(dir, "icon.png"), "bitmap");
      else for (const name of ["a", "b"]) symlinkSync(`../assets${i + 1}`, join(dir, name));
    }
    symlinkSync("../assets0", join(env.cwd, "resources", "images"));
    const input = join(planJson(env).runDir, "input", "resources", "images");
    for (const name of ["a", "b"]) {
      assert.equal(readFileSync(join(input, (name + "/").repeat(depth), "icon.png"), "utf8"), "bitmap");
    }
  });
});

describe("source selection matching the SDK compiler", () => {
  // test/sdk/sources.sdk.ts compares the same scenarios with the real compiler's source list.
  const sourceFiles = [
    "source/.Dot.mc",
    "source/.hidden/Hidden.mc",
    "source/Plain.mc",
    "source/SourceSelectionApp.mc",
    "source/sub/Nested.mc",
    "source/vendor/DeviceSpecific.mc",
    "source/vendor/Generated.mc",
    "source/vendor/Vendored.mc",
  ];
  const tests = ["tests/PlainTest.mc"];
  // Files reached by links from the scanned source directory: source/sub/More.mc and source/LinkedFile.mc.
  const linkedFromSource = ["more/More.mc", "shared/Linked.mc"];
  const all = (...paths: readonly string[]): readonly string[] => [...paths].toSorted();

  // The test creates the symbolic links: each one is described in test/helpers/source-links.ts.
  function selection(t: TestContext): Setup {
    const env = setup(t, "source-selection");
    addSourceLinks(env.cwd);
    return env;
  }

  const writeJungle = (env: Setup, ...lines: string[]): void => writeFileSync(join(env.cwd, "monkey.jungle"), `${lines.join("\n")}\n`);

  const pathsOf = (env: Setup): readonly string[] => planJson(env, "--device", "venu441mm").files.map((file) => file.path);

  const refusal = (env: Setup): CliResult => {
    const result = plan(env, "--device", "venu441mm");
    assert.equal(result.code, INPUT_ERROR, result.stdout);
    return result;
  };

  it("a directory covers .mc files from subdirectories, including hidden ones and dot-named ones, and skips .MC and other extensions", (t) => {
    const read = planJson(selection(t), "--device", "venu441mm");

    assert.deepEqual(read.files.map((file) => file.path), all("alt/Alt.mc", ...linkedFromSource, ...sourceFiles, ...tests));
    assert.deepEqual(read.excludeAnnotations, ["boring"]);
  });

  it("in a scanned directory a link named .mc is followed, and the file is listed under its real path", (t) => {
    const env = selection(t);
    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source;tests");

    // LinkedFile.mc leads to shared/Linked.mc, sub/More.mc to the more directory. linked (name without .mc), Alias.txt (name
    // without .mc), Data.mc (target without .mc), the dangling Dangling.mc and Self.mc yield nothing.
    assert.deepEqual(pathsOf(env), all(...linkedFromSource, ...sourceFiles, ...tests));
  });

  it("a sourcePath entry follows links to a file and to a directory, and only the real target path counts", (t) => {
    const env = selection(t);
    writeJungle(
      env,
      "project.manifest = manifest.xml",
      "base.sourcePath = source/SourceSelectionApp.mc;source/UPPER.MC;source/LinkedFile.mc;source/linked;source/notes.txt;source/Plain.mc;source/.Dot.mc;source/Alias.txt;source/Data.mc;source/Dangling.mc;source/Self.mc;tests",
    );
    // source/linked leads to shared (Extra.mc and Linked.mc), Alias.txt to shared/Extra.mc; Data.mc has a .txt target.
    assert.deepEqual(pathsOf(env), all("shared/Extra.mc", "shared/Linked.mc", "source/.Dot.mc", "source/Plain.mc", "source/SourceSelectionApp.mc", ...tests));

    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source/SourceSelectionApp.mc;source/Plain.mc;source/LinkedFile.mc;tests");
    assert.deepEqual(pathsOf(env), all("shared/Linked.mc", "source/Plain.mc", "source/SourceSelectionApp.mc", ...tests));

    // A file reached through a directory link is also listed under its real path.
    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source/SourceSelectionApp.mc;source/Plain.mc;source/linked/Linked.mc;tests");
    assert.deepEqual(pathsOf(env), all("shared/Linked.mc", "source/Plain.mc", "source/SourceSelectionApp.mc", ...tests));
  });

  it("the * pattern covers one directory and ** also its subdirectories; the pattern is case-sensitive", (t) => {
    const env = selection(t);
    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source/*.mc;tests");
    assert.deepEqual(pathsOf(env), all("shared/Linked.mc", "source/.Dot.mc", "source/Plain.mc", "source/SourceSelectionApp.mc", ...tests));

    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source/**.mc;tests");
    assert.deepEqual(pathsOf(env), all(...linkedFromSource, ...sourceFiles, ...tests));

    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source/*.MC;tests");
    assert.match(refusal(env).stderr, /has no files to mutate/);
  });

  it("a file used as a pattern directory is refused with its Jungle line", (t) => {
    const env = selection(t);
    for (const [pattern, line] of [
      ["base.sourcePath = source;source/Plain.mc/*.mc;tests", 2],
      ["base.sourcePath = source/SourceSelectionApp.mc;source/Plain.mc/../*.mc;tests", 2],
      ["dir = source/Plain.mc\nbase . sourcePath = source;$(dir)/**.mc;tests", 3],
      ["bad = source/LinkedFile.mc/*.mc\nbase.sourcePath = source;$(bad);tests", 2],
    ] as const) {
      writeJungle(env, "project.manifest = manifest.xml", pattern);
      assert.match(refusal(env).stderr, new RegExp(`^mutamonkey: monkey\\.jungle:${line}: pattern directory .* is not a directory: [^\\n]+\\n$`));
    }
  });

  it("rejects a comment after a value when an assignment follows it", (t) => {
    const env = selection(t);
    writeFileSync(
      join(env.cwd, "monkey.jungle"),
      [
        "project.manifest = manifest.xml",
        "srcs = source;tests",
        "base . sourcePath = $(srcs) # an inline comment",
        "# a comment on its own line",
        "base.excludeAnnotations = boring",
        "",
      ].join("\r\n"),
    );
    assert.match(refusal(env).stderr, /^mutamonkey: monkey\.jungle:3: .*comment.*assignment.*\n$/);
  });

  it("treats a tilde as part of a source path", (t) => {
    const env = selection(t);
    const tilde = join(env.cwd, "~", "x");
    mkdirSync(tilde, { recursive: true });
    renameSync(join(env.cwd, "source", "Plain.mc"), join(tilde, "Plain.mc"));
    writeJungle(env, "project.manifest = manifest.xml", "srcs = ~/x/*.mc", "base.sourcePath = source/SourceSelectionApp.mc;$(srcs);tests");
    assert.deepEqual(pathsOf(env), all("source/SourceSelectionApp.mc", "~/x/Plain.mc", ...tests));
  });

  it("a root-level * pattern includes a hidden file even when there is no visible match", (t) => {
    const env = selection(t);
    renameSync(join(env.cwd, "source", "Plain.mc"), join(env.cwd, ".Root.mc"));
    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = ./*.mc");
    assert.deepEqual(pathsOf(env), [".Root.mc"]);
  });

  it("a pattern matches a link name and goes through a directory link", (t) => {
    const env = selection(t);
    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source/SourceSelectionApp.mc;source/Plain.mc;source/*File.mc;tests");
    assert.deepEqual(pathsOf(env), all("shared/Linked.mc", "source/Plain.mc", "source/SourceSelectionApp.mc", ...tests));

    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source/SourceSelectionApp.mc;source/Plain.mc;source/linked/*.mc;tests");
    assert.deepEqual(pathsOf(env), all("shared/Extra.mc", "shared/Linked.mc", "source/Plain.mc", "source/SourceSelectionApp.mc", ...tests));

    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source/SourceSelectionApp.mc;source/Plain.mc;source/linked/**.mc;tests");
    assert.deepEqual(pathsOf(env), all("shared/Extra.mc", "shared/Linked.mc", "source/Plain.mc", "source/SourceSelectionApp.mc", ...tests));
  });

  it("a directory named .mc matched by a pattern is scanned completely", (t) => {
    const env = selection(t);
    mkdirSync(join(env.cwd, "extra", "Sub.mc", "deeper"), { recursive: true });
    writeFileSync(join(env.cwd, "extra", "Sub.mc", "deeper", "Deep.mc"), "module Deep {}\n");
    writeFileSync(join(env.cwd, "extra", "Top.mc"), "module Top {}\n");
    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source/SourceSelectionApp.mc;source/Plain.mc;extra/*.mc;tests");

    assert.deepEqual(pathsOf(env), all("extra/Sub.mc/deeper/Deep.mc", "extra/Top.mc", "source/Plain.mc", "source/SourceSelectionApp.mc", ...tests));
  });

  it("the input image recreates, as relative links, the links through which the build reaches files", (t) => {
    const env = selection(t);
    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source;source/linked/*.mc;tests");
    const read = planJson(env, "--device", "venu441mm");
    const input = join(read.runDir, "input");

    assert.deepEqual(imageManifest(read).links, [
      { path: "source/LinkedFile.mc", target: "shared/Linked.mc" },
      { path: "source/linked", target: "shared" },
      { path: "source/sub/More.mc", target: "more" },
    ]);
    assert.equal(readlinkSync(join(input, "source", "LinkedFile.mc")), "../shared/Linked.mc");
    assert.equal(readlinkSync(join(input, "source", "linked")), "../shared");
    assert.equal(readlinkSync(join(input, "source", "sub", "More.mc")), "../../more");
    assert.equal(readFileSync(join(input, "source", "linked", "Extra.mc"), "utf8"), readFileSync(join(env.cwd, "shared", "Extra.mc"), "utf8"));
    // Links that yield nothing do not go into the image.
    for (const name of ["Alias.txt", "Data.mc", "Dangling.mc", "Self.mc"]) assert.equal(existsSync(join(input, "source", name)), false, name);
  });

  it("a directory link in sourcePath and resourcePath: the image has the link, and the files lie under their real paths", (t) => {
    // Without the shared links, because they lead to shared, and here shared itself is a link to lib.
    const env = setup(t, "source-selection");
    renameSync(join(env.cwd, "shared"), join(env.cwd, "lib"));
    symlinkSync("lib", join(env.cwd, "shared"));
    mkdirSync(join(env.cwd, "lib", "resources"));
    writeFileSync(join(env.cwd, "lib", "resources", "s.xml"), '<strings><string id="S">s</string></strings>\n');

    // Last variant: only resources go through the link, so the resources alone add the link to the image.
    for (const sourcePath of ["source;tests;shared", "source;tests;shared/*.mc", "source;tests"]) {
      writeJungle(env, "project.manifest = manifest.xml", `base.sourcePath = ${sourcePath}`, "base.resourcePath = resources;shared/resources");
      const read = planJson(env, "--device", "venu441mm");
      const input = join(read.runDir, "input");

      const shared = sourcePath === "source;tests" ? [] : ["lib/Extra.mc", "lib/Linked.mc"];
      assert.deepEqual(read.files.map((file) => file.path), all(...shared, ...sourceFiles, ...tests), sourcePath);
      assert.ok(read.buildSupport.includes("lib/resources/s.xml"), sourcePath);
      assert.equal(read.buildSupport.some((file) => file.startsWith("shared/")), false, sourcePath);
      assert.deepEqual(imageManifest(read).links, [{ path: "shared", target: "lib" }], sourcePath);
      assert.equal(readlinkSync(join(input, "shared")), "lib");
      assert.equal(readFileSync(join(input, "shared", "resources", "s.xml"), "utf8"), readFileSync(join(env.cwd, "lib", "resources", "s.xml"), "utf8"));
    }
  });

  it("a resource file at the location of a source link does not block the image: the link itself recreates it", (t) => {
    const env = selection(t);
    // source/Alias.txt leads to shared/Extra.mc; as a sourcePath entry it is a source, and in a resource directory a build file.
    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source/SourceSelectionApp.mc;source/Alias.txt;tests", "base.resourcePath = resources;source");
    const read = planJson(env, "--device", "venu441mm");

    assert.ok(read.files.some((file) => file.path === "shared/Extra.mc"));
    assert.equal(read.buildSupport.includes("source/Alias.txt"), false);
    assert.ok(read.buildSupport.includes("source/notes.txt"));
    assert.equal(readlinkSync(join(read.runDir, "input", "source", "Alias.txt")), "../shared/Extra.mc");
  });

  it("entering a directory again through a link is allowed, while a link to a directory that contains it ends the plan with code 4", (t) => {
    const env = selection(t);
    symlinkSync("../shared", join(env.cwd, "source", "Again.mc"));
    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = shared;source;tests");
    assert.deepEqual(pathsOf(env), all("shared/Extra.mc", ...linkedFromSource, ...sourceFiles, ...tests));

    // The compiler then aborts the build with the error “Is a directory”.
    symlinkSync(".", join(env.cwd, "source", "Loop.mc"));
    assert.match(refusal(env).stderr, /monkey\.jungle: symbolic link source\/Loop\.mc leads to a directory that contains it/);
  });

  it("a link to an intermediate ancestor in the scanned tree is also a loop", (t) => {
    const env = selection(t);
    mkdirSync(join(env.cwd, "source", "a", "b"), { recursive: true });
    symlinkSync("../..", join(env.cwd, "source", "a", "b", "Up.mc"));
    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source;tests");

    assert.match(refusal(env).stderr, /symbolic link source\/a\/b\/Up\.mc leads to a directory that contains it/);
  });

  it("nested directories named .mc are scanned once, not again at every level", (t) => {
    const env = selection(t);
    // With 2^20 traversals the plan would not fit in the time limit.
    const depth = 20;
    const dirs = Array.from({ length: depth }, (_, i) => `n${i}.mc`);
    mkdirSync(join(env.cwd, "source", ...dirs), { recursive: true });
    writeFileSync(join(env.cwd, "source", ...dirs, "Deep.mc"), "module Deep {}\n");
    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source;tests");

    const started = Date.now();
    assert.deepEqual(pathsOf(env), all(...linkedFromSource, ...sourceFiles, `source/${dirs.join("/")}/Deep.mc`, ...tests));
    assert.ok(Date.now() - started < 10_000, `the plan took ${Date.now() - started} ms`);
  });

  it("a link leaving the project ends the plan with code 4, in a scanned directory and in a pattern path", (t) => {
    const env = selection(t);
    const outside = projectDir(t);
    writeFileSync(join(outside, "Outside.mc"), "module Outside {}\n");
    symlinkSync(join(outside, "Outside.mc"), join(env.cwd, "source", "Out.mc"));
    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source;tests");
    assert.match(refusal(env).stderr, /Outside\.mc is outside the project directory/);

    symlinkSync(outside, join(env.cwd, "tests", "out"));
    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source/Plain.mc;tests/out/*.mc;tests");
    assert.match(refusal(env).stderr, /Outside\.mc is outside the project directory/);
  });

  it("a link to the project root goes into the image with target .", (t) => {
    const env = selection(t);
    symlinkSync(".", join(env.cwd, "rootlink"));
    mkdirSync(join(env.cwd, "deep"));
    symlinkSync("..", join(env.cwd, "deep", "up"));

    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source/SourceSelectionApp.mc;rootlink/shared/*.mc;deep/up/alt;tests");
    const read = planJson(env, "--device", "venu441mm");
    const input = join(read.runDir, "input");

    assert.deepEqual(read.files.map((file) => file.path), all("alt/Alt.mc", "shared/Extra.mc", "shared/Linked.mc", "source/SourceSelectionApp.mc", ...tests));
    assert.deepEqual(imageManifest(read).links, [
      { path: "deep/up", target: "." },
      { path: "rootlink", target: "." },
    ]);
    assert.equal(readlinkSync(join(input, "rootlink")), ".");
    assert.equal(readlinkSync(join(input, "deep", "up")), "..");
    assert.ok(existsSync(join(input, "rootlink", "shared", "Extra.mc")));
    assert.ok(existsSync(join(input, "deep", "up", "alt", "Alt.mc")));
  });

  it("a project entry reached through a directory outside the project ends the plan with code 4, because the image cannot recreate that path", (t) => {
    const env = selection(t);
    const outside = projectDir(t);
    mkdirSync(join(outside, "lib"));
    symlinkSync(join(outside, "lib"), join(env.cwd, "source", "out.mc"));
    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source;tests");

    // A project file and directory through a link from a directory outside the project.
    for (const [name, target] of [["Back.mc", join(env.cwd, "shared", "Extra.mc")], ["back.mc", join(env.cwd, "shared")]] as const) {
      symlinkSync(target, join(outside, "lib", name));
      assert.match(refusal(env).stderr, new RegExp(`reads shared(/Extra\\.mc)? through .*/lib/${name.replace(".", "\\.")}, a path that goes outside the project directory`), name);
      rmSync(join(outside, "lib", name));
    }

    // An entry and a pattern directory written as a path outside the project that leads back to shared.
    symlinkSync(join(env.cwd, "shared"), join(outside, "back"));
    const back = relative(env.cwd, join(outside, "back"));
    for (const entry of [back, `${back}/*.mc`]) {
      writeJungle(env, "project.manifest = manifest.xml", `base.sourcePath = source;${entry};tests`);
      assert.match(refusal(env).stderr, /reads shared through .*\/back, a path that goes outside the project directory/, entry);
    }
  });

  it("a path through a link to a parent of the project that comes back into the project ends plan and run with code 4 (#65)", (t) => {
    // The project lies in a directory of its own, so the link to its parent does not reach the rest of the temporary directory.
    const copy = selection(t);
    const env = { ...copy, cwd: join(projectDir(t), "proj") };
    renameSync(copy.cwd, env.cwd);
    symlinkSync("../..", join(env.cwd, "source", "up"));
    symlinkSync("..", join(env.cwd, "source", "home"));

    // A link to the file system root is refused before its scan, like any other parent of the project.
    symlinkSync("/", join(env.cwd, "source", "top"));
    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source/Plain.mc;source/top;tests");
    assert.match(refusal(env).stderr, /reads the project root through source\/top, a path that goes outside the project directory/);
    rmSync(join(env.cwd, "source", "top"));

    // A link to the project root comes back into the project too, and the image recreates it.
    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source/Plain.mc;source/home/shared;tests");
    assert.deepEqual(pathsOf(env), all("shared/Extra.mc", "shared/Linked.mc", "source/Plain.mc", ...tests));

    // Through the parent, the compiler reads shared/ under the project's own name; the image has no source/up, so a build
    // from it would not see those files and their mutants would survive.
    for (const entry of ["source/up/proj/shared", "source/up/proj/shared/*.mc", "source/up", "source/up/**.mc"]) {
      writeJungle(env, "project.manifest = manifest.xml", `base.sourcePath = source/Plain.mc;${entry};tests`);
      const result = refusal(env);
      assert.equal(result.stdout, "", entry);
      assert.match(result.stderr, /monkey\.jungle: the SDK compiler reads .+ through source\/up\S*, a path that goes outside the project directory .*cannot recreate it/, entry);

      const run = fakeRun(t, ["--sdk", env.sdk, "--device", "venu441mm"], { cwd: env.cwd, program: {} });
      assert.equal(run.code, INPUT_ERROR, entry);
      assert.match(run.stderr, /through source\/up\S*, a path that goes outside the project directory/, entry);
    }
  });

  it("an unreadable directory next to the project does not hide the refusal of a scan through a link to its parent", (t) => {
    if (process.getuid?.() === 0) return t.skip("root reads a directory without permissions");
    const copy = selection(t);
    const env = { ...copy, cwd: join(projectDir(t), "proj") };
    renameSync(copy.cwd, env.cwd);
    symlinkSync("../..", join(env.cwd, "source", "up"));
    const locked = join(env.cwd, "..", "locked");
    mkdirSync(locked);
    // Restored in the test itself: the temporary directory is removed before t.after hooks registered later run.
    chmodSync(locked, 0o000);
    try {
      // A directory entry: refused before the scan of the parent.
      writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source/Plain.mc;source/up;tests");
      assert.match(refusal(env).stderr, /reads the project root through source\/up, a path that goes outside the project directory/);
      // Both recursive forms are refused before unrelated directories are read.
      writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source/Plain.mc;source/up/**.mc;tests");
      assert.match(refusal(env).stderr, /reads the project root through source\/up, a path that goes outside the project directory/);
      // `*.mc` covers only the parent itself, as in the compiler: no subdirectory is read, and the parent has no .mc entries.
      writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source/Plain.mc;source/up/*.mc;tests");
      assert.deepEqual(pathsOf(env), all("source/Plain.mc", ...tests));
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it("an unreadable directory under either of two ** patterns ends plan with code 4", (t) => {
    if (process.getuid?.() === 0) return t.skip("root reads a directory without permissions");
    const env = selection(t);
    const locked = [join(env.cwd, "one", "locked"), join(env.cwd, "two", "a", "b", "locked")];
    for (const dir of locked) mkdirSync(dir, { recursive: true });
    writeFileSync(join(env.cwd, "two", "a", "Two.mc"), "module Two {}\n");
    for (const dir of locked) chmodSync(dir, 0o000);
    try {
      writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source/Plain.mc;one/**.mc;two/**Other.mc;tests");
      assert.match(refusal(env).stderr, /the SDK compiler scans .*\/one\/locked, which cannot be read: EACCES/);
      chmodSync(join(env.cwd, "one", "locked"), 0o755);
      assert.match(refusal(env).stderr, /the SDK compiler scans .*\/two\/a\/b\/locked, which cannot be read: EACCES/);
    } finally {
      for (const dir of locked) chmodSync(dir, 0o755);
    }
  });

  it("omits build files under --out but keeps resources in a sibling with the same prefix", (t) => {
    const env = selection(t);
    for (const dir of ["out", "out-more"]) {
      mkdirSync(join(env.cwd, "resources", dir));
      writeFileSync(join(env.cwd, "resources", dir, "item.xml"), "<resources/>");
    }
    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source;tests", "base.resourcePath = resources");
    const read = planJson(env, "--out", "resources/out");
    const input = join(read.runDir, "input", "resources");

    assert.ok(!read.buildSupport.includes("resources/out/item.xml"));
    assert.equal(existsSync(join(input, "out", "item.xml")), false);
    assert.equal(readFileSync(join(input, "out-more", "item.xml"), "utf8"), "<resources/>");
  });

  it("keeps an internal resource link when a later link leads outside the project", (t) => {
    const env = selection(t);
    const outside = projectDir(t);
    writeFileSync(join(outside, "extra.xml"), "<resources/>");
    symlinkSync("shared", join(env.cwd, "alias"));
    symlinkSync(outside, join(env.cwd, "shared", "ext"));
    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source;tests", "base.resourcePath = resources;alias/ext");
    const read = planJson(env);
    const input = join(read.runDir, "input");

    assert.equal(readlinkSync(join(input, "alias")), "shared");
    assert.ok(lstatSync(join(input, "shared", "ext")).isDirectory());
    assert.equal(readFileSync(join(input, "alias", "ext", "extra.xml"), "utf8"), "<resources/>");
  });

  it("resources behind a link leading outside the project are in the image as a content copy under the Jungle path", (t) => {
    const env = selection(t);
    const outside = projectDir(t);
    mkdirSync(join(outside, "res"));
    writeFileSync(join(outside, "res", "extra.xml"), '<strings><string id="X">x</string></strings>\n');
    symlinkSync(outside, join(env.cwd, "ext"));
    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source;tests", "base.resourcePath = resources;ext/res");
    const read = planJson(env, "--device", "venu441mm");

    assert.ok(read.buildSupport.includes("ext/res/extra.xml"));
    assert.deepEqual(imageManifest(read).links.map((link) => link.path), ["source/LinkedFile.mc", "source/sub/More.mc"]);
    assert.ok(lstatSync(join(read.runDir, "input", "ext")).isDirectory());
    assert.equal(readFileSync(join(read.runDir, "input", "ext", "res", "extra.xml"), "utf8"), readFileSync(join(outside, "res", "extra.xml"), "utf8"));
  });

  it("refuses .. after an external resource alias when flattening the alias changes its parent", (t) => {
    const env = selection(t);
    addExternalResourceAliases(env.cwd, projectDir(t));
    const resourcePath = `${EXTERNAL_RESOURCE_PATH}/../strings`;
    assert.ok(lstatSync(`${env.cwd}/${resourcePath}/external.xml`).isFile());
    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source;tests", `base.resourcePath = resources;${resourcePath}`);
    assert.match(refusal(env).stderr, /uses "\.\." after following a link outside the project directory/);
  });

  it("refuses an unmatched source pattern whose external .. can match a file after image replay", (t) => {
    const env = selection(t);
    const outside = projectDir(t);
    mkdirSync(join(outside, "res"));
    mkdirSync(join(outside, "strings"));
    writeFileSync(join(outside, "strings", "external.xml"), "<resources/>");
    symlinkSync("../strings", join(outside, "res", "alias"));
    symlinkSync(join(outside, "res"), join(env.cwd, "ext"));

    const patternDirectory = "ext/../resources/strings.xml";
    assert.equal(existsSync(`${env.cwd}/${patternDirectory}`), false);
    assert.ok(lstatSync(join(env.cwd, "resources", "strings.xml")).isFile());
    writeJungle(env, "project.manifest = manifest.xml", `base.sourcePath = source;tests;${patternDirectory}/*.mc`, "base.resourcePath = resources;ext/alias");
    assert.match(refusal(env).stderr, /monkey\.jungle:2: .*ext\/\.\.\/resources\/strings\.xml.*uses "\.\." after following a link outside the project directory/);
  });

  it("a link to a directory outside the project without sources adds nothing and does not go into the image", (t) => {
    const env = selection(t);
    const outside = projectDir(t);
    writeFileSync(join(outside, "notes.txt"), "no code\n");
    symlinkSync(outside, join(env.cwd, "source", "ext.mc"));
    symlinkSync(outside, join(env.cwd, "ext"));
    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source;ext;tests");
    const read = planJson(env, "--device", "venu441mm");

    assert.deepEqual(read.files.map((file) => file.path), all(...linkedFromSource, ...sourceFiles, ...tests));
    assert.deepEqual(imageManifest(read).links.map((link) => link.path), ["source/LinkedFile.mc", "source/sub/More.mc"]);
  });

  it("a Jungle without sourcePath, as in the project template, covers every .mc file in the project except the tool's output directory", (t) => {
    const env = selection(t);
    const everywhere = all("alt/Alt.mc", "rect/Rect.mc", "shared/Extra.mc", ...linkedFromSource, ...sourceFiles, ...tests);

    writeJungle(env, "project.manifest = manifest.xml");
    assert.deepEqual(pathsOf(env), everywhere);
    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = .\\**.mc");
    assert.deepEqual(pathsOf(env), everywhere);
  });

  it("paths are recorded as they are on disk, not as written in the Jungle", (t) => {
    const env = selection(t);
    if (!existsSync(join(env.cwd, "SHARED"))) {
      symlinkSync("shared", join(env.cwd, "SHARED"));
      symlinkSync("tests", join(env.cwd, "Tests"));
    }
    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = SHARED;Tests");

    assert.deepEqual(pathsOf(env), all("shared/Extra.mc", "shared/Linked.mc", ...tests));
  });

  it("refuses a source link inside an aliased source directory when the compiler may use its alias name", (t) => {
    const env = selection(t);
    symlinkSync("source", join(env.cwd, "alias"));
    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = alias;tests");
    assert.match(refusal(env).stderr, /source link inside a directory reached through a link/);
  });

  // The SDK 9.2.0 compiler rejects each of these shapes with a Jungle syntax error (test/sdk/sources.sdk.ts).
  for (const shape of ["source/*/*.mc", "source/**/*.mc", "source/**/*App.mc", "source/*App*.mc", "source/**App*.mc", "source/***.mc", "source/Plain*", "source/Plain*.mc", "source/*", "source/**", "*.mc", "/*.mc", "\\*.mc", "/**.mc", "\\**.mc", "**.mc", "*App.mc", "**App.mc"]) {
    it(`pattern ${shape} ends the plan with code 4, because the compiler's Jungle parser rejects it`, (t) => {
      const env = selection(t);
      writeJungle(env, "project.manifest = manifest.xml", `base.sourcePath = source;${shape};tests`);

      const escaped = shape.replace(/[\\*.]/g, "\\$&");
      const result = refusal(env);
      assert.match(result.stderr, new RegExp(`monkey\\.jungle:2: pattern "${escaped}" is not compatible with the SDK compiler`));
      assert.equal(existsSync(join(env.cwd, ".mutamonkey")), false);
    });
  }

  it("a bad pattern shape rejects the whole Jungle file: also in another device's qualifier, in a variable and in quotes", (t) => {
    const env = selection(t);
    for (const line of [
      "venu3s.sourcePath = source/**/*.mc",
      "srcs = source/**/*.mc",
      'base.resourcePath = "resources/*/x"',
      "base.excludeAnnotations = bo*ring",
      "base.excludeAnnotations = *debug",
      "venu3s.sourcePath = $(base.sourcePath);*.mc",
    ]) {
      writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source;tests", line);
      assert.match(refusal(env).stderr, /monkey\.jungle:3: pattern .* is not compatible with the SDK compiler/, line);
    }
  });

  it("a star in a comment and valid Jungle files with several devices are not rejected", (t) => {
    const env = selection(t);
    writeJungle(
      env,
      "project.manifest = manifest.xml",
      "#srcs=source/*/*.mc",
      "  # base.sourcePath = *.mc",
      "base.excludeAnnotations = boring",
      "venu3s.sourcePath = $(base.sourcePath);rect",
      "venu441mm.sourcePath = $(base.sourcePath);alt",
      "base.sourcePath = source;../shared;tests # every *.mc",
    );
    assert.deepEqual(pathsOf(env), all("alt/Alt.mc", ...linkedFromSource, ...sourceFiles, ...tests));
  });

  it("*suffix and **suffix patterns are accepted, also when written in a variable", (t) => {
    const env = selection(t);
    writeJungle(env, "project.manifest = manifest.xml", "base.sourcePath = source/*App.mc;source/**Nested.mc;source/Plain.mc;tests");
    assert.deepEqual(pathsOf(env), all("source/Plain.mc", "source/SourceSelectionApp.mc", "source/sub/Nested.mc", ...tests));

    writeJungle(env, "project.manifest = manifest.xml", "srcs = source/*.mc", "base.sourcePath = $(srcs);tests");
    assert.deepEqual(pathsOf(env), all("shared/Linked.mc", "source/.Dot.mc", "source/Plain.mc", "source/SourceSelectionApp.mc", ...tests));
  });
});

describe("project read errors exit with code 4, naming the file and the cause", () => {
  it("a missing jungle file", (t) => {
    const env = setup(t, "no-jungle");
    const result = plan(env, "--device", "venu441mm");

    assert.equal(result.code, INPUT_ERROR);
    assert.match(result.stderr, new RegExp(`${join(env.cwd, "monkey.jungle")}.*no Jungle file`));
  });

  it("a device without a Jungle target is ambiguous and lists the available targets", (t) => {
    const result = plan(setup(t, "jungle-app"), "--device", "venu3");

    assert.equal(result.code, INPUT_ERROR);
    assert.match(result.stderr, /monkey\.jungle.*no target for device "venu3"/);
    assert.match(result.stderr, /fenix7, venu441mm|venu441mm, fenix7/);
  });

  it("a source outside the project directory", (t) => {
    const env = setup(t, "outside-source");
    const result = plan(env, "--project", join(env.cwd, "app"), "--device", "venu441mm");

    assert.equal(result.code, INPUT_ERROR);
    assert.match(result.stderr, /monkey\.jungle.*Lib\.mc.*outside the project directory/);
  });

  it("a project with barrels", (t) => {
    const result = plan(setup(t, "barrel-app"), "--device", "venu441mm");

    assert.equal(result.code, INPUT_ERROR);
    assert.match(result.stderr, /monkey\.jungle.*barrels/);
  });

  it("an SDK outside the <ConnectIQ>/Sdks/<sdk> layout", (t) => {
    const env = setup(t, "jungle-app");
    const result = runCli(["plan", "--sdk", env.cwd], { cwd: env.cwd });

    assert.equal(result.code, INPUT_ERROR);
    assert.match(result.stderr, /Sdks/);
  });

  it("no device definitions in the SDK Manager directory", (t) => {
    const env = setup(t, "jungle-app");
    const empty = projectDir(t);
    const sdk = join(empty, "ConnectIQ", "Sdks", "stub-sdk");
    const result = runCli(["plan", "--sdk", sdk], { cwd: env.cwd });

    assert.equal(result.code, INPUT_ERROR);
    assert.match(result.stderr, /Devices.*no device definitions/);
  });

  it("no error leaves a run directory behind", (t) => {
    const env = setup(t, "no-jungle");
    plan(env, "--device", "venu441mm");

    assert.equal(existsSync(join(env.cwd, ".mutamonkey")), false);
  });
});

describe("--scope", () => {
  it("narrows mutation to the given folder by path segments", (t) => {
    const read = planJson(setup(t, "jungle-app"), "--scope", "source/sub");

    assert.deepEqual(rolesOf(read), {
      "alt/Alt.mc": "out-of-scope",
      "source/A.mc": "out-of-scope",
      "source/sub/B.mc": "mutable",
      "source/subway/C.mc": "out-of-scope",
      "test/AppTest.mc": "test-source",
      "test/Helpers.mc": "test-helper",
    });
  });

  it("narrows to a list of files and folders, and the input image stays complete", (t) => {
    const read = planJson(setup(t, "jungle-app"), "--scope", "source/A.mc,alt/");

    assert.deepEqual(
      read.files.filter((file) => file.role === "mutable").map((file) => file.path),
      ["alt/Alt.mc", "source/A.mc"],
    );
    assert.equal(imageManifest(read).files.length, 6);
  });

  it("a path outside the active files is reported", (t) => {
    const result = plan(setup(t, "jungle-app"), "--scope", "source/A.mc,elsewhere/");

    assert.equal(result.code, INPUT_ERROR);
    assert.match(result.stderr, /--scope/);
    assert.match(result.stderr, /"elsewhere\/" matches no file that is active/);
    assert.doesNotMatch(result.stderr, /source\/A\.mc"/);
  });

  it("a path to a file outside sourcePath or to a test is reported with the reason", (t) => {
    const result = plan(setup(t, "jungle-app"), "--scope", "source/Skip.mc,test/");

    assert.equal(result.code, INPUT_ERROR);
    assert.match(result.stderr, /"source\/Skip\.mc" matches no file that is active for the selected device profile/);
    assert.match(result.stderr, /"test\/".*tests\.sources/);
  });

  it("a path leaving the project is rejected", (t) => {
    const result = plan(setup(t, "jungle-app"), "--scope", "../outside");

    assert.equal(result.code, INPUT_ERROR);
    assert.match(result.stderr, /--scope.*inside the project/);
  });
});

describe("input image", () => {
  it("copies every file active in the build byte for byte and records its SHA-256 and size", (t) => {
    const env = setup(t, "jungle-app");
    const read = planJson(env);
    const image = join(read.runDir, "input");
    const manifest = imageManifest(read);

    assert.deepEqual(
      manifest.files.map((entry) => entry.path),
      ["alt/Alt.mc", "source/A.mc", "source/sub/B.mc", "source/subway/C.mc", "test/AppTest.mc", "test/Helpers.mc"],
    );
    for (const entry of manifest.files) {
      const original = readFileSync(join(env.cwd, entry.path));
      const copy = readFileSync(join(image, entry.path));
      assert.equal(entry.sha256, createHash("sha256").update(original).digest("hex"), entry.path);
      assert.equal(entry.size, original.byteLength, entry.path);
      assert.ok(copy.equals(original), `${entry.path}: the copy differs from the original`);
    }
    assert.equal(existsSync(join(image, "source/Skip.mc")), false);
    assert.equal(read.input.manifestSha256, createHash("sha256").update(readFileSync(join(image, "manifest.json"))).digest("hex"));
  });

  it("also copies Jungle files, the manifest and target resources, because the program cannot be built from the image without them", (t) => {
    const env = setup(t, "resource-excludes");
    const read = planJson(env, "--device", "venu441mm");
    const image = join(read.runDir, "input");

    assert.deepEqual(read.buildSupport, ["manifest.xml", "monkey.jungle", "resources/build.xml"]);
    assert.deepEqual(
      imageManifest(read).buildSupport.map((entry) => entry.path),
      read.buildSupport,
    );
    for (const entry of imageManifest(read).buildSupport) {
      const original = readFileSync(join(env.cwd, entry.path));
      assert.equal(entry.sha256, createHash("sha256").update(original).digest("hex"), entry.path);
      assert.ok(readFileSync(join(image, entry.path)).equals(original), `${entry.path}: the copy differs from the original`);
    }
  });

  it("does not normalize the BOM or CRLF", (t) => {
    const env = setup(t, "jungle-app");
    const read = planJson(env);

    const copy = readFileSync(join(read.runDir, "input", "source/sub/B.mc"));
    assert.deepEqual([...copy.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    assert.ok(copy.includes(Buffer.from("\r\n")));
  });

  it("stores the run in a directory named with a UTC timestamp and a random suffix outside the project", (t) => {
    const env = setup(t, "jungle-app");
    const first = planJson(env);
    const second = planJson(env);

    const out = defaultOutOf(env.cwd);
    assert.ok(first.runDir.startsWith(`${out}/`), first.runDir);
    assert.match(first.runDir, /\/\d{8}T\d{6}Z-[0-9a-f]{6}$/);
    assert.notEqual(first.runDir, second.runDir);
    assert.equal(readdirSync(out).length, 2);
  });

  it("does not collect its own copies and warns when sourcePath covers the whole project and --out is inside the project", (t) => {
    const env = setup(t, "root-source-path");
    const firstResult = plan(env, "--device", "venu441mm", "--out", "results", "--json");
    assert.equal(firstResult.code, COMPLETE, firstResult.stderr);
    assert.match(firstResult.stderr, /warning: output directory .* lies inside Jungle sourcePath "\."; saved input copies \(\*\.mc\) may break regular SDK builds/);
    const secondResult = plan(env, "--device", "venu441mm", "--out", "results", "--json");
    assert.equal(secondResult.code, COMPLETE, secondResult.stderr);
    const second = JSON.parse(secondResult.stdout) as MutationPlan;

    assert.deepEqual(
      imageManifest(second).files.map((entry) => entry.path),
      ["A.mc", "lib/B.mc"],
    );
  });

  it("warns when explicit --out lies inside a recursive sourcePath entry, and stays silent when outside sourcePath", (t) => {
    const env = setup(t, "jungle-app");
    const inside = plan(env, "--out", "source/sub/out", "--json");
    assert.equal(inside.code, COMPLETE, inside.stderr);
    assert.match(inside.stderr, /warning: output directory .* lies inside Jungle sourcePath "source\/sub"/);

    const outsideInSource = plan(env, "--out", "source/out", "--json");
    assert.equal(outsideInSource.code, COMPLETE, outsideInSource.stderr);
    assert.equal(outsideInSource.stderr, "");

    const outsideInProject = plan(env, "--out", "results", "--json");
    assert.equal(outsideInProject.code, COMPLETE, outsideInProject.stderr);
    assert.equal(outsideInProject.stderr, "");

    writeFileSync(join(env.cwd, "monkey.jungle"), "project.manifest = manifest.xml\nbase.sourcePath = source/**.mc;test\n");
    const insidePattern = plan(env, "--out", "source/out", "--json");
    assert.equal(insidePattern.code, COMPLETE, insidePattern.stderr);
    assert.match(insidePattern.stderr, /warning: output directory .* lies inside Jungle sourcePath "source"/);
  });
});

describe("developer files", () => {
  it("after a run with --out outside the project, the project tree is unchanged byte for byte", (t) => {
    const env = setup(t, "jungle-app");
    const before = treeSnapshot(env.cwd);

    const result = plan(env, "--out", projectDir(t));

    assert.equal(result.code, COMPLETE, result.stderr);
    assert.deepEqual(treeSnapshot(env.cwd), before);
  });

  it("with the default --out the project tree is unchanged byte for byte and runs go to the user cache", (t) => {
    const env = setup(t, "jungle-app");
    const before = treeSnapshot(env.cwd);

    const result = plan(env, "--json");

    assert.equal(result.code, COMPLETE, result.stderr);
    assert.equal(result.stderr, "");
    assert.deepEqual(treeSnapshot(env.cwd), before);
    assert.equal(existsSync(join(env.cwd, ".mutamonkey")), false);
    const parsed = JSON.parse(result.stdout) as MutationPlan;
    assert.ok(parsed.runDir.startsWith(`${defaultOutOf(env.cwd)}/`), parsed.runDir);
  });

  it("without an absolute XDG_CACHE_HOME, default --out falls back to the platform cache under HOME", (t) => {
    const env = setup(t, "jungle-app");
    const fakeHome = projectDir(t);
    const expectedBase = process.platform === "darwin" ? join(fakeHome, "Library", "Caches", "mutamonkey") : join(fakeHome, ".cache", "mutamonkey");

    for (const xdg of ["", ".cache"]) {
      const result = runCli(["plan", "--sdk", env.sdk, "--json"], {
        cwd: env.cwd,
        env: { HOME: fakeHome, XDG_CACHE_HOME: xdg },
      });

      assert.equal(result.code, COMPLETE, result.stderr);
      const parsed = JSON.parse(result.stdout) as MutationPlan;
      assert.ok(parsed.runDir.startsWith(`${expectedBase}/`), `XDG_CACHE_HOME=${JSON.stringify(xdg)}: ${parsed.runDir}`);
      assert.equal(existsSync(join(env.cwd, ".cache")), false);
    }
  });

  it("after a failed read the project is unchanged", (t) => {
    const env = setup(t, "outside-source");
    const project = join(env.cwd, "app");
    const before = treeSnapshot(env.cwd);

    const result = plan(env, "--project", project, "--device", "venu441mm");

    assert.equal(result.code, INPUT_ERROR);
    assert.deepEqual(treeSnapshot(env.cwd), before);
  });
});
