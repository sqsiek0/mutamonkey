import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { MutationPlan } from "../../src/plan.ts";
import { projectDir, runCli, stubSdk, type CliResult } from "./cli.ts";
import { readJson } from "./fake-run.ts";

export type Env = { readonly cwd: string; readonly sdk: string };

export function setup(t: TestContext, patch: Readonly<Record<string, unknown>> = {}): Env {
  const cwd = projectDir(t, "catalogue-app");
  const env = { cwd, sdk: stubSdk(t) };
  writeConfig(env, patch);
  return env;
}

export function writeConfig(env: Env, patch: Readonly<Record<string, unknown>>): void {
  const path = join(env.cwd, "mutamonkey.config.json");
  writeFileSync(path, `${JSON.stringify({ ...readJson<Record<string, unknown>>(path), ...patch }, null, 2)}\n`);
}

export const plan = (env: Env, ...args: string[]): CliResult => runCli(["plan", "--sdk", env.sdk, ...args], { cwd: env.cwd });

export function planJson(env: Env, ...args: string[]): MutationPlan {
  const result = plan(env, "--json", ...args);
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout) as MutationPlan;
}
