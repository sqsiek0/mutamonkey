import { mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { projectDir } from "./cli.ts";

const APP = "source/SourceSelectionApp.mc";
const PLAIN = "source/Plain.mc";
const TEST = "tests/PlainTest.mc";
const RESOURCE_USER = "source/UsesExternalResource.mc";

export const EXTERNAL_RESOURCE_PATH = "ext/alias/sub/inner";
export const EXTERNAL_RESOURCE_XML = '<strings><string id="ExternalText">external</string></strings>\n';

export function addExternalResourceAliases(project: string, outside: string): void {
  mkdirSync(join(outside, "real", "sub"), { recursive: true });
  mkdirSync(join(outside, "strings"));
  writeFileSync(join(outside, "strings", "external.xml"), EXTERNAL_RESOURCE_XML);
  symlinkSync("real", join(outside, "alias"));
  symlinkSync("../../strings", join(outside, "real", "sub", "inner"));
  symlinkSync(outside, join(project, "ext"));
}

type Scenario = {
  readonly name: string;
  readonly projectName?: string;
  readonly sourcePath: string;
  readonly vars?: readonly string[];
  readonly manifest?: string;
  readonly replayResources?: readonly string[];
  readonly setup?: (project: string, t: TestContext) => void;
} & (
  | { readonly files: readonly string[]; readonly directories?: readonly string[]; readonly support?: readonly string[]; readonly refuses?: false }
  | { readonly refuses: true; readonly compilerReads: string }
);

function source(project: string, file: string, declaration: string): void {
  mkdirSync(join(project, dirname(file)), { recursive: true });
  writeFileSync(join(project, file), `module ${declaration} {}\n`);
}

function usesExternalResource(project: string): void {
  writeFileSync(join(project, RESOURCE_USER),
    "using Toybox.Lang;\nmodule UsesExternalResource { function text() as Lang.ResourceId { return Rez.Strings.ExternalText; } }\n");
}

export const JUNGLE_RESOLVER_CASES: readonly Scenario[] = [
  {
    name: ".. after a directory link reaches the intended file",
    sourcePath: `${APP};source/linked/../source/Plain.mc;${TEST}`,
    files: [APP, PLAIN, TEST],
    directories: ["shared"],
  },
  {
    name: ".. after a directory link does not select a lexically normalized file",
    sourcePath: `${APP};source/linked/../Plain.mc;${TEST}`,
    setup: (project) => {
      writeFileSync(join(project, TEST), "using Toybox.Lang;\nusing Toybox.Test;\n(:test)\nfunction smoke(logger as Test.Logger) as Lang.Boolean { return true; }\n");
    },
    files: [APP, TEST],
  },
  {
    name: "unmatched entries stay harmless but the matches in an empty-link traversal replay",
    sourcePath: `${APP};source/empty/../source/Plain.mc;missing/../source/UPPER.MC;${TEST}`,
    setup: (path) => {
      mkdirSync(join(path, "empty-target"));
      symlinkSync("../empty-target", join(path, "source", "empty"));
    },
    files: [APP, PLAIN, TEST],
    directories: ["empty-target"],
  },
  {
    name: "a scan from a project named .proj through a link to its parent",
    projectName: ".proj",
    sourcePath: "source/up/**.mc",
    setup: (path) => symlinkSync("../..", join(path, "source", "up")),
    refuses: true,
    compilerReads: PLAIN,
  },
  {
    name: "patterns matching only hidden entries",
    sourcePath: `${APP};${PLAIN};onlyhidden/**.mc;onlydotfile/*.mc;${TEST}`,
    setup: (path) => {
      source(path, "onlyhidden/.sub/Secret.mc", "Secret");
      source(path, "onlydotfile/.Hidden.mc", "Hidden");
    },
    files: [APP, PLAIN, TEST, "onlyhidden/.sub/Secret.mc", "onlydotfile/.Hidden.mc"],
  },
  {
    name: "a quoted backslash root pattern matching only a hidden file",
    sourcePath: [APP, PLAIN, String.raw`".\*.mc"`, TEST].join(";"),
    setup: (path) => source(path, ".Root.mc", "Root"),
    files: [APP, PLAIN, TEST, ".Root.mc"],
  },
  {
    name: "a pattern matching only a directory named .mc",
    sourcePath: `${APP};${PLAIN};extra/*.mc;${TEST}`,
    setup: (path) => source(path, "extra/Sub.mc/Deep.mc", "Deep"),
    files: [APP, PLAIN, TEST, "extra/Sub.mc/Deep.mc"],
  },
  {
    name: "a path built from a variable with alternatives",
    vars: ["dirs = more;shared"],
    sourcePath: `${APP};${PLAIN};$(dirs)/More.mc;${TEST}`,
    setup: (path) => source(path, "shared/More.mc", "SharedMore"),
    files: [APP, PLAIN, TEST, "more/More.mc", "shared/More.mc"],
  },
  {
    name: "a project directory with brackets in its name",
    projectName: "proj[1]",
    sourcePath: `${APP};${PLAIN};${TEST}`,
    files: [APP, PLAIN, TEST],
  },
  {
    name: "the manifest through .. after a directory link",
    manifest: "source/linked/../manifest.xml",
    sourcePath: `${APP};${PLAIN};${TEST}`,
    files: [APP, PLAIN, TEST],
    directories: ["shared"],
  },
  {
    name: "resources through nested aliases outside the project",
    vars: [`base.resourcePath = resources;${EXTERNAL_RESOURCE_PATH}`],
    sourcePath: `${APP};${PLAIN};${RESOURCE_USER};${TEST}`,
    setup: (path, t) => {
      addExternalResourceAliases(path, projectDir(t));
      usesExternalResource(path);
    },
    files: [APP, PLAIN, TEST, RESOURCE_USER],
    support: [`${EXTERNAL_RESOURCE_PATH}/external.xml`],
  },
  {
    name: "a resource link target can traverse .. after another link",
    vars: ["base.resourcePath = resources;alias"],
    sourcePath: `${APP};${PLAIN};${RESOURCE_USER};${TEST}`,
    setup: (path, t) => {
      const outside = projectDir(t);
      mkdirSync(join(outside, "res"));
      mkdirSync(join(outside, "strings"));
      writeFileSync(join(outside, "strings", "external.xml"), EXTERNAL_RESOURCE_XML);
      symlinkSync(join(outside, "res"), join(path, "ext"));
      symlinkSync("ext/../strings", join(path, "alias"));
      usesExternalResource(path);
    },
    files: [APP, PLAIN, TEST, RESOURCE_USER],
    support: ["alias/external.xml"],
  },
  {
    name: "a bitmap through a directory link inside a resource directory",
    vars: ["base.resourcePath = resources"],
    sourcePath: `${APP};${PLAIN};${TEST}`,
    setup: (path) => {
      renameSync(join(path, "resources", "icon.png"), join(path, "alt", "icon.png"));
      symlinkSync("../alt", join(path, "resources", "images"));
      const drawables = join(path, "resources", "drawables.xml");
      writeFileSync(drawables, readFileSync(drawables, "utf8").replace("icon.png", "images/icon.png"));
    },
    files: [APP, PLAIN, TEST],
    support: ["alt/icon.png"],
    replayResources: ["resources/images/icon.png"],
  },
  {
    name: "a resource pattern matching a directory copies its nested resources",
    vars: ["base.resourcePath = resources;extra/*.xml"],
    sourcePath: `${APP};${PLAIN};${RESOURCE_USER};${TEST}`,
    setup: (path) => {
      mkdirSync(join(path, "extra", "Sub.xml", "deep"), { recursive: true });
      writeFileSync(join(path, "extra", "Sub.xml", "deep", "external.xml"), EXTERNAL_RESOURCE_XML);
      usesExternalResource(path);
    },
    files: [APP, PLAIN, TEST, RESOURCE_USER],
    support: ["extra/Sub.xml/deep/external.xml"],
  },
  {
    name: "a relative path that leaves the project and returns by name",
    projectName: "proj",
    sourcePath: `${APP};../proj/source/Plain.mc;${TEST}`,
    refuses: true,
    compilerReads: PLAIN,
  },
];

export function jungleResolverProject(t: TestContext, scenario: Scenario): string {
  const copy = projectDir(t, "source-selection");
  const project = scenario.projectName === undefined ? copy : join(projectDir(t), scenario.projectName);
  if (project !== copy) renameSync(copy, project);
  symlinkSync("../shared", join(project, "source", "linked"));
  scenario.setup?.(project, t);
  writeFileSync(join(project, "monkey.jungle"), [
    `project.manifest = ${scenario.manifest ?? "manifest.xml"}`,
    ...(scenario.vars ?? []),
    `venu441mm.sourcePath = ${scenario.sourcePath}`,
    "",
  ].join("\n"));
  return project;
}
