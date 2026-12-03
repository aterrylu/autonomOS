import type { Page } from "@playwright/test";

/**
 * Shared terminal-socket harness for the e2e specs that drive a REAL xterm
 * with a mocked /ws/terminal socket (terminal-replay, terminal-clipboard).
 * The socket delivers exactly what the server sends a pane on connect: the
 * replay-begin geometry marker, the replayed scrollback, the end marker.
 */

export const BEGIN = (cols: number, rows: number) =>
  `\x1b]7777;autonomos-replay-begin;cols=${cols};rows=${rows}\x07`;
// input-ack=1 keeps the pane in acked mode, so the mocked-closed status socket
// can't cut it mid-test (a stale heartbeat never cuts an acked pane).
export const END = "\x1b]7777;autonomos-replay-end;input-ack=1\x07";

/** The live terminal socket per agent id, exposed on `window.__termSockets`. */
type TermSockets = Record<
  string,
  { onmessage: ((ev: MessageEvent) => void) | null }
>;

/** A terminal socket that replays the given frames on open, acks every acked
 *  input frame, and records what the pane sent (decoded to text). Installed
 *  AFTER mockApi's always-closed stub, so it wins for /ws/terminal/ URLs. */
export async function installTerminalSocket(
  page: Page,
  replays: Record<string, string[]>,
  // A real link opens later than the pane's first fit, so the pane has fitted
  // its box before the replay arrives (the ADR-162 order). With a number, the
  // socket opens only once the pane is TALLER than that many rows: the order
  // is waited for as state, never assumed from a delay. The pane's row count
  // at open is recorded in window.__termRowsAtOpen so a test can assert it.
  // Unset opens on the next tick.
  openWhenRowsAbove?: number,
) {
  await page.addInitScript(([replaysArg, minRows]) => {
    const Stub = window.WebSocket;
    const sent: string[] = [];
    (window as unknown as { __termSent: string[] }).__termSent = sent;
    // The live socket per agent, so a test can push output after the replay.
    const sockets: TermSockets = {};
    (window as unknown as { __termSockets: TermSockets }).__termSockets = sockets;
    class TerminalSocket extends EventTarget {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      readonly CONNECTING = 0;
      readonly OPEN = 1;
      readonly CLOSING = 2;
      readonly CLOSED = 3;
      url: string;
      readyState = 0;
      bufferedAmount = 0;
      extensions = "";
      protocol = "";
      binaryType: BinaryType = "blob";
      onopen: ((ev: Event) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      constructor(url: string | URL) {
        super();
        this.url = String(url);
        const id = /\/ws\/terminal\/([^?]+)/.exec(this.url)?.[1] ?? "";
        sockets[id] = this;
        const rowsAtOpen = ((window as unknown as { __termRowsAtOpen: Record<string, number> }).__termRowsAtOpen ??= {});
        const paneRows = () =>
          (
            window as unknown as {
              __autonomosTerminal?: (id: string) => { terminal: { rows: number } } | undefined;
            }
          ).__autonomosTerminal?.(id)?.terminal.rows ?? 0;
        const open = () => {
          if (minRows !== undefined && paneRows() <= minRows) {
            setTimeout(open, 20);
            return;
          }
          rowsAtOpen[id] = paneRows();
          this.readyState = 1;
          this.onopen?.(new Event("open"));
          for (const data of replaysArg[id] ?? []) {
            this.onmessage?.(new MessageEvent("message", { data }));
          }
        };
        setTimeout(open, 0);
      }
      send(d: string | ArrayBufferView | ArrayBuffer) {
        if (typeof d === "string") {
          sent.push(d);
          return;
        }
        const u8 =
          d instanceof ArrayBuffer
            ? new Uint8Array(d)
            : new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
        if (u8[0] !== 0x01 || u8.length < 9) return;
        sent.push(new TextDecoder().decode(u8.subarray(9)));
        const ack = new ArrayBuffer(5);
        new DataView(ack).setUint8(0, 0x02);
        new DataView(ack).setUint32(1, new DataView(u8.buffer, u8.byteOffset).getUint32(1));
        setTimeout(() => this.onmessage?.(new MessageEvent("message", { data: ack })), 0);
      }
      close() {
        this.readyState = 3;
      }
    }
    window.WebSocket = function (url: string | URL, protocols?: string | string[]) {
      return String(url).includes("/ws/terminal/")
        ? new TerminalSocket(url)
        : new Stub(url, protocols);
    } as unknown as typeof WebSocket;
    Object.assign(window.WebSocket, {
      CONNECTING: 0,
      OPEN: 1,
      CLOSING: 2,
      CLOSED: 3,
    });
  }, [replays, openWhenRowsAbove] as const);
}

/** Open the agent's pane at boot (persisted activePane), not via the sidebar:
 *  the mocked org tree only knows the stock agents. */
export async function openPaneAtBoot(page: Page, id: string) {
  await page.addInitScript(
    (agentId) =>
      localStorage.setItem(
        "autonomos",
        JSON.stringify({
          state: { activePane: { type: "session", id: agentId } },
          version: 0,
        }),
      ),
    id,
  );
}

