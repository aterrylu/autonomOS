/**
 * Gemini folder trust.
 *
 * In a folder it doesn't trust, Gemini 0.46 shows "Do you trust the files in
 * this folder?" and, until trusted, overrides any --approval-mode to "default"
 * (measured: a yolo agent ran as default). With Auto-Trust on the spawn sets
 * GEMINI_CLI_TRUST_WORKSPACE=true (process-scoped); with it off, a startup
 * notice says why the agent is waiting.
 *
 * The notice is checked against REAL Gemini output: the fixture is the raw PTY
 * byte stream of the dialog (fresh HOME, untrusted folder; temp path renamed),
 * so a needle that only matches an idealized render can't pass here.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  permissionFromLegacyMode,
  type ResolvedSpawnOptions,
} from "@autonomos/core";

// UNCONDITIONAL: workers inherit AUTONOMOS_CONFIG_DIR=<real dir> (#350).
process.env.AUTONOMOS_CONFIG_DIR = `/tmp/aos-gemini-trust-${randomUUID()}`;

// buildEnv asserts the control plane is ready (ADR-055); nothing connects here.
const { setServerPort, setAuthToken, setInternalSocketPath } = await import(
  "../serverState.js"
);
setServerPort(53925);
setAuthToken("test-token-gemini-trust-abcdef");
setInternalSocketPath(`/tmp/aos-gt-${randomUUID().slice(0, 8)}.sock`);
const { geminiCliProvider } = await import("../providers/gemini-cli.js");
const { createStartupNoticeScanner } = await import(
  "../agents/startupNotices.js"
);
const { updateSettings } = await import("../settings.js");

const REAL_DIALOG: string = JSON.parse(
  readFileSync(
    new URL("./fixtures/gemini-trust-dialog.json", import.meta.url),
    "utf8",
  ),
).output;

const notices = geminiCliProvider.startupNotices ?? [];

function scan(chunks: string[]): string[] {
  const fired: string[] = [];
  const feed = createStartupNoticeScanner(notices, (m) => fired.push(m));
  for (const c of chunks) feed(c);
  return fired;
}

function chunked(s: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
  return out;
}

describe("Gemini trust dialog notice (real render)", () => {
  it("declares a trust-dialog notice", () => {
    assert.equal(notices.length, 2);
    assert.ok(notices.some((n) => /runs as Ask/.test(n.message)));
  });

  it("fires exactly once on Gemini's real dialog output", () => {
    const fired = scan([REAL_DIALOG]);
    assert.equal(fired.length, 1);
    assert.match(fired[0], /runs as Ask/);
  });

  it("fires regardless of how the output is chunked", () => {
    for (const size of [1, 7, 64, 333]) {
      assert.equal(scan(chunked(REAL_DIALOG, size)).length, 1, `size ${size}`);
    }
  });

  it("fires even when the needle itself is split across chunks", () => {
    // Gemini repaints the dialog (three copies in this render), so a split of
    // the whole stream would still leave an intact later copy — vacuous. Use
    // only the output up to the SECOND copy: exactly one needle, then split it.
    const needle = "Do you trust the files in this folder?";
    const first = REAL_DIALOG.indexOf(needle);
    const once = REAL_DIALOG.slice(0, REAL_DIALOG.indexOf(needle, first + 1));
    assert.equal(once.split(needle).length - 1, 1, "precondition: one copy");
    for (let cut = first + 1; cut < first + needle.length; cut++) {
      assert.equal(
        scan([once.slice(0, cut), once.slice(cut)]).length,
        1,
        `cut at ${cut}`,
      );
    }
  });

  it("stays silent on Gemini's normal (trusted) screen", () => {
    const trusted = REAL_DIALOG.replaceAll(
      "Do you trust the files in this folder?",
      "Type your message or @path/to/file",
    );
    assert.equal(scan([trusted]).length, 0);
  });
});

describe("GEMINI_CLI_TRUST_WORKSPACE follows the Auto-Trust setting", () => {
  const env = () => geminiCliProvider.buildEnv(randomUUID(), "demo");
  const args = () =>
    geminiCliProvider.buildArgs({
      cwd: "/tmp",
      permission: permissionFromLegacyMode("gemini-cli", "bypass"),
      sessionId: randomUUID(),
    } as unknown as ResolvedSpawnOptions);

  it("Auto-Trust on: the workspace is trusted for the process, and the requested mode is still passed", () => {
    updateSettings({ autoTrust: true });
    assert.equal(env().GEMINI_CLI_TRUST_WORKSPACE, "true");
    assert.deepEqual(args().slice(0, 2), ["--approval-mode", "yolo"]);
  });

  it("Auto-Trust off: not set (the user answers Gemini's own dialog)", () => {
    updateSettings({ autoTrust: false });
    assert.equal(env().GEMINI_CLI_TRUST_WORKSPACE, undefined);
  });

  it("never puts a trust flag on argv — an older Gemini would refuse to start", () => {
    // Gemini parses argv strictly: an unknown flag is a startup failure, while
    // an unknown env var is ignored. So trust travels only in the env.
    for (const autoTrust of [true, false]) {
      updateSettings({ autoTrust });
      assert.ok(
        !args().some((a) => a.includes("trust")),
        `autoTrust=${autoTrust}`,
      );
    }
  });
});

describe("Gemini CLI personal-account cutoff notice (ADR-167)", () => {
  // The error as gemini-cli#28229 reports it (v0.49.0), styled and wrapped the
  // way Ink renders an error box: color escapes and a line break mid-sentence.
  const RENDER =
    "\x1b[31m✕ This client is no longer supported for Gemini Code Assist\r\n" +
    "  for individuals.\x1b[39m To continue using Gemini, please migrate to\r\n" +
    "  the Antigravity suite of products.\r\n";

  it("points at the Antigravity CLI runtime, once, however it's chunked", () => {
    for (const size of [1, 5, 40, RENDER.length]) {
      const fired = scan(chunked(RENDER, size));
      assert.equal(fired.length, 1, `size ${size}`);
      assert.match(fired[0], /Antigravity CLI/);
    }
  });

  it("stays quiet on the trust dialog", () => {
    assert.ok(scan([REAL_DIALOG]).every((m) => !/Antigravity/.test(m)));
  });
});
