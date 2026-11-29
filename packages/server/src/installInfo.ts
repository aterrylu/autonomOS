// install.json — the recorded install-shape marker (ADR-077).
//
// The updater must never GUESS its install shape: path-sniffing is the failure
// class behind Claude Code #28625 (native install misdetected as npm-global →
// symlink deleted) and most of Gemini CLI's updater bugs (reported success
// while the old binary kept running). Instead, install.sh writes install.json
// INTO the bundle directory at install time, and every later upgrade rewrites
// it into the new bundle before the atomic swap, so the marker always
// describes the directory it sits in.
//
// Installs that predate the marker (Netdata's "empty arm"): a bundle laid out
// as <prefix>/share/autonomos is recognized as a legacy bundle install and
// treated as mode "bundle". Anything else — a dev checkout under tsx, an
// unrecognized layout — resolves to a hard error with instructions, never a
// guess.
//
// Mode "source" is a managed git clone updated by tag checkout
// (sourceUpgrade.ts); mode "bundle" is the vended-tarball install
// (upgrade.ts). Resolution only names the shape — the CALLER routes to the
// matching backend.

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve as pathResolve } from "node:path";

export const INSTALL_JSON = "install.json";

export const INSTALL_MODES = ["bundle", "source"] as const;
export type InstallMode = (typeof INSTALL_MODES)[number];

function isInstallMode(value: unknown): value is InstallMode {
  return INSTALL_MODES.includes(value as InstallMode);
}

export type InstallInfo = {
  /** How this install is laid out — decides which upgrade backend applies. */
  mode: InstallMode;
  /**
   * Bundle mode: the install prefix (the dir containing share/ and bin/).
   * Source mode: the managed clone's repo root.
   */
  prefix: string;
  /** Which tool wrote the marker (install.sh, upgrade, …). Informational. */
  installedBy?: string;
  /** ISO timestamp of the write. Informational. */
  installedAt?: string;
  /**
   * Source mode only — the commit the previous checkout pointed at, kept for
   * `autonomos rollback` (the source-mode analogue of bundle mode's
   * `.previous` directory, one cycle deep).
   */
  previousRef?: string;
  /** Source mode only — the version previousRef carried. Informational. */
  previousVersion?: string;
};

export type ResolvedInstall = {
  /**
   * Where the marker was PHYSICALLY found — bundle mode: the bundle dir
   * (contains index.js); source mode: the managed clone's repo root. This
   * is ground truth for every filesystem/git operation; the marker's own
   * `prefix` field is install-time metadata that can go stale.
   */
  bundleDir: string;
  info: InstallInfo;
  /** Whether the marker was read from disk or inferred from the legacy layout. */
  source: "marker" | "legacy-layout";
};

export function readInstallJson(bundleDir: string): InstallInfo | null {
  const path = join(bundleDir, INSTALL_JSON);
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8")) as Partial<InstallInfo>;
    if (!isInstallMode(raw.mode) || typeof raw.prefix !== "string") {
      // Present-but-invalid must not be silently conflated with absent: the
      // caller falls through to legacy inference (papering over corruption)
      // or to an error that says "No install.json found" — false, and it
      // sends the operator down the wrong path.
      console.warn(
        `[install] ${path} exists but is not a valid install marker — ignoring it`,
      );
      return null;
    }
    return {
      mode: raw.mode,
      prefix: raw.prefix,
      installedBy:
        typeof raw.installedBy === "string" ? raw.installedBy : undefined,
      installedAt:
        typeof raw.installedAt === "string" ? raw.installedAt : undefined,
      previousRef:
        typeof raw.previousRef === "string" ? raw.previousRef : undefined,
      previousVersion:
        typeof raw.previousVersion === "string"
          ? raw.previousVersion
          : undefined,
    };
  } catch {
    console.warn(
      `[install] ${path} exists but is not parseable JSON — ignoring it`,
    );
    return null;
  }
}

export function writeInstallJson(bundleDir: string, info: InstallInfo): void {
  // Write-temp-then-rename: in source mode previousRef in this file is the
  // ONLY rollback record (bundle mode at least has the physical .previous
  // dir) — a torn write (crash / ENOSPC mid-write) must not leave
  // unparseable JSON where the rollback state used to be.
  const target = join(bundleDir, INSTALL_JSON);
  const tmp = `${target}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(info, null, 2)}\n`);
  renameSync(tmp, target);
}

// How many parent directories the source-marker walk inspects. A managed
// clone's entry script sits at <root>/packages/cli/src/index.ts — 3 levels —
// but a future layout shuffle shouldn't silently break resolution, and an
// unbounded walk would read markers from unrelated ancestor directories.
const SOURCE_MARKER_WALK_LIMIT = 10;

/**
 * Resolve the install this process is running from. `scriptPath` is
 * process.argv[1] (parameterized for tests).
 *
 * Resolution order:
 *   1. install.json next to the entry script → trust the marker.
 *   2. Legacy layout <prefix>/share/autonomos → bundle mode, derived prefix
 *      (installs made before the marker existed).
 *   3. A SOURCE-mode marker in a parent directory (bounded walk): a managed
 *      clone's marker lives at the repo ROOT while the entry script runs
 *      from packages/cli/src/ — writing it next to the script would dirty
 *      the git tree the upgrade flow requires clean. Only mode "source" is
 *      accepted from the walk; a bundle marker above the script is a
 *      misconfiguration, not an install.
 *   4. Anything else → throw with instructions. NEVER guess. A plain dev
 *      checkout has no marker anywhere and lands here by design.
 */
export function resolveInstall(
  scriptPath: string | undefined = process.argv[1],
): ResolvedInstall {
  if (!scriptPath) {
    throw new Error("Cannot resolve install: process.argv[1] is missing");
  }
  const bundleDir = pathResolve(scriptPath, "..");

  const marker = readInstallJson(bundleDir);
  if (marker) return { bundleDir, info: marker, source: "marker" };

  // Legacy arm: bundle installs made before install.json existed.
  if (
    basename(bundleDir) === "autonomos" &&
    basename(dirname(bundleDir)) === "share"
  ) {
    return {
      bundleDir,
      source: "legacy-layout",
      info: { mode: "bundle", prefix: dirname(dirname(bundleDir)) },
    };
  }

  // Source-marker walk: a managed clone marks its repo root.
  let dir = dirname(bundleDir);
  for (let i = 0; i < SOURCE_MARKER_WALK_LIMIT; i++) {
    const found = readInstallJson(dir);
    if (found?.mode === "source") {
      return { bundleDir: dir, info: found, source: "marker" };
    }
    const parent = dirname(dir);
    if (parent === dir) break; // filesystem root
    dir = parent;
  }

  throw new Error(
    `Cannot determine install shape for: ${scriptPath}\n` +
      `No ${INSTALL_JSON} found in ${bundleDir} (or a source-mode marker in ` +
      `its parents) and the layout doesn't match a bundle install ` +
      `(<prefix>/share/autonomos).\n` +
      `- Installed via curl|bash? Re-run the installer to record the marker.\n` +
      `- Deployed as a managed clone? Re-run scripts/install-source.sh.\n` +
      `- Running from a dev checkout? Update with: git pull && make prod`,
  );
}
