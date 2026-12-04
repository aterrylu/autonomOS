/**
 * A WebSocket client that vanishes mid-handshake must not crash the server.
 *
 * Found by OrgChart on an isolated server: ~7 rapid agent kills with a
 * dashboard open crashed the process with an unhandled EPIPE from
 * @hono/node-ws's upgrade handler (`socket.end()` on a refused upgrade whose
 * peer was already gone), taking every live agent's PTY with it. See
 * upgradeSockets.ts. The real-socket cases run in a CHILD process because,
 * unfixed, they really do crash the process; the EPIPE-from-end() case is
 * pinned in-process with a socket whose write fails deterministically.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { readFileSync } from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { Duplex } from "node:stream";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createNodeWebSocket } from "@hono/node-ws";
import { Hono } from "hono";
import { attachWebSockets } from "../upgradeSockets.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, "fixtures", "upgrade-vanish-child.ts");

function run(mode: "raw" | "guarded") {
  return new Promise<{ code: number | null; out: string }>((resolve) => {
    const c = spawn(process.execPath, ["--import", "tsx", FIXTURE], {
      // tsx resolves from the server package, not the repo root.
      cwd: join(HERE, "..", ".."),
      env: { PATH: process.env.PATH, MODE: mode },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    const append = (d: Buffer) => {
      out += d;
    };
    c.stdout.on("data", append);
    c.stderr.on("data", append);
    const kill = setTimeout(() => c.kill("SIGKILL"), 20_000);
    c.on("exit", (code) => {
      clearTimeout(kill);
      resolve({ code, out });
    });
  });
}

describe("upgrade socket: a client that vanishes mid-handshake", () => {
  it("@hono/node-ws >= 1.3.2 survives the fixture even when wired directly (upstream fix)", async () => {
    // Through node-ws 1.3.0 this crashed with `Unhandled 'error' event …
    // ECONNRESET` (the bug attachWebSockets was written for). 1.3.2 attaches
    // its own socket 'error' handler before its await, so raw wiring now lives.
    // attachWebSockets stays as defense in depth: its own handler is proven
    // independently of node-ws by the EPIPE stand-in test below, and it still
    // answers non-websocket upgrades, which node-ws leaves open (see below).
    const { code, out } = await run("raw");
    assert.ok(out.includes("READY"), out);
    assert.equal(code, 0, out);
    assert.match(out, /ALIVE refused=25\b/, out);
  });

  it("through attachWebSockets the server stays alive", async () => {
    const { code, out } = await run("guarded");
    assert.equal(code, 0, out);
    // Every refusal ran: the window was really exercised, not slept past.
    assert.match(out, /ALIVE refused=25\b/, out);
  });

  it("node-ws's socket.end() on a refused upgrade hitting EPIPE is handled (OrgChart's exact crash)", async () => {
    // A stand-in for node-ws's listener: await (the guard/auth/route), then
    // end() the raw socket. The socket's write fails with EPIPE, as it does
    // when the peer is gone. Unguarded, that 'error' has no listener and is
    // thrown as an uncaught exception.
    const server = new EventEmitter();
    let ended = false;
    const inject = (s: EventEmitter) => {
      s.on("upgrade", async (_req: unknown, socket: Duplex) => {
        await new Promise((r) => setImmediate(r));
        socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        ended = true;
      });
    };
    attachWebSockets(server as never, inject, "test");
    const socket = new Duplex({
      read() {},
      write(_chunk, _enc, cb) {
        cb(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      },
    });
    const uncaught: unknown[] = [];
    const onUncaught = (e: unknown) => uncaught.push(e);
    process.on("uncaughtException", onUncaught);
    try {
      server.emit("upgrade", {}, socket, Buffer.alloc(0));
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      process.off("uncaughtException", onUncaught);
    }
    assert.ok(ended, "the refusal ran");
    assert.deepEqual(uncaught, [], "the EPIPE was handled, not thrown");
  });

  /** A real server: Hono + node-ws through attachWebSockets, with one
   *  accepting WebSocket route that echoes. */
  async function realServer() {
    const app = new Hono();
    const { upgradeWebSocket, injectWebSocket } = createNodeWebSocket({ app });
    app.get(
      "/ws/echo",
      upgradeWebSocket(() => ({
        onMessage(ev, ws) {
          ws.send(`echo:${ev.data}`);
        },
      })),
    );
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    attachWebSockets(server, injectWebSocket, "test");
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    return { server, port };
  }

  it("a real WebSocket through attachWebSockets still opens and works (the guard doesn't break upgrades)", async () => {
    const { server, port } = await realServer();
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/echo`);
      await once(ws, "open");
      ws.send("hi");
      const [msg] = (await once(ws, "message")) as [MessageEvent];
      assert.equal(msg.data, "echo:hi");
      ws.close();
    } finally {
      server.close();
    }
  });

  it("an upgrade whose URL node-ws can't parse is CLOSED, not leaked, and nothing is left unhandled", async () => {
    // Node's parser accepts `GET //[`. Through node-ws 1.3.0 its `new URL`
    // threw before it answered: unwrapped, an unhandled rejection plus a
    // socket never answered or closed. 1.3.2 resolves the target against the
    // Host and routes it (a 404 here), answering gracefully (end, not
    // destroy), so the client must READ to see the close.
    const { server, port } = await realServer();
    const rejections: unknown[] = [];
    const onRejection = (e: unknown) => rejections.push(e);
    process.on("unhandledRejection", onRejection);
    try {
      const s = net.connect(port, "127.0.0.1");
      s.on("error", () => {});
      await once(s, "connect");
      let reply = "";
      s.on("data", (d) => {
        reply += d;
      });
      s.write(
        "GET //[ HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\n" +
          "Connection: Upgrade\r\nSec-WebSocket-Version: 13\r\n" +
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
      );
      const closed = await Promise.race([
        once(s, "close").then(() => true),
        new Promise((r) => setTimeout(() => r(false), 3000)),
      ]);
      assert.equal(closed, true, "the server closed the socket");
      // Answered or destroyed, never left hanging; never upgraded.
      assert.doesNotMatch(
        reply,
        /^HTTP\/1\.1 101 /,
        `reply: ${JSON.stringify(reply)}`,
      );
      assert.deepEqual(rejections, [], "no unhandled rejection");
    } finally {
      process.off("unhandledRejection", onRejection);
      server.close();
    }
  });

  it("the refused non-websocket upgrade's server socket is DESTROYED even if the client never closes its side", async () => {
    // http.Server sockets are half-open capable and no server timeout applies
    // after an `upgrade`, so end() alone only sends our FIN: a client that
    // never sends its own keeps the server socket open for good.
    const { server, port } = await realServer();
    let serverSide: Duplex | undefined;
    // Runs after attachWebSockets' listener (registration order): observe only.
    server.on("upgrade", (_req, socket: Duplex) => {
      serverSide = socket;
    });
    try {
      const s = net.connect({ port, host: "127.0.0.1", allowHalfOpen: true });
      s.on("error", () => {});
      s.resume();
      await once(s, "connect");
      s.write(
        "GET /ws/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: h2c\r\n" +
          "Connection: Upgrade\r\n\r\n",
      );
      const deadline = Date.now() + 2000;
      while (!serverSide?.destroyed && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(serverSide, "the upgrade reached the server");
      assert.equal(
        serverSide.destroyed,
        true,
        "server socket still open against a half-open client",
      );
      s.destroy();
    } finally {
      server.close();
    }
  });

  it("a NON-websocket upgrade (e.g. h2c) is answered 400 and closed, not leaked", async () => {
    // @hono/node-ws 1.3.2 skips a non-websocket upgrade and only answers it
    // when its listener is the server's ONLY `upgrade` listener. Ours is
    // always registered first, so unhandled here the socket is never answered
    // or closed: a leaked descriptor per request, from any unauthenticated
    // client.
    const { server, port } = await realServer();
    try {
      const s = net.connect(port, "127.0.0.1");
      s.on("error", () => {});
      await once(s, "connect");
      let reply = "";
      s.on("data", (d) => {
        reply += d;
      });
      s.write(
        "GET /ws/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: h2c\r\n" +
          "Connection: Upgrade, HTTP2-Settings\r\nHTTP2-Settings: AAMAAABkAAQAAP__\r\n\r\n",
      );
      const closed = await Promise.race([
        once(s, "close").then(() => true),
        new Promise((r) => setTimeout(() => r(false), 3000)),
      ]);
      assert.equal(closed, true, "the server closed the socket");
      assert.match(
        reply,
        /^HTTP\/1\.1 400 /,
        `reply: ${JSON.stringify(reply)}`,
      );
    } finally {
      server.close();
    }
  });

  it("run.ts gives every listener WebSockets through attachWebSockets (no bare injectWebSocket)", () => {
    const src = readFileSync(join(HERE, "..", "run.ts"), "utf8");
    // node-ws's inject functions may only ever be passed to attachWebSockets.
    const bare = src.match(/\b(?:injectWebSocket|iInject)\(/g) ?? [];
    assert.deepEqual(bare, [], "a listener bypasses the upgrade-socket guard");
    assert.equal(
      (src.match(/attachWebSockets\(/g) ?? []).length,
      3,
      "public, --host extras, internal",
    );
  });
});
