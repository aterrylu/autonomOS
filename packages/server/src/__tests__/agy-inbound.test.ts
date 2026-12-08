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
import { mintAgentToken } from "../agentCredentials.js";
import {
  _setProcTableReaderForTesting,
  hookFromPty,
  notePtyPid,
  type Proc,
} from "../agents/hookAncestry.js";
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
  hooksIngestRouter,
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
async function spawnAgy(
  id: string,
  opts: { logPort?: boolean } = {},
): Promise<string> {
  await prepareAgyInbound(id, BIN);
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

function fakePty() {
  const writes: string[] = [];
  return { writes, pty: { write: (d: string) => void writes.push(d) } };
}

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
    const token = await spawnAgy(id);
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
      await spawnAgy(id);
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
    await spawnAgy(id);
    const p = deliverToAgy(id, "early");
    assert.equal(await within(p, 150), "pending");
    assert.equal(reqs.length, 0);
    patchAgent(id, { providerThreadId: CONV });
    assert.deepEqual(await within(p, 2_000), { delivered: true, via: "rpc" });
  });

  it("waits for agy to log its port, then delivers", async () => {
    const id = seedAgy("Dee");
    await spawnAgy(id, { logPort: false });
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
    await spawnAgy(id);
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
    await spawnAgy(id);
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
    await spawnAgy(id);
    assert.equal(await routeMessage("agent://Gus", "hi", sender), null);
    assert.match(reqs[0].body.items?.[0].text ?? "", /hi/);
  });

  it("NOT delivered, and don't re-send, while agy refuses", async () => {
    const id = seedAgy("Hal");
    const sender = seedAgy("Sender2");
    await spawnAgy(id);
    behavior = 404;
    _setDeliveryAckWindowForTesting(120);
    const err = await routeMessage("agent://Hal", "hi", sender);
    assert.match(err ?? "", /NOT delivered/);
    assert.match(err ?? "", /do NOT re-send/);
  });
});

// ── Fallback: typed into the terminal, held while a dialog is open ────────

describe("paste fallback", () => {
  it("a binary without --csrf_token: no flag on argv, a loud notice, and messages are typed", async () => {
    _primeAgyFlagForTesting(BIN, false);
    const id = seedAgy("Ivy");
    const sender = seedAgy("Sender3");
    const notices = await prepareAgyInbound(id, BIN);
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
    await prepareAgyInbound(id, BIN);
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
    await prepareAgyInbound(id, BIN);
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
    await prepareAgyInbound(id, BIN);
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
    await prepareAgyInbound(id, BIN);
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
    await spawnAgy(id, { logPort: false });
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
    await spawnAgy(id); // the port IS logged: only the conversation is missing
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

// ── Robustness (polish) ───────────────────────────────────────────────────

describe("holds and failures are reported, and recover", () => {
  it("agy's 'ready for input' beats a stale needs_input status; a new tool step re-arms the status", async () => {
    _primeAgyFlagForTesting(BIN, false);
    const id = seedAgy("Ola");
    await prepareAgyInbound(id, BIN);
    const { writes, pty } = fakePty();
    attachAgyPty(id, pty);
    // The status says a dialog is up, but agy's own OSC never arrived.
    const prompt = () =>
      event(id, {
        hook_event_name: "Notification",
        notification_type: "permission_prompt",
      });
    prompt();
    const p = deliverToAgy(id, "one");
    assert.equal(await within(p, 150), "pending");
    noteAgyOsc9(id, AGY_OSC9_READY); // agy: at the prompt
    assert.deepEqual(await within(p, 1_000), {
      delivered: true,
      via: "paste",
    });
    // A tool step after "ready": the status half holds again.
    event(id, { hook_event_name: "PreToolUse", stepIdx: 7 });
    prompt();
    const before = writes.length;
    const q = deliverToAgy(id, "two");
    assert.equal(await within(q, 150), "pending");
    assert.equal(writes.length, before, "nothing typed into a possible dialog");
  });

  it("a long hold behind a dialog tells the operator once", async () => {
    _primeAgyFlagForTesting(BIN, false);
    _setAgyTimingsForTesting({ holdNoticeMs: 40 });
    const id = seedAgy("Pia");
    await prepareAgyInbound(id, BIN);
    attachAgyPty(id, fakePty().pty);
    openDialog(id);
    const p = deliverToAgy(id, "patience");
    assert.equal(await within(p, 250), "pending");
    const waiting = getNotifications(id).filter((n) =>
      /are waiting: an approval dialog is open/.test(n.message ?? ""),
    );
    assert.equal(waiting.length, 1);
  });

  it("a stuck streak names agy's answer, and recovery is reported", async () => {
    _setAgyTimingsForTesting({ stuckNoticeMs: 30 });
    const id = seedAgy("Quin");
    await spawnAgy(id);
    behavior = 500;
    const p = deliverToAgy(id, "x");
    assert.equal(await within(p, 250), "pending");
    assert.ok(
      getNotifications(id).some((n) =>
        /aren't landing: .*HTTP 500: \{\}/.test(n.message ?? ""),
      ),
      JSON.stringify(getNotifications(id).map((n) => n.message)),
    );
    behavior = "agy";
    assert.deepEqual(await within(p, 2_000), { delivered: true, via: "rpc" });
    assert.ok(
      getNotifications(id).some((n) => /landing again/.test(n.message ?? "")),
    );
  });
});

// ── Only the agent's own agy binds ────────────────────────────────────────

describe("conversation binding: only the agent's own agy", () => {
  const AGY = "/opt/agy/bin/agy";
  const PTY = 1000;
  /** The agent's agy (1000) ran a shell (1500) that started a child agy
   *  (2000); hooks run straight from agy, or through a sh. */
  const table = new Map<number, Proc>([
    [1, { ppid: 0, comm: "launchd" }],
    [900, { ppid: 1, comm: "node" }],
    [PTY, { ppid: 900, comm: AGY }],
    [1100, { ppid: PTY, comm: "/bin/sh" }],
    [1500, { ppid: PTY, comm: "/bin/zsh" }],
    [2000, { ppid: 1500, comm: AGY }],
    [2100, { ppid: 2000, comm: "/bin/sh" }],
    [3000, { ppid: PTY, comm: AGY }], // a child agy exec'd with no shell
  ]);

  it("hookFromPty: the PTY's agy (directly or via a shell) yes; a child agy no", () => {
    assert.equal(hookFromPty(table, PTY, PTY), true);
    assert.equal(hookFromPty(table, PTY, 1100), true);
    assert.equal(hookFromPty(table, PTY, 2000), false);
    assert.equal(hookFromPty(table, PTY, 2100), false);
    assert.equal(hookFromPty(table, PTY, 3000), false);
    assert.equal(hookFromPty(table, 4242, PTY), null, "PTY gone: can't tell");
    assert.equal(hookFromPty(table, PTY, 77), null, "hook pid gone");
    // Never refuse without a nearer agy: deep or detached chains can't tell.
    const deep = new Map(table);
    deep.set(5000, { ppid: 5001, comm: "a" });
    deep.set(5001, { ppid: 5002, comm: "b" });
    deep.set(5002, { ppid: 5003, comm: "c" });
    deep.set(5003, { ppid: 5004, comm: "d" });
    deep.set(5004, { ppid: 5005, comm: "e" });
    deep.set(5005, { ppid: PTY, comm: "f" });
    deep.set(6000, { ppid: 1, comm: "/bin/sh" });
    assert.equal(hookFromPty(deep, PTY, 5000), null, "too deep: can't tell");
    assert.equal(hookFromPty(deep, PTY, 6000), null, "detached: can't tell");
  });

  const start = (conversationId: string, workspace = "/tmp") => ({
    hookEventName: "SessionStart",
    conversationId,
    cwd: workspace,
    workspacePaths: [workspace],
  });
  const post = (id: string, body: object, ppid?: number) =>
    hooksIngestRouter.request(`/${id}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Agent-Token": mintAgentToken(id),
        ...(ppid ? { "X-Hook-Ppid": String(ppid) } : {}),
      },
      body: JSON.stringify(body),
    });
  const NEW = "deadbeef-0000-4000-8000-000000000001";

  afterEach(() => _setProcTableReaderForTesting(undefined));

  it("a child agy's SessionStart can't take the agent over", async () => {
    _setProcTableReaderForTesting(async () => table);
    const id = seedAgy("Rae");
    notePtyPid(id, PTY);
    await post(id, start(NEW), 2100);
    await post(id, start(NEW), 2100);
    assert.equal(getAgent(id)?.providerThreadId, CONV, "still the agent's own");
    const told = getNotifications(id).filter((n) =>
      /started another Antigravity CLI process/.test(n.message ?? ""),
    );
    assert.equal(told.length, 1, "told once");
  });

  it("the agent's own agy starting a new conversation rebinds, and says so", async () => {
    _setProcTableReaderForTesting(async () => table);
    const id = seedAgy("Sol");
    notePtyPid(id, PTY);
    await post(id, start(NEW), 1100);
    assert.equal(getAgent(id)?.providerThreadId, NEW);
    assert.ok(
      getNotifications(id).some((n) =>
        /started a new Antigravity CLI conversation/.test(n.message ?? ""),
      ),
    );
  });

  it("can't tell (an older relay sends no pid): binds as before", async () => {
    _setProcTableReaderForTesting(async () => table);
    const id = seedAgy("Tam", false);
    notePtyPid(id, PTY);
    await post(id, start(NEW));
    assert.equal(getAgent(id)?.providerThreadId, NEW);
  });

  it("a SessionStart from another folder names both folders, once", async () => {
    const id = seedAgy("Uma", false);
    await post(id, start(NEW, "/somewhere/else"));
    await post(id, start(NEW, "/somewhere/else"));
    assert.equal(getAgent(id)?.providerThreadId, undefined);
    const told = getNotifications(id).filter((n) =>
      /reported its workspace as \/somewhere\/else, but the agent's folder is \/tmp/.test(
        n.message ?? "",
      ),
    );
    assert.equal(told.length, 1);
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
