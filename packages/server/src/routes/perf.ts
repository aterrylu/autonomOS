// DEV/PERF ONLY route — mounted by run.ts only in perf-harness mode
// (AUTONOMOS_PERF=1 AND a loopback bind; see run.ts's perfMode).
// Lets the L2 Playwright harness register synthetic terminal sessions (so the
// REAL dashboard lists + opens them) and fire deterministic Ink-style bursts
// through the REAL terminal WS path, so in-browser render cost can be measured.
// Never mounted in production (env-gated), and writes only to the isolated
// AUTONOMOS_CONFIG_DIR the harness sets.

import {
  defaultRuntimePermission,
  type Provider,
  type UUID,
} from "@autonomos/core";
import { Hono } from "hono";
import { writeAgentTokenFile } from "../agentCredentials.js";
import {
  _appendToReplayBufferForTesting,
  _registerSyntheticAttachment,
  getAttachment,
} from "../agents/runtime.js";
import { insertAgent } from "../agents/store.js";
import { FakePty } from "../perf/fake-pty.js";
import { buildBurst, burstBytes, DEFAULT_BURST } from "../perf/ink-burst.js";

const ptys = new Map<string, FakePty>();

export const perfRouter = new Hono();

const SYNTHETIC_PROVIDERS = new Set<string>([
  "claude-code",
  "codex",
  "gemini-cli",
] satisfies Provider[]);

perfRouter.get("/health", (c) => c.json({ ok: true, sessions: ptys.size }));

/** Block the event loop for `ms` (capped at 5s): a deterministic stand-in for
 *  a transient server stall (GC, boot, a spawn burst), so the statusline load
 *  test can prove agents ride one out without reading "offline". */
perfRouter.post("/stall", (c) => {
  const ms = Math.min(5_000, Math.max(0, Number(c.req.query("ms")) || 0));
  const until = performance.now() + ms;
  while (performance.now() < until) {
    // busy-wait on purpose: the point is to hold the loop
  }
  return c.json({ ok: true, ms });
});

function scaledBurst(mb: number | undefined): string[] {
  const totalBytes =
    mb !== undefined && Number.isFinite(mb) && mb > 0
      ? Math.round(mb * 1024 * 1024)
      : DEFAULT_BURST.totalBytes;
  return buildBurst({ ...DEFAULT_BURST, totalBytes });
}

/** Register a synthetic session: store record (so the dashboard lists it) +
 *  attachment backed by a FakePty (so the terminal WS streams from it).
 *  Optional `seedMb` immediately emits a burst BEFORE any client connects —
 *  that fills the server-side scrollback (`outputBuffer`) so the next WS
 *  connect exercises the reconnect-REPLAY path, which is what the
 *  agent-switch benchmark measures. */
perfRouter.post("/session", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    id?: string;
    name?: string;
    seedMb?: number;
    provider?: string;
    workingDirectory?: string;
  };
  // Which runtime the synthetic session claims to be (its icon, its status
  // vocabulary). The README hero script uses this for a scripted Codex pane
  // and a Gemini org-chart node, so it needs no real CLI or login (#551).
  const provider = body.provider ?? "claude-code";
  if (!SYNTHETIC_PROVIDERS.has(provider))
    return c.json({ error: `unknown provider "${provider}"` }, 400);
  const id = (body.id ?? "00000000-0000-4000-8000-0000000000ff") as UUID;
  const name = body.name ?? "perf-burst";
  const now = Date.now();

  insertAgent({
    schemaVersion: 1,
    id,
    name,
    managerId: null,
    workingDirectory:
      typeof body.workingDirectory === "string" && body.workingDirectory
        ? body.workingDirectory
        : "/tmp",
    permission: defaultRuntimePermission(provider as Provider),
    status: "running",
    provider: provider as Provider,
    providerSessionId: id,
    startedAt: now,
    createdAt: now,
    updatedAt: now,
    version: 1,
  });

  // Idempotent: reuse + clear the replay buffer so each measurement run starts
  // from a known state (then re-seed if asked).
  let pty = ptys.get(id);
  if (pty) {
    const existing = getAttachment(id);
    if (existing) {
      existing.outputBuffer.length = 0;
      existing.outputSize = 0;
    }
  } else {
    pty = new FakePty();
    ptys.set(id, pty);
    _registerSyntheticAttachment(id, pty.asIPty());
  }

  // A per-agent token, as a real spawn mints: lets a harness pose this
  // session's status through the ordinary hook ingest (X-Agent-Token).
  writeAgentTokenFile(id);

  let seeded: { chunks: number; bytes: number } | undefined;
  if (body.seedMb !== undefined) {
    const burst = scaledBurst(body.seedMb);
    pty.emitBurst(burst);
    seeded = { chunks: burst.length, bytes: burstBytes(burst) };
  }

  return c.json({ id, name, provider, seeded });
});

/** Fire one burst into the session's PTY. Returns the chunk/byte counts so the
 *  client can assert it received the whole thing. Optional ?mb=N scales the
 *  burst (default ~1MB). */
perfRouter.post("/emit/:id", (c) => {
  const id = c.req.param("id");
  const pty = ptys.get(id);
  if (!pty) return c.json({ error: "session not registered" }, 404);

  // Number(undefined) is NaN, which scaledBurst already rejects.
  const burst = scaledBurst(Number(c.req.query("mb")));
  pty.emitBurst(burst);
  return c.json({ chunks: burst.length, bytes: burstBytes(burst) });
});

/** Raw scrollback chunks for ANY live attachment — REAL agents included, on
 *  purpose: the ADR-086 TUI forensics workflow captures a real gemini/codex
 *  stream here and replays it via /emit-raw. That means up to 1MB of a real
 *  agent's raw terminal output (which can include echoed secrets, ADR-067)
 *  is readable on this route — acceptable ONLY because perf mode is the
 *  trust boundary: opt-in, loopback-bind-only, auth-dropped surface where
 *  POST /api/agents is already reachable; this adds no reach beyond it.
 *  PTY chunk boundaries preserved. Never mounted outside perf mode. */
perfRouter.get("/buffer/:id", (c) => {
  const managed = getAttachment(c.req.param("id") as UUID);
  if (!managed) return c.json({ error: "no live attachment" }, 404);
  return c.json({
    chunks: managed.outputBuffer.length,
    bytes: managed.outputSize,
    // The runtime head-trims the buffer at its 1MB cap — a capture near the
    // cap has lost its start (possibly mid-escape state). Flagged so a replay
    // consumer knows the preamble may be missing.
    likelyTruncated: managed.outputSize > 900 * 1024,
    data: managed.outputBuffer,
  });
});

/** Pad a LIVE attachment's replay buffer with captured chunks (e.g. a real
 *  Codex stream from /buffer), past the 1MB cap, so its own startup bytes are
 *  trimmed away: the long-session state a reconnect replay must survive
 *  (ADR-135). Works on REAL agents (not only synthetic sessions). Nothing is
 *  written to the PTY or sent to viewers; only the next reconnect sees it. */
perfRouter.post("/pad-buffer/:id", async (c) => {
  const managed = getAttachment(c.req.param("id") as UUID);
  if (!managed) return c.json({ error: "no live attachment" }, 404);
  const body = (await c.req.json().catch(() => ({}))) as {
    data?: string[];
    repeat?: number;
  };
  if (!Array.isArray(body.data))
    return c.json({ error: "data[] required" }, 400);
  const repeat = Math.max(1, Math.floor(body.repeat ?? 1));
  for (let i = 0; i < repeat; i++) {
    for (const chunk of body.data) {
      _appendToReplayBufferForTesting(managed, chunk);
    }
  }
  return c.json({
    bytes: managed.outputSize,
    trimmed: managed.modes?.trimmed ?? false,
    altScreen: managed.modes?.live.inAltScreen() ?? false,
  });
});

/** Emit CAPTURED raw chunks (e.g. a real Codex/Gemini stream from /buffer)
 *  into a synthetic session — reproduces a TUI's exact sequence pattern with
 *  deep scrollback, without needing a long-lived real agent. Manual TUI
 *  forensics workflow (used for ADR-086): capture GET /buffer/:realId, then
 *  POST the chunks here with repeat>1. */
perfRouter.post("/emit-raw/:id", async (c) => {
  const pty = ptys.get(c.req.param("id"));
  if (!pty) return c.json({ error: "session not registered" }, 404);
  const body = (await c.req.json().catch(() => ({}))) as {
    data?: string[];
    repeat?: number;
  };
  if (!Array.isArray(body.data))
    return c.json({ error: "data[] required" }, 400);
  const repeat = Math.max(1, Math.floor(body.repeat ?? 1));
  for (let i = 0; i < repeat; i++) pty.emitBurst(body.data);
  return c.json({
    chunks: body.data.length * repeat,
    bytes: body.data.reduce((a, c2) => a + c2.length, 0) * repeat,
  });
});
