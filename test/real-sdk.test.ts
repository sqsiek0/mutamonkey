import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { MutationPlan } from "../src/plan.ts";
import { projectDir, runCli, stubSdk } from "./helpers/cli.ts";
import { installedSdk } from "./helpers/real-sdk.ts";

const DEVICE = "venu441mm";
const sdk = installedSdk(DEVICE);

// Checks that the fixtures' SDK stub gives the same result as a real installation. Reads the SDK, writes nothing to it.
describe("project read on a real SDK installation", { skip: sdk === null ? "no local SDK with the venu441mm device" : false }, () => {
  it("gives the same file list as the SDK stub", (t) => {
    const cwd = projectDir(t, "jungle-app");
    const args = ["plan", "--json", "--device", DEVICE];

    const real = runCli([...args, "--sdk", sdk ?? "", "--out", projectDir(t)], { cwd });
    const stub = runCli([...args, "--sdk", stubSdk(t), "--out", projectDir(t)], { cwd });

    assert.equal(real.code, 0, real.stderr);
    const files = (result: { readonly stdout: string }): unknown => (JSON.parse(result.stdout) as MutationPlan).files;
    assert.deepEqual(files(real), files(stub));
  });
});
