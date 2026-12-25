import { execFileSync } from "node:child_process";
import { join } from "node:path";

// The process table for slow tests on the real SDK.

export type Proc = { readonly pid: number; readonly comm: string; readonly args: string };

export function processes(): readonly Proc[] {
  const column = (field: string): Map<number, string> =>
    new Map(
      execFileSync("ps", ["-axo", `pid=,${field}=`], { encoding: "utf8" })
        .split("\n")
        .flatMap((line): [number, string][] => {
          const match = /^\s*(\d+) (.*)$/.exec(line);
          return match === null ? [] : [[Number(match[1]), match[2] as string]];
        }),
    );
  const args = column("args");
  return [...column("comm")].map(([pid, comm]) => ({ pid, comm, args: args.get(pid) ?? "" }));
}

// By executable (ps comm), because the argument text also includes the shell that ran the test.
export const isSimulator = (proc: Proc): boolean => proc.comm.endsWith("/ConnectIQ.app/Contents/MacOS/simulator");
export const isTestClient = (proc: Proc): boolean => proc.comm.endsWith("/java") && proc.args.includes("MonkeyDoDeux");
export const isSimulatorOrClient = (proc: Proc): boolean => isSimulator(proc) || isTestClient(proc);

// Whether someone listens on the port.
export function portListening(port: number): boolean {
  try {
    return execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() !== "";
  } catch {
    return false;
  }
}

// The simulator of one session, found by the private TMPDIR in its environment (`ps -E` shows the environment of
// the user's own processes). Other simulators on the machine have other directories, so they are never chosen.
export function sessionSimulator(tmpDir: string): number | null {
  for (const proc of processes().filter(isSimulator)) {
    let line: string;
    try {
      line = execFileSync("ps", ["-E", "-ww", "-o", "command=", "-p", String(proc.pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      continue;
    }
    if (line.includes(` TMPDIR=${tmpDir} `) || line.trimEnd().endsWith(` TMPDIR=${tmpDir}`)) return proc.pid;
  }
  return null;
}

// New processes from the SDK installation. The Monkey C language server belongs to the editor, not to the run.
export function leftovers(sdkDir: string, before: readonly Proc[]): readonly string[] {
  const known = new Set(before.map((proc) => proc.pid));
  return processes()
    .filter((proc) => !known.has(proc.pid) && !proc.args.includes("languageserver.LSLauncher"))
    .filter((proc) => isSimulatorOrClient(proc) || proc.args.includes(sdkDir))
    .map((proc) => `${proc.pid} ${proc.args}`);
}

// A key as in B3: a one-off RSA 4096 in DER (PKCS#8), in a temporary directory removed after the test.
export function developerKey(dir: string): string {
  const pem = join(dir, "key.pem");
  const der = join(dir, "key.der");
  execFileSync("openssl", ["genrsa", "-out", pem, "4096"], { stdio: "ignore" });
  execFileSync("openssl", ["pkcs8", "-topk8", "-inform", "PEM", "-outform", "DER", "-in", pem, "-out", der, "-nocrypt"], {
    stdio: "ignore",
  });
  return der;
}
