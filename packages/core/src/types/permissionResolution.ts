/**
 * THE permission resolver (ADR-168): one pure function decides what an agent
 * runs, and says WHERE that came from. Every spawn path in the server reaches
 * it through `spawnAgent`, and the guard matrix
 * (`server/src/__tests__/permission-source-matrix.test.ts`) drives every path
 * against every source so a path that drops the operator's default goes red.
 *
 * Inputs are already in the runtime's canonical values (ADR-115); the caller
 * maps legacy shared-vocabulary modes with `permissionFromLegacyMode` and tells
 * us it did, so the SOURCE stays honest about which spelling was used.
 */

import type { Provider } from "./agent";
import {
  defaultRuntimePermission,
  type RuntimePermission,
} from "./runtimePermissions";

/**
 * Where an agent's permission came from, highest precedence first.
 *
 * - `explicit`: the caller passed the runtime's own values.
 * - `explicit-legacy`: the caller passed a deprecated shared-vocabulary mode
 *   (`ask`/`auto`/`plan`/`bypass`), mapped to exactly what it always ran.
 * - `record`: a resume — the existing agent's record stands.
 * - `template`: the template's canonical per-runtime pin.
 * - `template-legacy`: HISTORICAL — a template's deprecated shared-vocabulary
 *   mode decided this between ADR-168's first PR and its Q1 change. No spawn
 *   produces it now; records that hold it still load and display.
 * - `operator-default`: the operator's per-runtime default (Settings → Runtimes).
 * - `built-in`: nothing above applied; the runtime's built-in default.
 */
export const PERMISSION_SOURCES = [
  "explicit",
  "explicit-legacy",
  "record",
  "template",
  "template-legacy",
  "operator-default",
  "built-in",
] as const;
export type PermissionSource = (typeof PERMISSION_SOURCES)[number];

export interface PermissionResolutionInput {
  runtime: Provider;
  /** What the caller asked for, if anything (already in `runtime`'s values). */
  requested?: { permission: RuntimePermission; legacy: boolean };
  /**
   * The existing record's permission — ONLY on a resume of that record. A
   * fresh spawn, fork or adopt has no record to defer to.
   */
  record?: RuntimePermission;
  /** The template's canonical pin for `runtime`, if it has one. */
  template?: RuntimePermission;
  /** The operator's default for `runtime`; undefined when unset or unreadable. */
  operatorDefault?: RuntimePermission;
}

export interface PermissionResolution {
  permission: RuntimePermission;
  source: PermissionSource;
}

/**
 * explicit > record (resume) > template > operator default > built-in.
 *
 * A template ranks BELOW the record: a resume that says nothing changes
 * nothing (ADR-061). A fork is a new record, so it gets no `record` and lands
 * on the template / operator default like any fresh spawn.
 */
export function resolvePermission(
  input: PermissionResolutionInput,
): PermissionResolution {
  const { runtime, requested, record, template, operatorDefault } = input;
  const given = [requested?.permission, record, template, operatorDefault];
  if (given.some((p) => p !== undefined && p.runtime !== runtime))
    throw new Error(
      `resolvePermission: an input is in another runtime's values (want ${runtime})`,
    );
  if (requested)
    return {
      permission: requested.permission,
      source: requested.legacy ? "explicit-legacy" : "explicit",
    };
  if (record) return { permission: record, source: "record" };
  if (template) return { permission: template, source: "template" };
  if (operatorDefault)
    return { permission: operatorDefault, source: "operator-default" };
  return { permission: defaultRuntimePermission(runtime), source: "built-in" };
}

/** Human wording for a source, as the log and the dashboard show it. */
export function describePermissionSource(source: PermissionSource): string {
  switch (source) {
    case "explicit":
      return "asked for at spawn";
    case "explicit-legacy":
      return "asked for at spawn (deprecated permissionMode)";
    case "record":
      return "its own record";
    case "template":
      return "its template";
    case "template-legacy":
      return "its template (deprecated permissionMode)";
    case "operator-default":
      return "your default";
    case "built-in":
      return "the built-in default";
  }
}
