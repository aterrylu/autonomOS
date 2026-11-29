/**
 * Which Node the installed service runs on (ADR-164, #587).
 *
 * `autonomos upgrade` from a shell runs on the shell's `node`, but the service
 * it restarts runs on the node its unit recorded: `install-service` writes
 * its own absolute node path as the first program argument (or a wrapper that
 * execs `node` from the PATH baked into the unit). With nvm, volta or a brew
 * switch the two can differ, and the upgrade must check the one that will
 * actually run the new release.
 */

import { accessSync, constants, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  findInstalledService,
  type InstalledService,
} from "./service-control.js";
import { parseLaunchAgentPlist, parseSystemdUserUnit } from "./service-sync.js";
import { type RunResult, run } from "./shell.js";

export type ServiceNode =
  | { kind: "found"; path: string; version: string }
  /** A service is installed but its node couldn't be found or run. */
  | { kind: "unknown"; reason: string };

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The installed service's node and its version, or null when no service is
 * installed (a foreground run: the shell's node is the one that runs it).
 */
export function serviceNode(
  svc: InstalledService | null = findInstalledService(),
  runCmd: (cmd: string, args: readonly string[]) => RunResult = run,
): ServiceNode | null {
  if (!svc) return null;
  let unit: string;
  try {
    unit = readFileSync(svc.serviceFile, "utf-8");
  } catch (err) {
    return {
      kind: "unknown",
      reason: `can't read ${svc.serviceFile} (${err instanceof Error ? err.message : err})`,
    };
  }
  const params =
    svc.platform === "darwin"
      ? parseLaunchAgentPlist(unit)
      : parseSystemdUserUnit(unit);
  if (!params)
    return { kind: "unknown", reason: `can't parse ${svc.serviceFile}` };
  // install-service writes `[execPath, script, "start", …]` when node runs a
  // script (execPath may be `nodejs`, `node22`, …: never test its name), and
  // `[program, "start", …]` for a wrapper that execs `node` from the unit's
  // PATH (detectProgramArgs). The shape says which.
  const [first = "", second] = params.programArgs;
  const runsScript = second !== undefined && second !== "start";
  const path = runsScript
    ? first
    : params.path
        .split(":")
        .filter(Boolean)
        .map((dir) => join(dir, "node"))
        .find(executable);
  if (!path)
    return {
      kind: "unknown",
      reason: `no node on the service's PATH (${params.path})`,
    };
  const r = runCmd(path, ["-p", "process.versions.node"]);
  const version = r.stdout.trim();
  if (!r.ok || !/^\d+\.\d+\.\d+/.test(version)) {
    return {
      kind: "unknown",
      reason: `${path} -p process.versions.node failed: ${(r.stderr || r.stdout).trim()}`,
    };
  }
  return { kind: "found", path, version };
}

/**
 * Every Node that will run the new release: this process's, plus the
 * installed service's when it differs. An installed service whose node can't
 * be determined is WARNED about, not guessed: only this process's is checked.
 */
export function nodesToCheck(
  svc: ServiceNode | null,
  own: string = process.versions.node,
  warn: (msg: string) => void = console.warn,
): Array<{ version: string; who?: string }> {
  if (svc?.kind === "unknown") {
    warn(
      `Warning: couldn't tell which Node the installed service runs on (${svc.reason}); checking only this shell's Node v${own}.`,
    );
  }
  return svc?.kind === "found" && svc.version !== own
    ? [
        { version: own },
        {
          version: svc.version,
          who: `the installed service's Node, ${svc.path}`,
        },
      ]
    : [{ version: own }];
}
