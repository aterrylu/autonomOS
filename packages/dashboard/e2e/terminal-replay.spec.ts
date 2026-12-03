import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { DecModeTracker } from "../../server/src/agents/terminalModes";
import { type MockAgent, mockApi } from "./mocks";
import { BEGIN, END, installTerminalSocket, openPaneAtBoot } from "./terminalHarness";

/**
 * CI regression guard for Terry's two terminal bugs (2026-10-01), in a REAL
 * xterm in a real Chromium (rAF runs, so wheel scrolling is real):
 *   A — "Codex panes freeze: I can't scroll" / after the first fix "the wheel
 *       walks my prompt history instead of scrolling the transcript".
 *   B — "a Claude terminal blacked out except the part that refreshes"
 *       (CLAUDE_CODE_NO_FLICKER=1).
 * Ground truth (ADR-135): xterm.js turns the wheel into ↑/↓ on ANY buffer
 * without scrollback (it ignores ?1007), and in Codex ↑ walks prompt history.
 * Codex 0.159 defaulted to the alternate screen, so it is now spawned inline
 * (tui.alternate_screen="never"): its transcript is xterm scrollback, the
 * wheel scrolls it, and NO bytes reach the agent. Claude no_flicker is an
 * alternate screen WITH mouse tracking: the wheel must reach Claude as mouse
 * reports. The mocked socket delivers exactly what the real server builds
 * (the same DecModeTracker preamble, begin/end markers) from REAL captured
 * streams.
 *
 * Mutation harness (each must FAIL a test, naming the symptom):
 *   E2E_OLD_REPLAY=1  pre-fix replay (no preamble, no geometry marker)
 *   E2E_FORCE_ALT=1   the wrong first fix: Codex replayed onto the alt screen
 */

const OLD = process.env.E2E_OLD_REPLAY === "1";
const FORCE_ALT = process.env.E2E_FORCE_ALT === "1";
const NOW = Date.now();

const fixture = (name: string): string[] =>
  JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL(
          `../../server/src/__tests__/fixtures/tui-stream-${name}.json`,
          import.meta.url,
        ),
      ),
      "utf8",
    ),
  );

/** What the server sends a pane on connect, given a buffer the 1MB trim cut
 *  at `cut` (chunks before it are gone). */
function serverReplay(
  chunks: string[],
  cut: number,
  geom: { cols: number; rows: number },
): string[] {
  const head = new DecModeTracker();
  for (const c of chunks.slice(0, cut)) head.feed(c);
  const frames: string[] = [];
  if (!OLD) frames.push(BEGIN(geom.cols, geom.rows));
  const forced = FORCE_ALT ? "\x1b[?1049h\x1b[?1007h" : "";
  frames.push(forced + (OLD ? "" : head.preamble()) + chunks.slice(cut).join(""));
  frames.push(END);
  return frames;
}

function agent(id: string, name: string, provider: string): MockAgent {
  return {
    id,
    name,
    status: "running",
    workingDirectory: "/Users/dev/work",
    provider,
    providerSessionId: id,
    managerId: null,
    createdAt: NOW - 60_000,
    updatedAt: NOW - 1_000,
  };
}

/** Alternate-buffer rows of a live terminal, as text. */
function altRows(page: Page, id: string) {
  return page.evaluate((agentId) => {
    const get = (
      window as unknown as {
        __autonomosTerminal: (id: string) =>
          | {
              terminal: {
                buffer: {
                  active: {
                    type: string;
                    length: number;
                    getLine: (
                      y: number,
                    ) => { translateToString: (trim: boolean) => string } | undefined;
                  };
                };
              };
            }
          | undefined;
      }
    ).__autonomosTerminal;
    const buf = get(agentId)?.terminal.buffer.active;
    if (!buf) return null;
    const rows: string[] = [];
    for (let y = 0; y < Math.min(buf.length, 12); y++) {
      rows.push(buf.getLine(y)?.translateToString(true) ?? "");
    }
    return { type: buf.type, rows };
  }, id);
}

/** Viewport position + buffer type of a live terminal. */
function viewport(page: Page, id: string) {
  return page.evaluate((agentId) => {
    const get = (
      window as unknown as {
        __autonomosTerminal: (id: string) =>
          | {
              terminal: {
                buffer: {
                  active: { type: string; baseY: number; viewportY: number };
                };
              };
            }
          | undefined;
      }
    ).__autonomosTerminal;
    const b = get(agentId)?.terminal.buffer.active;
    return b ? { type: b.type, baseY: b.baseY, viewportY: b.viewportY } : null;
  }, id);
}

const ARROW_OR_MOUSE = /\x1b\[A|\x1bOA|\x1b\[B|\x1bOB|\x1b\[<6[45];/;

async function wheelUpOverTerminal(page: Page) {
  const box = (await page.locator(".xterm").first().boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.evaluate(() => {
    (window as unknown as { __termSent: string[] }).__termSent.length = 0;
  });
  for (let i = 0; i < 8; i++) {
    await page.mouse.wheel(0, -120);
    await page.waitForTimeout(30);
  }
}

test("A: Codex (inline, as spawned) — after a trimmed replay the wheel scrolls the TRANSCRIPT and sends nothing to the agent (not ↑ = prompt history)", async ({
  page,
}) => {
  const INLINE = fixture("codex-inline");
  const id = "agent-codex-replay-01";
  await mockApi(page, { agents: [agent(id, "Codex Replay", "codex")] });
  await installTerminalSocket(page, {
    // head-trimmed: a long session's buffer lost its start
    [id]: serverReplay(INLINE, Math.floor(INLINE.length / 3), {
      cols: 141,
      rows: 49,
    }),
  });
  await openPaneAtBoot(page, id);
  await page.goto("/");
  await expect(page.locator(".xterm").first()).toBeVisible();
  await expect
    .poll(async () => (await viewport(page, id))?.baseY ?? 0, {
      message:
        "Codex freeze/history-walk: no scrollback, the pane is on the ALTERNATE screen (wheel → ↑ = prompt history)",
    })
    .toBeGreaterThan(20);
  const before = (await viewport(page, id))!;
  expect(
    before.type,
    "Codex freeze/history-walk: the replay put the pane on the ALTERNATE screen (wheel → ↑ = prompt history)",
  ).toBe("normal");

  await wheelUpOverTerminal(page);
  await expect
    .poll(async () => (await viewport(page, id))?.viewportY, {
      message:
        "Codex freeze: the wheel did not scroll the transcript (viewport didn't move)",
    })
    .toBeLessThan(before.viewportY);
  const sent = await page.evaluate(
    () => (window as unknown as { __termSent: string[] }).__termSent,
  );
  expect(
    sent.filter((d) => ARROW_OR_MOUSE.test(d)),
    "Codex history-walk: the wheel sent arrow keys / mouse reports to the agent",
  ).toEqual([]);
});

test("C: Claude no_flicker — after a trimmed replay the wheel reaches CLAUDE as mouse reports (it scrolls itself), never as arrow keys", async ({
  page,
}) => {
  const CLAUDE = fixture("claude");
  // Trimmed past the chunk that turned mouse tracking on.
  const cut = CLAUDE.findIndex((c) => c.includes("\x1b[?1006h")) + 1;
  expect(cut).toBeGreaterThan(0);
  const id = "agent-claude-mouse-01";
  await mockApi(page, { agents: [agent(id, "Claude Mouse", "claude-code")] });
  await installTerminalSocket(page, {
    [id]: serverReplay(CLAUDE, cut, { cols: 141, rows: 49 }),
  });
  await openPaneAtBoot(page, id);
  await page.goto("/");
  await expect(page.locator(".xterm").first()).toBeVisible();
  await expect
    .poll(async () => (await viewport(page, id))?.type, {
      message:
        "no_flicker: the trimmed replay left the pane OFF the alternate screen (?1049h not restored)",
    })
    .toBe("alternate");
  await wheelUpOverTerminal(page);
  await expect
    .poll(
      () =>
        page.evaluate(() =>
          (window as unknown as { __termSent: string[] }).__termSent.some((d) =>
            /\x1b\[<64;/.test(d),
          ),
        ),
      {
        message:
          "no_flicker: the wheel did not reach Claude as a mouse report (mouse tracking not restored)",
      },
    )
    .toBe(true);
  const sent = await page.evaluate(
    () => (window as unknown as { __termSent: string[] }).__termSent,
  );
  expect(
    sent.filter((d) => /\x1b\[A|\x1bOA/.test(d)),
    "no_flicker: the wheel was turned into arrow keys",
  ).toEqual([]);
});

test("B: fresh pane — a full-screen replay is parsed at the PTY's size, not xterm's default (Terry's no_flicker 'blackout')", async ({
  page,
}) => {
  // An alternate-screen frame drawn for a 400-column PTY: a 300-cell run on
  // one row, "end" on the next. Parsed at the PTY's size the run fits on its
  // row; parsed at ANY narrower size (80 default, or a ~150-col fitted pane)
  // it wraps into the next row. Whatever the fit timing, only the fix keeps
  // that row to just "end".
  const stream = [
    "\x1b[?1049h\x1b[H\x1b[2J",
    `\x1b[5;1H${"X".repeat(300)}`,
    "\x1b[6;1Hend",
  ];
  const id = "agent-claude-replay-01";
  await mockApi(page, { agents: [agent(id, "Claude Replay", "claude-code")] });
  await installTerminalSocket(page, {
    [id]: serverReplay(stream, 0, { cols: 400, rows: 30 }),
  });
  await openPaneAtBoot(page, id);
  await page.goto("/");
  await expect(page.locator(".xterm").first()).toBeVisible();
  await expect
    .poll(async () => (await altRows(page, id))?.rows[5]?.startsWith("end"))
    .toBe(true);
  const grid = (await altRows(page, id))!;
  expect(
    grid.rows[5],
    "no_flicker blackout: the replay was parsed at the wrong width (content wrapped/garbled; the rest of the pane never repaints)",
  ).toBe("end");
});

/** The live terminal's grid as the user sees it: rows read from the viewport. */
function screen(page: Page, id: string) {
  return page.evaluate((agentId) => {
    const get = (
      window as unknown as {
        __autonomosTerminal: (id: string) =>
          | {
              terminal: {
                rows: number;
                buffer: {
                  active: {
                    type: string;
                    baseY: number;
                    viewportY: number;
                    getLine: (
                      y: number,
                    ) => { translateToString: (trim: boolean) => string } | undefined;
                  };
                };
              };
            }
          | undefined;
      }
    ).__autonomosTerminal;
    const t = get(agentId)?.terminal;
    if (!t) return null;
    const b = t.buffer.active;
    const rows: string[] = [];
    for (let y = 0; y < t.rows; y++)
      rows.push(b.getLine(b.viewportY + y)?.translateToString(true) ?? "");
    return { type: b.type, baseY: b.baseY, rows: t.rows, lines: rows };
  }, id);
}

test("D: first show on a PTY sized SMALLER than the pane — no_flicker rows stay where they're drawn (Terry's 'bottom half on top', ADR-162)", async ({
  page,
}) => {
  // The PTY is 20 rows (sized by another window, a split, or the spawn
  // default); the pane is taller. Its history holds a frame drawn when the PTY
  // was taller, so the replay scrolls at the bottom row. The cursor ends
  // mid-screen (like Claude's prompt), so a bad scroll offset survives the
  // refit back to the pane's size.
  const P = { cols: 100, rows: 20 };
  const tall = `\x1b[H${Array.from({ length: 40 }, (_, r) => `old-${r}`).join("\r\n")}\x1b[12;1H`;
  const id = "agent-claude-firstshow-01";
  await mockApi(page, { agents: [agent(id, "Claude First Show", "claude-code")] });
  await installTerminalSocket(
    page,
    { [id]: serverReplay(["\x1b[?1049h", tall], 0, P) },
    P.rows,
  );
  await openPaneAtBoot(page, id);
  await page.goto("/");
  await expect(page.locator(".xterm").first()).toBeVisible();
  // Wait on the replay's STATE, not on the size: the pane fits its box before
  // the socket opens (that's the order under test), so "taller than the PTY"
  // is already true before a single replayed byte. The replay is in once the
  // alternate screen is up and the pane is back at its own size, and the
  // replayed frame's first row is on screen.
  await expect
    .poll(
      async () => {
        const s0 = await screen(page, id);
        return s0?.type === "alternate" && s0.rows > P.rows && s0.lines.some((l) => l.startsWith("old-"));
      },
      { message: "the replay never reached the alternate screen, or the pane never re-fitted after it" },
    )
    .toBe(true);
  // Precondition, asserted rather than assumed: the pane had fitted taller than
  // the PTY before the replay arrived. Without it the replay-begin resize is a
  // grow, the bug can't happen, and this test would pass with or without the fix.
  expect(
    await page.evaluate(
      (agentId) =>
        (window as unknown as { __termRowsAtOpen: Record<string, number> }).__termRowsAtOpen[agentId],
      id,
    ),
    "precondition: the pane must fit its box (taller than the PTY) BEFORE the replay arrives",
  ).toBeGreaterThan(P.rows);
  // The agent repaints at the pane's size (its SIGWINCH answer): ED2 + every
  // row placed absolutely, the way Claude's renderer draws.
  const rows = (await screen(page, id))!.rows;
  const frame =
    "\x1b[2J" +
    Array.from({ length: rows }, (_, r) => `\x1b[${r + 1};1HR${String(r).padStart(2, "0")}`).join("") +
    `\x1b[${rows - 5};3H`;
  await page.evaluate(
    ([agentId, data]) => {
      const sockets = (window as unknown as { __termSockets: TermSockets }).__termSockets;
      sockets[agentId]?.onmessage?.(new MessageEvent("message", { data }));
    },
    [id, frame] as const,
  );
  await expect
    .poll(async () => (await screen(page, id))?.lines[0])
    .toMatch(/^R\d\d/);
  const s = (await screen(page, id))!;
  expect(s.type).toBe("alternate");
  expect(
    s.baseY,
    "half-swap: the alternate screen has a scroll offset, so every row is drawn below where it's shown",
  ).toBe(0);
  expect(
    s.lines.map((l) => l.slice(0, 3)),
    "half-swap: the screen is rotated (bottom rows at the top) after a full repaint at the right size",
  ).toEqual(Array.from({ length: rows }, (_, r) => `R${String(r).padStart(2, "0")}`));
});
