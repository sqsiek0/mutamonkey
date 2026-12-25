import { execFileSync } from "node:child_process";
import { connect, createServer, type AddressInfo } from "node:net";

const CONNECT_TIMEOUT_MS = 1000;
const POLL_INTERVAL_MS = 50;

// Listening on `127.0.0.1` and on `::1` are two different sockets: whoever takes only
// one of them blocks the port for the simulator, and a probe of the other gets a refusal.
const LOOPBACK_HOSTS: readonly string[] = ["127.0.0.1", "::1"];

// `accepts`  someone accepts connections
// `refused`  nobody listens on this address
// `unknown`  the state cannot be determined (timeout, unknown error)
type Probe = "accepts" | "refused" | "unknown";

// B4 checks the port with a connection attempt. Whoever accepts connections on any
// loopback address takes the port. Every result other than a refusal counts as busy,
// so the simulator is not started when the port state is uncertain. A listener only on
// an external interface address is not visible from loopback.
export async function portBusy(port: number): Promise<boolean> {
  const probes = await Promise.all(LOOPBACK_HOSTS.map((host) => probe(port, host)));
  return probes.some((result) => result !== "refused");
}

// A loopback port the system gives out as free. Someone may take it before the simulator does; the port check before
// the start reports that as a busy port.
export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

// PIDs listening on the TCP port, on any address. null when `lsof` cannot tell (missing or failing): then the caller
// cannot check ownership. `lsof` exits with 1 and no output when nobody listens.
export function listenerPids(port: number): readonly number[] | null {
  try {
    const output = execFileSync("lsof", ["-nP", "-t", `-iTCP:${port}`, "-sTCP:LISTEN"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return output.split(/\s+/).filter((pid) => pid !== "").map(Number);
  } catch (error) {
    const { status, stdout } = error as { status?: number | null; stdout?: string };
    return status === 1 && (stdout ?? "") === "" ? [] : null;
  }
}

// Waits until someone starts accepting connections. false after the limit or after `cancel`.
export async function waitForListener(port: number, timeoutMs: number, cancel: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!cancel.aborted) {
    const probes = await Promise.all(LOOPBACK_HOSTS.map((host) => probe(port, host)));
    if (probes.includes("accepts")) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  return false;
}

// Codes meaning that nobody can listen on this address because the machine does not have it
// (e.g. no IPv6). That is not a lack of knowledge about the port.
const NO_SUCH_ADDRESS = new Set(["ECONNREFUSED", "EADDRNOTAVAIL", "EAFNOSUPPORT", "ENETUNREACH", "EHOSTUNREACH"]);

function probe(port: number, host: string): Promise<Probe> {
  return new Promise((resolve) => {
    const socket = connect({ port, host });
    socket.setTimeout(CONNECT_TIMEOUT_MS);
    socket.once("connect", () => {
      socket.destroy();
      resolve("accepts");
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve("unknown");
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      socket.destroy();
      resolve(NO_SUCH_ADDRESS.has(error.code ?? "") ? "refused" : "unknown");
    });
  });
}
