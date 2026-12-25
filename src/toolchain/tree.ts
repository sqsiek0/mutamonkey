import { execFileSync } from "node:child_process";

// A descendant that calls setsid leaves the leader's process group, so a signal to
// -pgid does not reach it. Only the process table (parent -> child) knows the tree,
// so the snapshot must be taken while the parent lives: after it dies the descendant
// moves under PID 1 and nothing links it to our process anymore.
export type ProcessRow = { readonly pid: number; readonly ppid: number; readonly pgid: number };

// POSIX `ps`, the same on macOS and Linux. Zombies are skipped: they are dead and only
// wait for their exit code to be collected. null when `ps` does not work; then the boundary
// kills only the leader's group and cannot see escapees.
export function scanProcesses(): readonly ProcessRow[] | null {
  let output: string;
  try {
    output = execFileSync("ps", ["-A", "-o", "pid=,ppid=,pgid=,stat="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
  const rows: ProcessRow[] = [];
  for (const line of output.split("\n")) {
    const [pid, ppid, pgid, stat] = line.trim().split(/\s+/);
    if (pid === undefined || ppid === undefined || pgid === undefined || stat === undefined || stat.startsWith("Z")) continue;
    rows.push({ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid) });
  }
  return rows;
}

// All descendants of the given roots (without the roots), transitively by ppid.
export function descendantsOf(rows: readonly ProcessRow[], roots: Iterable<number>): Set<number> {
  const childrenOf = new Map<number, number[]>();
  for (const { pid, ppid } of rows) childrenOf.set(ppid, [...(childrenOf.get(ppid) ?? []), pid]);
  const found = new Set<number>();
  const pending = [...roots];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    for (const child of childrenOf.get(next) ?? []) {
      if (found.has(child)) continue;
      found.add(child);
      pending.push(child);
    }
  }
  return found;
}

// Members of the leader's group and all their descendants, including those outside the group. The root
// is the whole group, not just the leader PID: when the leader is dead, its children in the group
// have PPID 1, and they are the ones holding the escapees.
export function groupTree(rows: readonly ProcessRow[], pgid: number): Set<number> {
  const members = rows.filter((row) => row.pgid === pgid).map((row) => row.pid);
  return new Set([...members, ...descendantsOf(rows, [pgid, ...members])]);
}

// Processes from the group tree that left it: only they are out of reach of a signal to -pgid.
export function escapeesOf(rows: readonly ProcessRow[], pgid: number): Set<number> {
  const pgidOf = new Map(rows.map((row) => [row.pid, row.pgid]));
  return new Set([...groupTree(rows, pgid)].filter((pid) => pgidOf.get(pid) !== pgid));
}

// SIGKILL targets: the group tree now, the known processes from earlier snapshots that are
// still alive, and their descendants. The known set catches members that left the group after
// SIGTERM: they already have PPID 1, so the group tree does not show them. Known processes no
// longer in the table are skipped. PID reuse is not detected (the snapshot has no start time),
// but the known set comes from a snapshot taken just before killing, so the window is short.
export function killTargets(rows: readonly ProcessRow[], pgid: number, known: ReadonlySet<number>): Set<number> {
  const alive = new Set(rows.map((row) => row.pid));
  const survivors = [...known].filter((pid) => alive.has(pid));
  return new Set([...groupTree(rows, pgid), ...survivors, ...descendantsOf(rows, survivors)]);
}
