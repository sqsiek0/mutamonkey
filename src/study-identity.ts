import type { StudySettings } from "./invocation.ts";
import { sha256 } from "./mutation/source-text.ts";

export const CONFIG_IDENTITY_SCHEMA = "config-identity-2";

// Identity of `equivalent` entries: copied from `plan --json` into the config, so `plan` and `run` must produce the same value.
export type StudyIdentity = {
  // Hash of the input image manifest: paths and hashes of all sources and build files.
  readonly input: string;
  // Hash of the settings that affect the built program's behaviour. See configIdentity.
  readonly config: string;
};

// Only fields that change a mutant's result: device, compile flags (B1: they change classification) and SDK version
// (compiler and runtime; C5: a context change requires reviewing manual equivalence again).
// Left out of the identity: exclude and equivalent (an entry lives in the same config, so every new entry would
// invalidate the hash), scope, limit, tests.* and out (they change the set of mutants, not the behaviour of any one),
// timeouts and key, SDK and project paths (machine-specific, while entries are committed to the repository).
export function configIdentity(study: StudySettings, sdkVersion: string): string {
  const canonical = JSON.stringify({
    device: study.device,
    optimization: study.compile.optimization,
    schema: CONFIG_IDENTITY_SCHEMA,
    sdkVersion,
    typeCheckLevel: study.compile.typeCheckLevel,
  });
  return sha256(Buffer.from(canonical, "utf8"));
}
