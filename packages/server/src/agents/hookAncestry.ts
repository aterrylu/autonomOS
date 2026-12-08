/**
 * Was a hook fired by the agent's OWN agy process, or by an agy the agent
 * started itself (ADR-170)? agy's hooks are global, and a child agy inherits
 * the agent's env, so its hooks reach us under the agent's id. Only the PTY's
 * agy may (re)bind the agent's conversation; otherwise a child's SessionStart
 * would steal it (status freezes, inbound targets the child, a restart resumes
 * the wrong conversation).
 *
 * The relay sends its parent pid. The PTY spawns agy directly, so the PTY's
 * pid IS that agy. Walking up from the relay: the first process running the
 * PTY's executable must be the PTY's process, a few hops up (agy may run the
 * hook through a shell). A child agy is itself such a process, nearer, so it
 * fails, however it was started.
 *
 * Read only on bind candidates (a SessionStart in the agent's folder), never
 * per tool call. "Can't tell" (null) is the caller's to decide.
 */

import { execFile } from "node:child_process";

/** How far up the walk looks for the PTY's agy before giving up ("can't tell"). */
const MAX_HOPS = 3;

/** The PTY pid per agent, set at spawn and cleared at exit (runtime). */
const ptyPids = new Map<string, number>();

export function notePtyPid(agentId: string, pid: number | undefined): void {
  if (pid === undefined) ptyPids.delete(agentId);
  else ptyPids.set(agentId, pid);
}

export function ptyPidOf(agentId: string): number | undefined {
  return ptyPids.get(agentId);
}

export interface Proc {
  ppid: number;
  comm: string;
}

/** Pure: the decision, given a process table. */
export function hookFromPty(
  table: ReadonlyMap<number, Proc>,
  ptyPid: number,
  hookPpid: number,
): boolean | null {
  const pty = table.get(ptyPid);
  if (!pty) return null; // the PTY's agy is gone: can't tell
  // Refuse only on positive evidence (a nearer process running agy's own
  // executable). Anything unexpected is "can't tell", which binds as before:
  // wrongly refusing the agent's own agy would freeze its status.
  let pid = hookPpid;
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    if (pid === ptyPid) return true;
    const p = table.get(pid);
    if (!p) return null; // exited mid-walk
    if (p.comm === pty.comm) return false; // another agy, nearer
    if (p.ppid <= 1) return null; // not under the PTY at all
    pid = p.ppid;
  }
  return null; // further away than any measured hook: can't tell
}

export function parseProcTable(ps: string): Map<number, Proc> {
  const table = new Map<number, Proc>();
  for (const line of ps.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/);
    if (m) table.set(Number(m[1]), { ppid: Number(m[2]), comm: m[3] });
  }
  return table;
}

const psTable = (): Promise<Map<number, Proc> | null> =>
  new Promise((resolve) => {
    execFile(
      "ps",
      ["-A", "-o", "pid=,ppid=,comm="],
      { timeout: 1_500, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          console.warn(
            `[hooks] couldn't read the process table: ${err.message}`,
          );
          return resolve(null);
        }
        resolve(parseProcTable(stdout));
      },
    );
  });

let readTable = psTable;

/** Is this hook from the agent's own agy? null = can't tell. */
export async function isOwnAgyHook(
  agentId: string,
  hookPpid: number | undefined,
): Promise<boolean | null> {
  const ptyPid = ptyPids.get(agentId);
  if (ptyPid === undefined || hookPpid === undefined) return null;
  const table = await readTable();
  return table ? hookFromPty(table, ptyPid, hookPpid) : null;
}

export function _setProcTableReaderForTesting(
  fn: (() => Promise<Map<number, Proc> | null>) | undefined,
): void {
  readTable = fn ?? psTable;
}
