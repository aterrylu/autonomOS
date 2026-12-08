// Must stay the first import: isolates HOME before shared.ts reads it.
import "./helpers/isolated-home-first.js";

/**
 * Antigravity CLI inbound (ADR-170): delivery through agy's own language
 * server, with a truthful accept, and the paste fallback. The fake server
 * answers like agy 1.5.23 did (measured): 200 only for the right CSRF token
 * AND a conversation it knows, 401 for a wrong token, 404 for an unknown
 * conversation.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { UUID } from "@autonomos/core";
import { redactArgForLog } from "../agents/runtime.js";
import {
  _resetCacheForTesting,
  buildAgent,
  getAgent,
  insertAgent,
  patchAgent,
} from "../agents/store.js";
import {
  _resetConfigDirForTesting,
  _setConfigDirForTesting,
} from "../configDir.js";
import {
  _setAgyTimingsForTesting,
  type AgyDeliveryResult,
  attachAgyPty,
  deliverToAgy,
  disposeAgyInbound,
} from "../gateway/agyControl.js";
import {
  _setDeliveryAckWindowForTesting,
  type RouteMeta,
  routeMessage,
} from "../gateway/router.js";
import { csrfFlagVerdict } from "../providers/agyFlags.js";
import {
  _primeAgyFlagForTesting,
  AGY_OSC9_DIALOG,
  AGY_OSC9_READY,
  agyInboundFlags,
  agyLogFile,
  noteAgyOsc9,
  prepareAgyInbound,
} from "../providers/agyInbound.js";
import {
  clearAgentState,
  getNotifications,
  type HookEvent,
  ingestHookEvent,
} from "../routes/hooks.js";

const CONV = "c0ffee00-1111-4222-8333-444455556666";
let BIN = "";

// ── A fake agy language server ────────────────────────────────────────────

interface Req {
  path: string;
  token: string | undefined;
  body: { cascadeId?: string; items?: { text: string }[] };
}
let server: Server;
let port = 0;
let reqs: Req[] = [];
/** What it does with a well-formed request: accept, refuse, or hang. */
let behavior: "agy" | 404 | 500 | "hang" = "agy";
/** The token and conversation the "agy process" knows. */
let knownToken = "";
let knownConversation = CONV;

function startServer(): Promise<void> {
  reqs = [];
  behavior = "agy";
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      const token = req.headers["x-antigravity-csrf-token"] as string;
      reqs.push({ path: req.url ?? "", token, body });
      if (behavior === "hang") return; // never answers
      res.setHeader("content-type", "application/json");
      if (behavior !== "agy") {
        res.statusCode = behavior;
        return res.end("{}");
      }
      if (token !== knownToken) {
        res.statusCode = 401;
        return res.end('{"code":"unauthenticated"}');
      }
      if (body.cascadeId !== knownConversation) {
        res.statusCode = 404;
        return res.end('{"code":"not_found"}');
      }
      res.end("{}");
    });
  });
  return new Promise((r) =>
    server.listen(0, "127.0.0.1", () => {
      port = (server.address() as AddressInfo).port;
      r();
    }),
  );
}

// ── Fixtures ──────────────────────────────────────────────────────────────

let dir: string;
const agents: string[] = [];

function seedAgy(name: string, bound = true): string {
  const id = randomUUID() as UUID;
  insertAgent(
    buildAgent({
      id,
      name,
      workingDirectory: "/tmp",
      provider: "antigravity",
      providerSessionId: id,
      permissionMode: "ask",
      status: "running",
    }),
  );
  if (bound) patchAgent(id, { providerThreadId: CONV });
  agents.push(id);
  return id;
}

/** Prepare like a spawn does, then have "agy" log its port. */
function spawnAgy(id: string, opts: { logPort?: boolean } = {}): string {
  prepareAgyInbound(id, BIN);
  const flag = agyInboundFlags(id).find((f) => f.startsWith("--csrf_token="));
  knownToken = flag?.split("=")[1] ?? "";
  if (opts.logPort !== false) {
    writeFileSync(
      agyLogFile(id),
      `I1204 language_server.go:1] Language server listening on random port at ${port} for HTTP\n`,
    );
  }
  return knownToken;
}

const event = (id: string, e: Record<string, unknown>) =>
  ingestHookEvent(id, e as unknown as HookEvent, getAgent(id));
/** What agy does when a tool needs approval: PreToolUse for the step, then
 *  the OSC 9 (which the runtime turns into a permission-prompt Notification). */
function openDialog(id: string, step = 1): void {
  event(id, {
    hook_event_name: "PreToolUse",
    tool_name: "run_command",
    stepIdx: step,
  });
  noteAgyOsc9(id, AGY_OSC9_DIALOG);
  event(id, {
    hook_event_name: "Notification",
    notification_type: "permission_prompt",
  });
}
const closeDialog = (id: string, step = 1) =>
  event(id, {
    hook_event_name: "PostToolUse",
    tool_name: "run_command",
    stepIdx: step,
  });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function within<T>(p: Promise<T>, ms: number): Promise<T | "pending"> {
  return Promise.race([p, sleep(ms).then(() => "pending" as const)]);
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "agy-inbound-"));
  _setConfigDirForTesting(dir);
  _resetCacheForTesting();
  BIN = join(dir, "agy-fake-binary");
  _primeAgyFlagForTesting(BIN, true);
  knownConversation = CONV;
  _setAgyTimingsForTesting({
    portWaitMs: 60_000,
    rpcTimeoutMs: 150,
    retryMinMs: 15,
    retryMaxMs: 40,
    holdPollMs: 15,
    enterDelayMs: 5,
    stuckNoticeMs: 60_000,
  });
  await startServer();
});
afterEach(async () => {
  for (const id of agents.splice(0)) {
    disposeAgyInbound(id);
    clearAgentState(id);
  }
  _setDeliveryAckWindowForTesting();
  await new Promise((r) => server.close(r));
  server.closeAllConnections?.();
  _resetConfigDirForTesting();
  _resetCacheForTesting();
  rmSync(dir, { recursive: true, force: true });
});

// ── The accept is truthful ────────────────────────────────────────────────

describe("delivery through agy's language server", () => {
  it("is accepted only on agy's 200, carrying our token and the bound conversation", async () => {
    const id = seedAgy("Ada");
    const token = spawnAgy(id);
    const r = await within(deliverToAgy(id, "hello"), 2_000);
    assert.deepEqual(r, { delivered: true, via: "rpc" });
    assert.equal(reqs.length, 1);
    assert.match(
      reqs[0].path,
      /LanguageServerService\/SendUserCascadeMessage$/,
    );
    assert.equal(reqs[0].token, token);
    assert.deepEqual(reqs[0].body, {
      cascadeId: CONV,
      items: [{ text: "hello" }],
    });
  });

  for (const [label, setup] of [
    [
      "a 404 (agy doesn't know the conversation)",
      () => {
        knownConversation = "another-conversation";
      },
    ],
    [
      "a 401 (agy refused the token)",
      () => {
        knownToken = "not-ours";
      },
    ],
    [
      "a 500",
      () => {
        behavior = 500;
      },
    ],
    [
      "a hung server (timeout)",
      () => {
        behavior = "hang";
      },
    ],
  ] as const) {
    it(`${label} is NOT delivered: retried, never reported accepted`, async () => {
      const id = seedAgy("Bea");
      spawnAgy(id);
      setup();
      const p = deliverToAgy(id, "hi");
      assert.equal(await within(p, 400), "pending");
      assert.ok(reqs.length >= 2, `retried (${reqs.length} tries)`);
      // agy recovers: the SAME message lands, once.
      knownConversation = CONV;
      behavior = "agy";
      knownToken = reqs[0].token ?? "";
      assert.deepEqual(await within(p, 2_000), {
        delivered: true,
        via: "rpc",
      });
    });
  }

  it("sends nothing before the conversation is bound, then delivers", async () => {
    const id = seedAgy("Cy", false);
    spawnAgy(id);
    const p = deliverToAgy(id, "early");
    assert.equal(await within(p, 150), "pending");
    assert.equal(reqs.length, 0);
    patchAgent(id, { providerThreadId: CONV });
    assert.deepEqual(await within(p, 2_000), { delivered: true, via: "rpc" });
  });

  it("waits for agy to log its port, then delivers", async () => {
    const id = seedAgy("Dee");
    spawnAgy(id, { logPort: false });
    const p = deliverToAgy(id, "x");
    assert.equal(await within(p, 150), "pending");
    writeFileSync(
      agyLogFile(id),
      `listening on random port at ${port} for HTTP\n`,
    );
    assert.deepEqual(await within(p, 2_000), { delivered: true, via: "rpc" });
  });

  it("a killed agent settles what's queued as NOT delivered, with a notice", async () => {
    const id = seedAgy("Eve");
    spawnAgy(id);
    behavior = 404;
    const p = deliverToAgy(id, "x");
    disposeAgyInbound(id);
    const r = (await within(p, 500)) as AgyDeliveryResult;
    assert.equal(r.delivered, false);
    assert.ok(
      getNotifications(id).some((n) =>
        /dropped undelivered/.test(n.message ?? ""),
      ),
    );
  });

  it("delivers in order, one at a time", async () => {
    const id = seedAgy("Fay");
    spawnAgy(id);
    const rs = await Promise.all(
      ["1", "2", "3"].map((t) => deliverToAgy(id, t)),
    );
    assert.ok(rs.every((r) => r.delivered));
    assert.deepEqual(
      reqs.map((q) => q.body.items?.[0].text),
      ["1", "2", "3"],
    );
  });
});

// ── The router tells the sender the truth ─────────────────────────────────

describe("routeMessage → an Antigravity CLI agent", () => {
  it("null (accepted) on agy's 200", async () => {
    const id = seedAgy("Gus");
    const sender = seedAgy("Sender");
    spawnAgy(id);
    assert.equal(await routeMessage("agent://Gus", "hi", sender), null);
    assert.match(reqs[0].body.items?.[0].text ?? "", /hi/);
  });

  it("NOT delivered, and don't re-send, while agy refuses", async () => {
    const id = seedAgy("Hal");
    const sender = seedAgy("Sender2");
    spawnAgy(id);
    behavior = 404;
    _setDeliveryAckWindowForTesting(120);
    const err = await routeMessage("agent://Hal", "hi", sender);
    assert.match(err ?? "", /NOT delivered/);
    assert.match(err ?? "", /do NOT re-send/);
  });
});

// ── Fallback: typed into the terminal, held while a dialog is open ────────

describe("paste fallback", () => {
  function fakePty() {
    const writes: string[] = [];
    return { writes, pty: { write: (d: string) => void writes.push(d) } };
  }

  it("a binary without --csrf_token: no flag on argv, a loud notice, and messages are typed", async () => {
    _primeAgyFlagForTesting(BIN, false);
    const id = seedAgy("Ivy");
    const sender = seedAgy("Sender3");
    const notices = prepareAgyInbound(id, BIN);
    const flags = agyInboundFlags(id);
    assert.ok(
      !flags.some((f) => f.startsWith("--csrf_token")),
      flags.join(" "),
    );
    assert.ok(flags.includes("--log-file"));
    assert.ok(
      notices.some((n) => /no longer accepts --csrf_token/.test(n)),
      "the operator is told, on this agent",
    );
    const { writes, pty } = fakePty();
    attachAgyPty(id, pty);
    const meta: RouteMeta = {};
    assert.equal(
      await routeMessage("agent://Ivy", "typed", sender, meta),
      null,
    );
    assert.match(meta.note ?? "", /typed into "Ivy"'s terminal/);
    assert.equal(reqs.length, 0, "never dials the API without a token");
    assert.match(writes[0], /^\x1b\[200~[\s\S]*typed[\s\S]*\x1b\[201~$/);
    assert.equal(writes[1], "\r");
  });

  it("holds the paste while an approval dialog is open, then types it", async () => {
    _primeAgyFlagForTesting(BIN, false);
    const id = seedAgy("Jo");
    prepareAgyInbound(id, BIN);
    const { writes, pty } = fakePty();
    attachAgyPty(id, pty);
    openDialog(id);
    const p = deliverToAgy(id, "wait for it");
    assert.equal(await within(p, 200), "pending");
    assert.deepEqual(writes, [], "nothing typed while the dialog is open");
    closeDialog(id);
    assert.deepEqual(await within(p, 1_000), {
      delivered: true,
      via: "paste",
    });
    assert.equal(writes.length, 2);
  });

  it("an Enter is held if a dialog opens right after the paste", async () => {
    _primeAgyFlagForTesting(BIN, false);
    _setAgyTimingsForTesting({ enterDelayMs: 80 });
    const id = seedAgy("Kit");
    prepareAgyInbound(id, BIN);
    const { writes, pty } = fakePty();
    attachAgyPty(id, pty);
    const p = deliverToAgy(id, "msg");
    await sleep(30); // pasted, Enter not yet written
    assert.equal(writes.length, 1);
    openDialog(id);
    assert.equal(await within(p, 250), "pending");
    assert.equal(writes.length, 1, "the Enter would answer the dialog");
    closeDialog(id);
    assert.equal(
      ((await within(p, 1_000)) as AgyDeliveryResult).delivered,
      true,
    );
    assert.equal(writes[1], "\r");
  });

  it("a late hook can't reopen the gate while agy's dialog is open (hook-order race)", async () => {
    _primeAgyFlagForTesting(BIN, false);
    const id = seedAgy("Max");
    prepareAgyInbound(id, BIN);
    const { writes, pty } = fakePty();
    attachAgyPty(id, pty);
    openDialog(id, 3);
    // A hook delivered late flips the derived status away from needs_input...
    event(id, { hook_event_name: "PreToolUse", tool_name: "view_file" });
    // ...and a PostToolUse of an EARLIER step lands after the dialog opened.
    closeDialog(id, 2);
    const p = deliverToAgy(id, "careful");
    assert.equal(await within(p, 200), "pending");
    assert.deepEqual(
      writes,
      [],
      "agy's own signal still says the dialog is open",
    );
    closeDialog(id, 3); // the dialog's own step finished: it's gone
    assert.equal(
      ((await within(p, 1_000)) as AgyDeliveryResult).delivered,
      true,
    );
  });

  it("agy's 'ready for input' closes the dialog too", async () => {
    _primeAgyFlagForTesting(BIN, false);
    const id = seedAgy("Ned");
    prepareAgyInbound(id, BIN);
    const { writes, pty } = fakePty();
    attachAgyPty(id, pty);
    noteAgyOsc9(id, AGY_OSC9_DIALOG);
    const p = deliverToAgy(id, "x");
    assert.equal(await within(p, 150), "pending");
    assert.deepEqual(writes, []);
    noteAgyOsc9(id, AGY_OSC9_READY);
    assert.equal(
      ((await within(p, 1_000)) as AgyDeliveryResult).delivered,
      true,
    );
  });

  it("agy never logging its port switches to the fallback, loudly", async () => {
    _setAgyTimingsForTesting({ portWaitMs: 60 });
    const id = seedAgy("Lu");
    spawnAgy(id, { logPort: false });
    const { writes, pty } = fakePty();
    attachAgyPty(id, pty);
    const r = await within(deliverToAgy(id, "late"), 2_000);
    assert.deepEqual(r, { delivered: true, via: "paste" });
    assert.equal(writes.length, 2);
    assert.ok(
      getNotifications(id).some((n) =>
        /never reported its local API port/.test(n.message ?? ""),
      ),
    );
  });

  it("an agent that never links a conversation (no prompt, no hooks) falls back to typing, loudly", async () => {
    _setAgyTimingsForTesting({ portWaitMs: 60 });
    const id = seedAgy("Mo", false);
    spawnAgy(id); // the port IS logged: only the conversation is missing
    const { writes, pty } = fakePty();
    attachAgyPty(id, pty);
    const r = await within(deliverToAgy(id, "first words"), 2_000);
    assert.deepEqual(r, { delivered: true, via: "paste" });
    assert.equal(reqs.length, 0, "nothing was sent to agy's API unbound");
    assert.equal(writes.length, 2);
    assert.ok(
      getNotifications(id).some((n) =>
        /hasn't reported which conversation/.test(n.message ?? ""),
      ),
    );
  });
});

// ── Small pure pieces ─────────────────────────────────────────────────────

describe("flag check + log redaction", () => {
  it("reads agy's answers to the flag check (measured on 1.5.23)", () => {
    assert.equal(csrfFlagVerdict(0, "Usage of agy:"), true);
    assert.equal(
      csrfFlagVerdict(2, "flags provided but not defined: -csrf_token\nUsage"),
      false,
    );
    assert.equal(
      csrfFlagVerdict(2, "flags provided but not defined: -other"),
      null,
    );
    assert.equal(csrfFlagVerdict(-1, ""), null);
  });

  it("the token never reaches the server log", () => {
    assert.equal(redactArgForLog("--csrf_token=deadbeef"), "--csrf_token=…");
  });
});
