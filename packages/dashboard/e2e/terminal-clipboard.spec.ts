import { expect, type Page, test } from "@playwright/test";
import { type MockAgent, mockApi } from "./mocks";
import {
  BEGIN,
  END,
  installTerminalSocket,
  openPaneAtBoot,
} from "./terminalHarness";

/**
 * CI regression guard for Terry's "I copy in the terminal, paste gives me
 * something completely different" (Claude Code no_flicker, remote server).
 *
 * Claude Code copies a selection by writing OSC 52 (`ESC ] 52 ; c ; <base64>
 * BEL`) into the PTY. The server keeps that output in the session's scrollback
 * and REPLAYS it on every connect (first show, page load, every reconnect), so
 * an old copy is parsed again later. Applying it then puts a STALE selection on
 * the operator's clipboard, with no selection and no click behind it.
 *
 * The recorder below captures every clipboard write the page attempts (the
 * Clipboard API and the execCommand fallback) and never forwards one to the
 * OS, so the run can't touch the machine's real clipboard.
 */

const NOW = Date.now();

/** The page globals these tests read. Types only: page.evaluate callbacks run
 *  in the browser, so each one casts `window` to this itself. */
interface MockTerminalSocket {
  readyState: number;
  dropped?: boolean;
  onmessage: ((ev: MessageEvent) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
}
interface BufferLine {
  translateToString: (trim: boolean) => string;
}
interface SpecWindow {
  __clipWrites: string[];
  __clipRefused: string[];
  __termSockets: Record<string, MockTerminalSocket>;
  __autonomosTerminal: (id: string) =>
    | {
        terminal: {
          buffer: {
            active: {
              length: number;
              getLine: (y: number) => BufferLine | undefined;
            };
          };
        };
      }
    | undefined;
}

const osc52 = (text: string) =>
  `\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x07`;

function claude(id: string, name: string): MockAgent {
  return {
    id,
    name,
    status: "running",
    workingDirectory: "/Users/dev/work",
    provider: "claude-code",
    providerSessionId: id,
    managerId: null,
    createdAt: NOW - 60_000,
    updatedAt: NOW - 1_000,
  };
}

/** Record clipboard writes in window.__clipWrites; never reach the OS.
 *  `gestureOnly` models Safari (and Chrome's execCommand on plain HTTP): a
 *  write succeeds only when it runs synchronously inside a click event; any
 *  other write is refused and logged in window.__clipRefused. */
async function recordClipboard(page: Page, opts: { gestureOnly?: boolean } = {}) {
  await page.addInitScript((gestureOnly) => {
    const w = window as unknown as SpecWindow;
    const writes: string[] = [];
    const refused: string[] = [];
    w.__clipWrites = writes;
    w.__clipRefused = refused;
    const allowed = () => !gestureOnly || window.event?.type === "click";
    if (!navigator.clipboard) throw new Error("expected a secure context");
    Object.defineProperty(navigator.clipboard, "writeText", {
      configurable: true,
      value: (text: string) => {
        if (!allowed()) {
          refused.push(text);
          return Promise.reject(new DOMException("no gesture", "NotAllowedError"));
        }
        writes.push(text);
        return Promise.resolve();
      },
    });
    const orig = document.execCommand.bind(document);
    document.execCommand = (cmd: string, ...rest: unknown[]) => {
      if (cmd.toLowerCase() !== "copy") {
        return (orig as (...a: unknown[]) => boolean)(cmd, ...rest);
      }
      const el = document.activeElement;
      const text =
        el instanceof HTMLTextAreaElement
          ? el.value
          : "<execCommand without its textarea focused>";
      if (!allowed()) {
        refused.push(text);
        return false;
      }
      writes.push(text);
      return true;
    };
  }, opts.gestureOnly ?? false);
}

const clipWrites = (page: Page) =>
  page.evaluate(() => (window as unknown as SpecWindow).__clipWrites);

/** Push live PTY output to an agent's socket (after its replay). */
async function pushLive(page: Page, id: string, data: string) {
  const ok = await page.evaluate(
    ([agentId, d]) => {
      const s = (window as unknown as SpecWindow).__termSockets[agentId];
      if (!s?.onmessage) return false;
      s.onmessage(new MessageEvent("message", { data: d }));
      return true;
    },
    [id, data] as const,
  );
  if (!ok) throw new Error(`no live terminal socket for ${id}`);
}

/** Text currently in a terminal's active buffer. */
function screenText(page: Page, id: string) {
  return page.evaluate((agentId) => {
    const t = (window as unknown as SpecWindow).__autonomosTerminal(agentId);
    const buf = t?.terminal.buffer.active;
    if (!buf) return "";
    const rows: string[] = [];
    for (let y = 0; y < buf.length; y++) {
      rows.push(buf.getLine(y)?.translateToString(true) ?? "");
    }
    return rows.join("\n");
  }, id);
}

/** Force the pane's socket to drop, so the dashboard reconnects and the
 *  mocked server replays the scrollback again (what a network blip does). */
async function dropSocket(page: Page, id: string) {
  const ok = await page.evaluate((agentId) => {
    const s = (window as unknown as SpecWindow).__termSockets[agentId];
    if (!s) return false;
    s.dropped = true;
    s.readyState = 3;
    s.onclose?.(new CloseEvent("close", { code: 1006 }));
    return true;
  }, id);
  if (!ok) throw new Error(`no live terminal socket for ${id}`);
}

/** A press inside the (single visible) terminal pane: the user's gesture.
 *  A locator click, not raw coordinates: on a cold vite dev server the pane's
 *  styles can land after the terminal has painted the replay, so a box measured
 *  then is stale and the press hit <html> (no gesture). Playwright's
 *  actionability checks wait until the pane is stable AND is the hit target. */
async function pressInPane(page: Page) {
  await page.locator(".xterm").first().click({ position: { x: 40, y: 40 } });
}

/** Self-proof for every "nothing was written" assertion: a live copy right
 *  after a press in the pane MUST land, which proves the recorder, the OSC 52
 *  handler and the end of the replay window all work. Waits on state. */
async function liveProbe(page: Page, id: string, label = "LIVE-PROBE") {
  await pressInPane(page);
  await pushLive(page, id, osc52(label));
  await expect.poll(() => clipWrites(page)).toContain(label);
}

/** The scrollback a pane gets on connect: an OLD copy the user made earlier,
 *  then a sentinel line, then the end-of-replay marker. */
function replayWithOldCopy(sentinel: string) {
  return [
    BEGIN(100, 30),
    `older output\r\n${osc52("OLD-SELECTION from an earlier copy")}${sentinel}\r\n`,
    END,
  ];
}

async function bootPane(page: Page, id: string, sentinel = "READY") {
  await recordClipboard(page);
  await mockApi(page, { agents: [claude(id, "Clip Agent")] });
  await installTerminalSocket(page, { [id]: replayWithOldCopy(sentinel) });
  await openPaneAtBoot(page, id);
  await page.goto("/");
  await expect.poll(() => screenText(page, id)).toContain(sentinel);
}

test("replayed OSC 52 never reaches the clipboard (first show)", async ({
  page,
}) => {
  const id = "agent-clip-replay-01";
  await bootPane(page, id, "REPLAY-DONE");
  await liveProbe(page, id);
  expect(
    await clipWrites(page),
    "stale clipboard: an OSC 52 from the REPLAYED scrollback was applied to the clipboard",
  ).toEqual(["LIVE-PROBE"]);
});

test("a live copy right after the user drag-selects in the pane IS applied", async ({
  page,
}) => {
  const id = "agent-clip-live-01";
  await bootPane(page, id);
  // Claude Code does the selection itself in no_flicker mode (mouse
  // tracking) and answers the drag with OSC 52.
  // hover() waits for a settled layout (see pressInPane) before the drag.
  const pane = page.locator(".xterm").first();
  await pane.hover({ position: { x: 20, y: 20 } });
  const box = (await pane.boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + 120, box.y + 20);
  await page.mouse.up();
  await pushLive(page, id, osc52("NEW-SELECTION the user just made"));
  await expect
    .poll(() => clipWrites(page))
    .toEqual(["NEW-SELECTION the user just made"]);
  await expect(page.getByText("Copied 32 chars")).toBeVisible();
});

test("a reconnect's replay does not overwrite a newer copy with an old one", async ({
  page,
}) => {
  const id = "agent-clip-reconnect-01";
  await bootPane(page, id);
  await liveProbe(page, id, "NEW-SELECTION");
  // Network blip: the pane reconnects and the server replays the scrollback,
  // which still holds the OLD copy.
  await dropSocket(page, id);
  await expect
    .poll(
      () =>
        page.evaluate((agentId) => {
          const s = (window as unknown as SpecWindow).__termSockets[agentId];
          return s?.readyState === 1 && !s.dropped;
        }, id),
      { timeout: 10_000 },
    )
    .toBe(true);
  await expect.poll(() => screenText(page, id)).toContain("READY");
  await liveProbe(page, id, "LIVE-PROBE-2");
  expect(
    await clipWrites(page),
    "stale clipboard: the reconnect's replay re-applied an OLD copy over the user's newer one",
  ).toEqual(["NEW-SELECTION", "LIVE-PROBE-2"]);
});

test("a replay slower than the reply cap still never applies its old copies", async ({
  page,
}) => {
  // Remote link: the 1MB replay takes longer to arrive and parse than the
  // reply filter's clock cap (5s before this page has seen an end marker).
  // The clipboard must wait for the END marker, not the clock.
  const id = "agent-clip-slow-01";
  await recordClipboard(page);
  await mockApi(page, { agents: [claude(id, "Clip Slow")] });
  await installTerminalSocket(page, { [id]: [BEGIN(100, 30), "first half\r\n"] });
  await openPaneAtBoot(page, id);
  await page.goto("/");
  await expect.poll(() => screenText(page, id)).toContain("first half");
  // The user clicks into the pane while the replay is still streaming: a
  // real gesture, so only the replay gate stands between it and the old copy.
  await pressInPane(page);
  await page.waitForTimeout(5_500); // past REPLAY_REPLY_CAP_UNCONFIRMED_MS
  await pressInPane(page);
  await pushLive(
    page,
    id,
    `${osc52("OLD-SELECTION parsed after the cap")}second half\r\n`,
  );
  await pushLive(page, id, END);
  await expect.poll(() => screenText(page, id)).toContain("second half");
  await liveProbe(page, id);
  expect(
    await clipWrites(page),
    "stale clipboard: an old copy in a replay that outlived the clock cap was applied",
  ).toEqual(["LIVE-PROBE"]);
});

test("a live write with no recent press in the pane is blocked, and says so", async ({
  page,
}) => {
  const id = "agent-clip-nogesture-01";
  await bootPane(page, id);
  // No click, no key: an agent writing the operator's clipboard on its own.
  await pushLive(page, id, osc52("UNPROMPTED write by the agent"));
  await expect(
    page.getByText("Clipboard write blocked: select text to copy"),
  ).toBeVisible();
  await liveProbe(page, id);
  expect(
    await clipWrites(page),
    "an OSC 52 with no user gesture in the pane reached the clipboard",
  ).toEqual(["LIVE-PROBE"]);
});

test("an off-screen pane can't write the clipboard, even right after a press in it", async ({
  page,
}) => {
  // Two stock agents: the sidebar only lists the mocked org tree.
  const [a, b] = ["agent-dispatcher-0001", "agent-researcher-0002"];
  await recordClipboard(page);
  await mockApi(page);
  await installTerminalSocket(page, {
    [a]: replayWithOldCopy("A-READY"),
    [b]: replayWithOldCopy("B-READY"),
  });
  await openPaneAtBoot(page, a);
  await page.goto("/");
  await expect.poll(() => screenText(page, a)).toContain("A-READY");
  await pressInPane(page); // A has a fresh gesture...
  await page.locator('[role="button"]:has-text("Researcher")').first().click();
  await expect.poll(() => screenText(page, b)).toContain("B-READY");
  await expect
    .poll(() =>
      page.evaluate(
        (agentId) =>
          (
            window as unknown as {
              __autonomosTerminal: (id: string) => { isAttached(): boolean } | undefined;
            }
          ).__autonomosTerminal(agentId)?.isAttached(),
        a,
      ),
    )
    .toBe(false); // ...but is now parked off-screen in the keep-alive cache.
  await pushLive(page, a, osc52("HIDDEN pane write"));
  await liveProbe(page, b);
  expect(
    await clipWrites(page),
    "an OSC 52 from an off-screen pane reached the clipboard",
  ).toEqual(["LIVE-PROBE"]);
});

test("Safari rules: a copy refused for lack of a gesture becomes a click-to-copy toast", async ({
  page,
}) => {
  const id = "agent-clip-safari-01";
  await recordClipboard(page, { gestureOnly: true });
  await mockApi(page, { agents: [claude(id, "Clip Safari")] });
  await installTerminalSocket(page, { [id]: replayWithOldCopy("READY") });
  await openPaneAtBoot(page, id);
  await page.goto("/");
  await expect.poll(() => screenText(page, id)).toContain("READY");
  await pressInPane(page);
  // The OSC 52 arrives a network round trip after the drag: outside the
  // click's call stack, so the browser refuses it.
  await pushLive(page, id, osc52("SAFARI-SELECTION"));
  const retry = page.getByRole("button", { name: /copy failed/i });
  await expect(retry).toBeVisible();
  expect(await clipWrites(page)).toEqual([]);
  await retry.click();
  await expect
    .poll(() => clipWrites(page), {
      message: "the click-to-copy retry didn't write inside the click's gesture",
    })
    .toEqual(["SAFARI-SELECTION"]);
  await expect(page.getByText("Copied 16 chars")).toBeVisible();
});
