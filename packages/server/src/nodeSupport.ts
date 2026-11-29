/**
 * Which Node versions a release runs on (ADR-164).
 *
 * The one source is `NODE_ACCEPTED` in scripts/install.sh: a list of full
 * versions, one per supported LTS line, ascending. A version is accepted when
 * it is at or above the entry for its own major, or at or above the LAST
 * entry (every later major). So "22.22.2 24.15.0 26.0.0" is exactly the
 * bundled @sigstore packages' `^22.22.2 || ^24.15.0 || >=26.0.0`, and 23.x,
 * 24.0-24.14 and 25.x are refused.
 *
 * The release build copies the list into the bundle's package.json
 * (`nodeAccepted`), so an upgrade checks the TARGET release's list against
 * the Node that will run it, before anything is swapped. install.sh's
 * `node_accepted` is the bash twin of `nodeAccepted` below;
 * scripts/node-version.test.ts runs both over the same versions.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

type V = [number, number, number];

/** A Node version as `process.versions.node` prints it: `X.Y.Z`, maybe a
 *  `-pre` suffix (ignored). Anything else is not a version, and is refused
 *  (install.sh's `node_accepted` uses the same pattern). */
const NODE_VERSION = /^(\d+)\.(\d+)\.(\d+)(-.*)?$/;

function parse(version: string): V | null {
  const m = version.match(NODE_VERSION);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function lt(a: V, b: V): boolean {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

/** The list's entries, validated: full versions, one per major, ascending. */
function validated(entries: readonly string[]): string[] {
  if (entries.length === 0) throw new Error("the accepted Node list is empty");
  let prevMajor = -1;
  for (const e of entries) {
    if (!/^\d+\.\d+\.\d+$/.test(e))
      throw new Error(`"${e}" is not <major>.<minor>.<patch>`);
    const major = Number(e.split(".")[0]);
    if (major <= prevMajor)
      throw new Error(
        `"${entries.join(" ")}" must be one entry per major, ascending`,
      );
    prevMajor = major;
  }
  return [...entries];
}

/** Is `version` (e.g. process.versions.node) one the list accepts? */
export function nodeAccepted(
  version: string,
  accepted: readonly string[],
): boolean {
  const v = parse(version);
  const floors = accepted.map((e) => parse(e) as V);
  const last = floors.at(-1);
  if (!v || !last) return false;
  return (
    !lt(v, last) || floors.some((floor) => floor[0] === v[0] && !lt(v, floor))
  );
}

/** "22.22.2+, 24.15+ or 26+": what the refusal tells people to install. */
export function nodeAcceptedText(accepted: readonly string[]): string {
  const shown = accepted.map((e) => `${e.replace(/(\.0)+$/, "")}+`);
  const last = shown.pop() ?? "";
  return shown.length === 0 ? last : `${shown.join(", ")} or ${last}`;
}

/** install.sh's `NODE_ACCEPTED="…"` line (exactly one), parsed. */
export function nodeAcceptedFromInstallSh(text: string): string[] {
  const lines = [...text.matchAll(/^NODE_ACCEPTED="([^"]*)"$/gm)];
  if (lines.length !== 1) {
    throw new Error(
      `scripts/install.sh needs exactly one NODE_ACCEPTED="…" line (found ${lines.length})`,
    );
  }
  return validated(lines[0][1].trim().split(/\s+/).filter(Boolean));
}

/**
 * The bundle's package.json: the version the upgrade flow reads, and the
 * accepted Node list copied from install.sh, so an upgrade can check the
 * TARGET release's list (build/build-binary.ts writes it).
 */
export function bundleManifest(
  pkg: { name: string; version: string },
  installSh: string,
): { name: string; version: string; type: "module"; nodeAccepted: string[] } {
  return {
    name: pkg.name,
    version: pkg.version,
    type: "module",
    nodeAccepted: nodeAcceptedFromInstallSh(installSh),
  };
}

/**
 * The list a bundle directory declares, or null when its package.json has
 * none (a release built before ADR-164, whose own install.sh never checked
 * more than this). A package.json that can't be read or parsed THROWS: only
 * a missing key means "no list".
 */
export function readBundleNodeAccepted(bundleDir: string): string[] | null {
  const pkg: unknown = JSON.parse(
    readFileSync(join(bundleDir, "package.json"), "utf-8"),
  );
  if (pkg === null || typeof pkg !== "object")
    throw new Error("the bundle's package.json isn't an object");
  const list = (pkg as { nodeAccepted?: unknown }).nodeAccepted;
  if (list === undefined) return null;
  if (!Array.isArray(list) || !list.every((e) => typeof e === "string"))
    throw new Error("the bundle's nodeAccepted isn't a list of versions");
  return validated(list);
}

/** A Node that will run the new bundle; `who` names it when it isn't this process's. */
export type NodeRuntime = { version: string; who?: string };

/**
 * Why the bundle in `bundleDir` can't run on one of `nodes`, or null if it
 * runs on all of them (or declares no list). An unreadable list refuses.
 */
export function bundleNodeRefusal(
  bundleDir: string,
  nodes: readonly NodeRuntime[],
): string | null {
  let accepted: string[] | null;
  try {
    accepted = readBundleNodeAccepted(bundleDir);
  } catch (err) {
    return `its list of supported Node versions can't be read (${err instanceof Error ? err.message : err}); please report this.`;
  }
  if (!accepted) return null;
  const bad = nodes.find((n) => !nodeAccepted(n.version, accepted));
  if (!bad) return null;
  return `this release doesn't support Node.js v${bad.version}${bad.who ? ` (${bad.who})` : ""}. Use an LTS release: ${nodeAcceptedText(accepted)}.`;
}
