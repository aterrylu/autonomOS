import { agentsSocket, type TransportHealth } from "../api/agentsSocket";
import { ApiError, request } from "../api/core";
import { isReservedChord } from "../shortcuts/registry";
import { matchTerminalKey } from "../shortcuts/terminalKeymap";
import { restartingIds, THEMES, useStore } from "../store";
import { deduplicatedOpen } from "../utils/deduplicatedOpen";
import { hasPrimaryModifier, isMac } from "../utils/platform";
import { clipboardWriteVerdict } from "./clipboardPolicy";
import {
  ACK_GIVE_UP_MS,
  ACK_LATE_MS,
  classifyIoProbe,
  DROPPED_NOTICE_MS,
  decodeAckFrame,
  encodeInputFrame,
  INPUT_ACK_TOKEN,
  type IoProbe,
  isCountableInput,
  isTerminalReply,
  isUserInput,
  PANE_OK,
  type PaneConnection,
  parseReplayGeometry,
  REPLAY_BEGIN_TOKEN,
  REPLAY_END_OSC,
  REPLAY_REPLY_CAP_MS,
  REPLAY_REPLY_CAP_UNCONFIRMED_MS,
  SILENT_CHIP_PROVIDERS,
  TERMINAL_CLIENT_ID,
  WAITING_MS,
  WATCHDOG_MS,
} from "./connectionWatch";
import { isDegenerate, isPlausibleFit } from "./resize";
import type {
  IFitAddon,
  ILink,
  ILinkProvider,
  IWebglAddon,
  TerminalInstance,
} from "./types";
import { createXtermBackend } from "./xterm-backend";

// ── Keep-alive terminal cache ───────────────────────────────────────────
// One live terminal (xterm instance + WebSocket + reconnect loop) per session,
// OWNED HERE rather than by the React mount. Dockview re-creates panels on
// every agent switch (the ADR-047 "accepted teardown"), which used to dispose
// the terminal and close the WS — so every switch re-streamed the entire
// scrollback from the server. Now the mount only borrows a cached terminal:
// `acquire()` reparents its host <div> into the pane and `release()` detaches
// it, while the instance, its buffer, and its socket stay alive. Switching
// back re-attaches instantly with ZERO bytes re-streamed.
//
// The WS stays open while detached — frames arrive pre-coalesced (5ms
// trailing-edge window server-side, ADR-086) and a write to a renderer-less terminal is
// just a buffer/parser update, so a hidden busy agent costs parser CPU only.
// WebGL is disposed on detach and recreated on attach (same discipline the
// visibility path always used), so hidden terminals hold no GPU context.

const WS_URL = `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}`;
/** /io probe back-off after a failure, and how many failures cut the pane
 *  loose (the server can't vouch for an unanswered key). */
const PROBE_RETRY_MS = 5_000;
const MAX_PROBE_FAILURES = 3;
const MAX_RETRY_DELAY = 10000;

/** Cap on live cached terminals. Each holds a scrollback buffer (10k lines)
 *  and an open WS; beyond the cap the least-recently-detached is disposed and
 *  will cold-reconnect (replay is coalesced server-side, so even that path is
 *  ~16 frames, not ~19k). Attached terminals are never evicted. */
const MAX_LIVE_TERMINALS = 8;

/** What an OSC 52 clipboard write came to, for the pane's toast (ADR-166).
 *  `failed` keeps the text so the toast can offer a click-to-copy retry: the
 *  click is a fresh user gesture, which the write that failed didn't have. */
export type ClipboardNotice =
  | { kind: "copied"; text: string }
  | { kind: "failed"; text: string }
  | { kind: "blocked" };

/** Per-mount copy-toast sink. Re-pointed on every attach; nulled on detach
 *  (the owning UI is gone). */
export type ClipboardCopySink = ((notice: ClipboardNotice) => void) | null;

const cache = new Map<string, LiveTerminal>();
// Injectable backend factory — tests swap in a fake so cache-lifecycle logic
// can be exercised under jsdom (where xterm's renderer cannot boot).
type BackendFactory = typeof createXtermBackend;
let backendFactory: BackendFactory = createXtermBackend;
export function _setBackendFactoryForTesting(f: BackendFactory | null): void {
  backendFactory = f ?? createXtermBackend;
}

// ── Terminal focus registry ─────────────────────────────────────────────
// Allows external code (sidebar click handlers) to focus a specific
// session's terminal without going through React's effect chain.

/** Cancel any in-flight focus polling before starting a new one */
let pendingFocusRaf: number | null = null;

/** Focus the terminal for a given session ID. Call from click handlers. */
export function focusTerminal(sessionId: string) {
  if (pendingFocusRaf !== null) {
    cancelAnimationFrame(pendingFocusRaf);
    pendingFocusRaf = null;
  }
  // Poll until the terminal's container is visible, then focus.
  // dockview may take 1-3 frames to mount the panel and make it visible.
  // INDEPENDENT budgets: a never-mounted pane (the ⌘K switcher can target
  // agents hidden in a collapsed hierarchy group) first has to register at
  // all (~30 frames — mount + xterm creation), and only then starts the
  // visibility wait (10 frames). Sharing one counter starved the visibility
  // poll when registration used most of it — focus silently landed on body
  // for exactly the case the registration retry was added for.
  let regAttempts = 0;
  let visAttempts = 0;
  function tryFocus() {
    pendingFocusRaf = null;
    const term = cache.get(sessionId)?.terminal;
    if (!term) {
      if (++regAttempts < 30) pendingFocusRaf = requestAnimationFrame(tryFocus);
      return;
    }
    const textarea = term.textarea;
    if (textarea && textarea.offsetParent !== null) {
      term.focus();
      return;
    }
    if (++visAttempts < 10) {
      pendingFocusRaf = requestAnimationFrame(tryFocus);
    }
  }
  pendingFocusRaf = requestAnimationFrame(tryFocus);
}

/** Borrow the live terminal for `sessionId`, creating it (and its WS) on
 *  first use. Returns null when the xterm backend cannot be constructed —
 *  the caller renders the failure state. */
export function acquireTerminal(sessionId: string): LiveTerminal | null {
  let entry = cache.get(sessionId);
  if (!entry) {
    evictIfNeeded();
    try {
      entry = new LiveTerminal(sessionId);
    } catch (err) {
      console.error("Failed to create terminal backend:", err);
      return null;
    }
    cache.set(sessionId, entry);
  }
  return entry;
}

/** Fully tear down a session's cached terminal (LRU eviction / session end /
 *  explicit cleanup). Safe to call for unknown ids. */
export function disposeTerminal(sessionId: string): void {
  cache.get(sessionId)?.dispose();
}

/** Module-private: dispose() self-removes via this (the `=== entry` guard
 *  keeps a stale instance from deleting a re-acquired id's fresh entry). */
function uncache(entry: LiveTerminal): void {
  if (cache.get(entry.sessionId) === entry) cache.delete(entry.sessionId);
}

/** Peek at a session's cached terminal WITHOUT creating one. For effects
 *  (theme sync, focus) that must never construct a terminal as a side
 *  effect. */
export function getLiveTerminal(sessionId: string): LiveTerminal | undefined {
  return cache.get(sessionId);
}

function evictIfNeeded(): void {
  if (cache.size < MAX_LIVE_TERMINALS) return;
  let oldest: LiveTerminal | null = null;
  for (const entry of cache.values()) {
    if (entry.isAttached()) continue; // never evict a visible terminal
    if (!oldest || entry.detachedAt < oldest.detachedAt) oldest = entry;
  }
  // All attached (unusual: >8 panes on screen) → allow over-cap growth.
  if (oldest) disposeTerminal(oldest.sessionId);
}

/** Test-only: cache size + reset. */
export function _liveTerminalCount(): number {
  return cache.size;
}
export function _disposeAllTerminals(): void {
  for (const id of [...cache.keys()]) disposeTerminal(id);
}

// ── Pane connection watch (see connectionWatch.ts) ──────────────────────
// Two drivers, both module-level so N panes share one timer + one listener:
// 1. Transport health (the /ws/agents heartbeat). When it goes stale, every
//    pane's socket rode the same dead path — abandon them all at once (their
//    late input is fenced server-side) instead of leaving each to discover it
//    alone, which a half-open socket never does. On recovery, reconnect every
//    pane that was cut loose.
// 2. A 1s tick running each attached pane's input watchdog.
let watchInstalled = false;
let transportHealth: TransportHealth = "connecting";
/** Fast enough that "Not reaching server…" lands at ~1s, not ~2s; the loop
 *  is a few field reads over ≤8 cached panes. */
const WATCH_TICK_MS = 250;
/** Socket generations are PAGE-wide, never per instance: the server fences
 *  by session + page client id, so a re-created pane (LRU eviction, a session
 *  restarted) starting over at 1 would sit BELOW a stale binding from before
 *  and have its healthy socket's input fenced. */
let nextGen = 0;
/** Learned from the first end-of-replay marker: this server sends one, so a
 *  replay's reply window can safely wait for it (see REPLAY_REPLY_CAP_MS). */
let serverSendsReplayMark = false;

function installConnectionWatch(): void {
  if (watchInstalled) return;
  watchInstalled = true;
  transportHealth = agentsSocket.getSnapshot().health;
  agentsSocket.onHealthChange(applyTransportHealth);
  setInterval(() => {
    const now = Date.now();
    for (const entry of cache.values()) entry.watchdogTick(now);
  }, WATCH_TICK_MS);
}

/** Test hook: run one watchdog pass at a chosen clock (the module interval
 *  is created once per module load and can't follow fake timers). */
export function _watchdogTickForTesting(now: number): void {
  for (const entry of cache.values()) entry.watchdogTick(now);
}

function applyTransportHealth(h: TransportHealth): void {
  const prev = transportHealth;
  transportHealth = h;
  const each = (fn: (e: LiveTerminal) => void) => {
    // Per-entry isolation: one pane throwing (e.g. `new WebSocket` inside
    // connect()) must not leave the remaining panes un-cut.
    for (const entry of [...cache.values()]) {
      try {
        fn(entry);
      } catch (err) {
        console.warn(
          `[terminal] session ${entry.sessionId.slice(0, 8)}: transport ${h} handling threw:`,
          err,
        );
      }
    }
  };
  const lost = (x: TransportHealth) =>
    x === "reconnecting" || x === "disconnected";
  if (lost(h) && !lost(prev)) {
    // Only on the transition INTO a lost state. reconnecting → disconnected
    // is the same outage escalating; a pane that already reopened its own
    // socket in between must not be cut again (it would replay its whole
    // scrollback and report keys typed since as "may not have been sent").
    each((e) => e.transportLost());
  } else if (h === "connected" && prev !== "connected") {
    each((e) => e.transportRecovered());
  }
}

/** Test hook: forget that this page has seen a replay-end marker. */
export function _resetReplayMarkForTesting(): void {
  serverSendsReplayMark = false;
}

/** Test hook: drive the transport-health listener without a real socket. */
export function _setTransportHealthForTesting(h: TransportHealth): void {
  applyTransportHealth(h);
}

export class LiveTerminal {
  readonly sessionId: string;
  /** xterm renders into this; attach() reparents it into the pane. */
  readonly host: HTMLDivElement;
  readonly terminal: TerminalInstance;
  /** When this entry last went off-screen — the LRU eviction key. */
  detachedAt = 0;

  private onClipboardCopy: ClipboardCopySink = null;
  /** Per-mount follow-state sink — drives the "Jump to latest" pill. Fires
   *  whenever the viewport parks off-bottom (trackpad flick, Shift+PageUp)
   *  or re-follows. Bound per mount like the clipboard sink. */
  private onFollowChange: ((followOff: boolean) => void) | null = null;
  private readonly fitAddon: IFitAddon;
  private readonly createWebglAddon: () => IWebglAddon | null;
  private webglAddon: IWebglAddon | null = null;
  /** Ref-shaped so handleKeyEvent keeps its React-era signature. */
  private readonly wsRef: { current: WebSocket | null } = { current: null };
  private disposed = false;
  private attachedTo: HTMLElement | null = null;
  /** Session ended (4010/4004) while attached — full disposal is deferred to
   *  detach() so the final output stays visible until the pane goes away. */
  private ended = false;
  /** Whether a socket ever reached onopen — a later onopen is a REconnect,
   *  whose full-buffer replay must not append a duplicate history. */
  private everConnected = false;
  /** Consecutive closes without a successful open — breadcrumb counter. */
  private consecutiveDrops = 0;
  /** Armed by the ED3 parser hook: the app WIPED the scrollback (codex's
   *  ratatui does `\x1b[2J\x1b[3J` + full rebuild on every resize). The
   *  content a parked viewport was reading no longer exists — after the
   *  frame finishes parsing, land at the live tail instead of stranding the
   *  user at the absolute top of the rebuilt buffer (the reopened "codex
   *  jumps to top" bug, ADR-086 follow-up). Deliberate consequence: a stream
   *  that wipes EVERY frame (e.g. a loop calling `clear` with E3) makes
   *  parking impossible — accepted, because after a real wipe there is
   *  nothing left to park in; if a session ever "can't scroll up", look for
   *  per-frame ED3 in its stream first. */
  private repinAfterWrite = false;
  /** Armed on WebGL (re)creation; consumed by applyFit's settled branch for
   *  a second full-viewport refresh against the SETTLED atlas. */
  private pendingRecreateRefresh = false;

  /** Pane connection chip sink (per mount, like onFollowChange). */
  private onConnectionChange: ((c: PaneConnection) => void) | null = null;
  private connection: PaneConnection = PANE_OK;
  /** This pane's current socket generation (from the page-wide counter). */
  private gen = 0;
  /** When an unanswered keystroke was sent; null = disarmed. */
  private armedAt: number | null = null;
  /** Whether that keystroke should visibly produce output. Only then can a
   *  silent agent be blamed; any key can still prove the SOCKET dead. */
  private armedCountable = false;
  private probing = false;
  private probeFailures = 0;
  private nextProbeAt = 0;
  /** The dropped-keys notice is waiting for a pane to show it on. */
  private noticePending = false;
  /** Terminal replies dropped during the current replay (debug breadcrumb). */
  private droppedReplies = 0;
  /** This socket's server advertised acked input (OSC 7777 …input-ack=1). */
  private ackMode = false;
  private ackSeq = 0;
  /** performance.now() at this socket's onopen — the zero of sentAtMs. */
  private openedAt = 0;
  /** Set by the replay-begin marker: re-fit to the pane once the replay ends. */
  private refitAfterReplay = false;
  /** The status transport went stale while this pane was in acked mode. Its
   *  own socket MAY be half-open (no onclose ever fires there), so on
   *  recovery it sends one probe instead of being cut blindly. */
  private suspectSocket = false;
  /** An in-flight liveness probe: an EMPTY acked frame. A healthy socket
   *  acks it within milliseconds; no ack by ACK_GIVE_UP_MS → reconnect. */
  private probe: { seq: number; t: number } | null = null;
  /** Acked frames in flight: seq → when sent, and what kind of key. */
  private readonly pending = new Map<
    number,
    { t: number; user: boolean; countable: boolean }
  >();
  /** Every counted drop is KNOWN unsent (so the notice can say "weren't"
   *  instead of "may not have been"). */
  private droppedExact = true;
  /** Countable keystrokes sent since the last byte back — they may be
   *  stranded if this socket is abandoned. */
  private unconfirmedKeys = 0;
  /** Countable keystrokes refused (socket not open) or stranded, since the
   *  pane was last healthy — surfaced so a drop is never silent. */
  private droppedKeys = 0;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  /** Until this time, terminal query replies are replay artifacts — drop
   *  them (see REPLAY_END_OSC). */
  private replayUntil = 0;
  /** OSC 52 side of the replay boundary (ADR-166). Armed at onopen, cleared
   *  ONLY when the end marker is parsed: unlike the reply window it has no
   *  clock, because a slow replay (1MB over a remote link) outlives any cap,
   *  and an old copy parsed after a cap would land on the clipboard. */
  private clipboardReplay = false;
  /** The server framed this replay with a begin marker, so an end marker is
   *  coming. Without one (a server older than ?replayGeom), the clipboard
   *  falls back to the reply window's clock. */
  private replayFramed = false;
  /** Replayed OSC 52 writes dropped this replay (debug breadcrumb). */
  private droppedClipboardWrites = 0;
  /** Last pointer/key press inside THIS pane (ADR-166 gesture gate). */
  private lastGestureAt = Number.NEGATIVE_INFINITY;
  /** The last copy this pane put on the clipboard. Claude Code re-sends a
   *  selection still held while output streams; a re-send past the gesture
   *  window is dropped quietly, not reported as blocked. */
  private lastAppliedCopy: string | null = null;

  private userScrolledUp = false;
  private programmaticScroll = false;
  private retryDelay = 1000;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private scrollTimer: ReturnType<typeof setTimeout> | null = null;
  private inertiaRaf: number | null = null;
  // Assigned in installLifecycle() (the constructor tail); left undefined
  // only when construction failed partway — the rollback catch guards reads.
  private resizeObserver?: ResizeObserver;
  private handleVisibility?: () => void;
  private handleFocus?: () => void;

  // Last host box we actually fit to — lets us skip redundant fits (a
  // ResizeObserver can fire without a real dimension change), which is what
  // bakes sub-pixel cell-measurement drift into a stepwise shrink. Reset to 0
  // to force the next fit (e.g. after an implausible mis-measure).
  private lastFitW = 0;
  private lastFitH = 0;

  constructor(sessionId: string) {
    this.sessionId = sessionId;

    this.host = document.createElement("div");
    this.host.style.width = "100%";
    this.host.style.height = "100%";
    // Capture phase: seen before xterm's own handlers, whatever they do with
    // the event, and only for presses inside this pane.
    const markGesture = () => {
      this.lastGestureAt = Date.now();
    };
    this.host.addEventListener("pointerdown", markGesture, true);
    // A drag's END too: Claude Code copies when the selection is released,
    // and a careful selection can take longer than the window.
    this.host.addEventListener("pointerup", markGesture, true);
    this.host.addEventListener("keydown", markGesture, true);

    const backend = backendFactory(
      {
        cursorBlink: true,
        fontSize: 14,
        fontFamily:
          '"Berkeley Mono", "JetBrains Mono", "Fira Code", "Cascadia Code", Menlo, monospace',
        theme: THEMES[useStore.getState().theme].terminal,
        scrollback: 10000,
      },
      ({ text, ok }) =>
        this.onClipboardCopy?.({ kind: ok ? "copied" : "failed", text }),
      // Asked at PARSE time for every OSC 52 (ADR-166).
      (text) => this.allowClipboardWrite(text),
    );
    this.terminal = backend.terminal;
    this.fitAddon = backend.fitAddon;
    this.createWebglAddon = backend.createWebglAddon;

    try {
      this.terminal.open(this.host);
    } catch (err) {
      this.terminal.dispose();
      throw err;
    }

    // Everything below installs per-SESSION resources (document/window
    // listeners, a ResizeObserver, the WebSocket). A throw partway through
    // must roll them back here — the entry never enters the cache, so
    // dispose() would be unreachable and the listeners would leak forever
    // (and the leaked visibility handler could even reconnect the orphan).
    try {
      this.installLifecycle();
    } catch (err) {
      if (this.handleVisibility)
        document.removeEventListener("visibilitychange", this.handleVisibility);
      if (this.handleFocus)
        window.removeEventListener("focus", this.handleFocus);
      this.resizeObserver?.disconnect();
      this.wsRef.current?.close();
      this.wsRef.current = null;
      this.terminal.dispose();
      throw err;
    }
  }

  /** Constructor tail — split out solely so the rollback catch above can
   *  wrap it without indenting 100 lines. Runs exactly once. */
  private installLifecycle(): void {
    installConnectionWatch();
    this.terminal.attachCustomKeyEventHandler((event) =>
      handleKeyEvent(event, this.terminal, this.wsRef, (data) =>
        this.sendInput(data),
      ),
    );
    this.terminal.registerLinkProvider(new UrlLinkProvider(this.terminal));
    // ED3 = erase scrollback. Never consumed (xterm's own handling proceeds);
    // we only OBSERVE it to arm the parked-viewport re-pin above.
    const observeWipe = (params: (number | number[])[]) => {
      const p0 = Array.isArray(params[0]) ? params[0][0] : params[0];
      if (p0 === 3 && this.userScrolledUp) this.repinAfterWrite = true;
      return false; // never consume — xterm's own ED handling proceeds
    };
    this.terminal.parser.registerCsiHandler({ final: "J" }, observeWipe);
    // DECSED 3 (\x1b[?3J) trims the scrollback through the same xterm path.
    this.terminal.parser.registerCsiHandler(
      { prefix: "?", final: "J" },
      observeWipe,
    );
    // xterm.js handles OSC 8 hyperlinks via the linkHandler constructor
    // option in xterm-backend.ts (Ctrl/Cmd+Click gated).

    this.terminal.onScroll(() => {
      if (this.disposed || this.programmaticScroll) return;
      const buf = this.terminal.buffer.active;
      const atBottom = buf.baseY - buf.viewportY <= 1;
      this.setUserScrolledUp(!atBottom);
    });

    this.terminal.onData((data) => {
      // xterm answering a query it parsed in the REPLAYED scrollback is not
      // input — sending it would type "1;2c" into the agent's prompt.
      if (this.isReplaying() && isTerminalReply(data)) {
        this.droppedReplies++;
        return;
      }
      this.sendInput(data);
    });
    // End of the replay: the server's OSC 7777 marker was just PARSED — every
    // replayed query has been answered (and dropped) by now, so live replies
    // from here on are real.
    this.terminal.parser.registerOscHandler(REPLAY_END_OSC, (data) => {
      // Start of the replay: the PTY's size (?replayGeom=1). Full-screen TUIs
      // draw on the alternate screen, which never reflows, so the replay must
      // be parsed at the size it was drawn for. A fresh terminal is still at
      // its 80x24 default here and used to show the content in an 80-column
      // strip with the rest black. NOT the end of the replay: the reply
      // window stays open until the end marker.
      if (data.startsWith(REPLAY_BEGIN_TOKEN)) {
        this.replayFramed = true;
        const geom = parseReplayGeometry(data);
        if (geom) {
          this.terminal.resize(geom.cols, geom.rows);
          this.refitAfterReplay = true;
        }
        return true;
      }
      serverSendsReplayMark = true;
      // Capability negotiation rides on the same marker: only a server that
      // SAYS it understands binary acked frames ever gets one. Everything
      // typed before this point went as plain text, the old way.
      if (data.includes(INPUT_ACK_TOKEN)) this.ackMode = true;
      this.endClipboardReplay();
      this.endReplayWindow();
      if (this.refitAfterReplay) {
        // Back to the pane's size. The cache is invalidated so the fit is
        // applied (and the PTY resized) even though the box itself didn't
        // change: a real size change is what makes the TUI repaint.
        this.refitAfterReplay = false;
        this.lastFitW = 0;
        this.lastFitH = 0;
        this.scheduleFit();
      }
      return true; // consumed; nothing to render
    });

    this.handleVisibility = () => {
      if (
        document.visibilityState === "visible" &&
        this.wsRef.current?.readyState !== WebSocket.OPEN &&
        this.wsRef.current?.readyState !== WebSocket.CONNECTING
      ) {
        this.retryDelay = 1000;
        this.connect();
      }
    };
    document.addEventListener("visibilitychange", this.handleVisibility);

    this.handleFocus = () => {
      if (this.disposed) return;
      if (
        this.isHostVisible() &&
        this.wsRef.current?.readyState === WebSocket.OPEN
      ) {
        // Re-fit (plausibility-guarded) to correct any stale size taken
        // while unfocused. NO repaint nudge: the old cols−1→cols fake-resize
        // pair made ratatui (codex) clear-and-rebuild its whole screen INC.
        // an \x1b[3J scrollback wipe on every window refocus — the "codex
        // jumps to top" bug. Repaint-after-unfocus is covered since the
        // keep-alive cache: WebGL recreates on attach and onContextLoss.
        if (!this.applyFit()) this.scheduleFit();
      }
    };
    window.addEventListener("focus", this.handleFocus);

    this.resizeObserver = new ResizeObserver(() => {
      const isVisible = this.isHostVisible();

      // Dispose WebGL when hidden to free GPU context for the active terminal
      if (!isVisible) {
        if (this.webglAddon) {
          this.webglAddon.dispose();
          this.webglAddon = null;
        }
        return;
      }

      // Load WebGL when becoming visible (GPU rendering for xterm.js)
      const hadAddon = !!this.webglAddon;
      this.loadWebglAddon();

      const w = this.host.offsetWidth;
      const h = this.host.offsetHeight;
      if (!hadAddon && this.webglAddon) {
        // Just (re)created the renderer this tick — it hasn't measured its
        // cell yet, so fit on a settled frame (scheduleFit retries until the
        // fit is plausible) rather than synchronously against a stale cell.
        this.scheduleFit();
      } else if (w !== this.lastFitW || h !== this.lastFitH) {
        // Box actually changed — fit now; if the renderer looks unsettled,
        // applyFit invalidates the cache and scheduleFit retries next frame.
        if (!this.applyFit()) this.scheduleFit();
      }
    });
    this.resizeObserver.observe(this.host);

    this.installTouchScroll();
    this.connect();
  }

  isAttached(): boolean {
    return this.attachedTo !== null;
  }

  /** Reparent the live terminal into a mounted pane. */
  attach(container: HTMLElement, onClipboardCopy: ClipboardCopySink): void {
    if (this.disposed) return;
    this.attachedTo = container;
    this.onClipboardCopy = onClipboardCopy;
    container.appendChild(this.host);
    // Theme may have changed while this terminal sat detached.
    this.terminal.options.theme = THEMES[useStore.getState().theme].terminal;
    this.loadWebglAddon();
    this.scheduleFit();
    // The buffer may have advanced while hidden; keep the tail pinned unless
    // the user had scrolled up (same rule the live stream follows).
    if (!this.userScrolledUp) {
      this.scrollToTail();
    }
  }

  /** Take the terminal off-screen but KEEP it alive (buffer, WS, parser).
   *  The host element is removed from the pane; WebGL is released.
   *
   *  `container` is the mount asking to detach: dockview can create the NEW
   *  panel's mount before the old panel's React cleanup runs, and a stale
   *  cleanup must not rip the host out of the newer pane. Pass the mount's
   *  own container; a mismatch is a no-op. Omit only from dispose(), which
   *  detaches unconditionally. */
  detach(container?: HTMLElement): void {
    if (this.attachedTo === null) return;
    if (container !== undefined && this.attachedTo !== container) return;
    this.attachedTo = null;
    this.detachedAt = Date.now();
    this.onClipboardCopy = null;
    this.onFollowChange = null;
    this.onConnectionChange = null;
    if (this.webglAddon) {
      this.webglAddon.dispose();
      this.webglAddon = null;
    }
    this.host.remove();
    // Deferred session-end: the PTY died while this pane was showing the
    // final output; teardown waited so the user kept seeing it. Finish now.
    if (this.ended && !this.disposed) this.dispose();
  }

  /** Full teardown — removes itself from the cache, so it is safe to call
   *  from anywhere (LRU eviction, session-end close code, tests). */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    uncache(this);
    this.detach();
    if (this.inertiaRaf !== null) cancelAnimationFrame(this.inertiaRaf);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.scrollTimer) clearTimeout(this.scrollTimer);
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    if (this.handleVisibility)
      document.removeEventListener("visibilitychange", this.handleVisibility);
    if (this.handleFocus) window.removeEventListener("focus", this.handleFocus);
    this.resizeObserver?.disconnect();
    this.wsRef.current?.close();
    this.wsRef.current = null;
    this.terminal.dispose();
  }

  /** The session is gone server-side (4010/4004). Free the cache slot and
   *  stop all retry machinery immediately — but if a pane is still showing
   *  this terminal, keep the DOM (and the instance) alive until that pane's
   *  detach(), so the final output (last prompt, build summary) stays visible
   *  until dockview prunes the dead panel. */
  private endSession(): void {
    this.wsRef.current = null; // already closed; never reconnect
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.isAttached()) {
      this.ended = true;
      uncache(this);
    } else {
      this.dispose();
    }
  }

  /** Bind (or clear) the mount's follow-state indicator; fires immediately
   *  with the current state so the pill is correct on attach — including on
   *  an UNFOCUSED pane whose viewport was parked while the user was away. */
  bindFollowIndicator(cb: ((followOff: boolean) => void) | null): void {
    this.onFollowChange = cb;
    cb?.(this.userScrolledUp);
  }

  /** Every byte the user sends goes through here (xterm onData AND the
   *  mod-key bindings), so no input path can bypass the accounting. */
  private sendInput(data: string): void {
    const user = isUserInput(data);
    if (this.wsRef.current?.readyState === WebSocket.OPEN && this.ackMode) {
      // Acked path: the server writes it and says so; silence is measured
      // per keystroke by the tick (see ackTick).
      const seq = ++this.ackSeq;
      this.wsRef.current.send(
        encodeInputFrame(seq, performance.now() - this.openedAt, data),
      );
      if (user) {
        this.pending.set(seq, {
          t: Date.now(),
          user: true,
          countable: isCountableInput(data),
        });
      }
      return;
    }
    if (this.wsRef.current?.readyState === WebSocket.OPEN) {
      this.wsRef.current.send(data);
      if (user) {
        this.unconfirmedKeys++;
        if (this.armedAt === null) {
          this.armedAt = Date.now();
          this.armedCountable = isCountableInput(data);
        } else if (isCountableInput(data)) {
          this.armedCountable = true;
        }
      }
    } else if (user) {
      // Input stays live while reconnecting (Terry's call), but a key the
      // socket can't carry is DROPPED — counted and shown, never buffered for
      // a late burst. Esc / Ctrl+C count too: an interrupt that didn't land
      // is the one the user most needs to know about.
      this.droppedKeys++;
      if (this.connection.kind === "lost") {
        this.setConnection(this.lostState());
      }
    }
  }

  /** True while the bytes being parsed are the server's scrollback replay. */
  private isReplaying(): boolean {
    return Date.now() < this.replayUntil;
  }

  /** May an OSC 52 parsed NOW write the clipboard? (ADR-166) A live write
   *  blocked on a visible pane tells the user; replay and hidden-pane drops
   *  are silent (console.debug only). */
  private allowClipboardWrite(text: string): boolean {
    const verdict = clipboardWriteVerdict({
      replaying: this.isClipboardReplay(),
      attached: this.attachedTo !== null,
      msSinceGesture: Date.now() - this.lastGestureAt,
    });
    if (verdict === "apply") {
      this.lastAppliedCopy = text;
      return true;
    }
    if (verdict === "replay") {
      this.droppedClipboardWrites++;
      return false;
    }
    console.debug(
      `[terminal] session ${this.sessionId.slice(0, 8)}: clipboard write (OSC 52) blocked: ${verdict === "hidden" ? "pane not on screen" : "no recent click or key press in this pane"}`,
    );
    // Still dropped, never re-applied: since that copy the user may have
    // copied something else, which a re-apply would overwrite. But it's the
    // user's own selection, not a refused write, so no "blocked" toast.
    const resend = text === this.lastAppliedCopy;
    if (verdict === "no-gesture" && !resend) {
      this.onClipboardCopy?.({ kind: "blocked" });
    }
    return false;
  }

  private isClipboardReplay(): boolean {
    if (!this.clipboardReplay) return false;
    // A framed replay ends with its end marker, however long it takes.
    return this.replayFramed || this.isReplaying();
  }

  private endClipboardReplay(): void {
    this.clipboardReplay = false;
    if (this.droppedClipboardWrites > 0) {
      console.debug(
        `[terminal] session ${this.sessionId.slice(0, 8)}: ignored ${this.droppedClipboardWrites} clipboard write${this.droppedClipboardWrites === 1 ? "" : "s"} (OSC 52) from the scrollback replay`,
      );
    }
    this.droppedClipboardWrites = 0;
  }

  private endReplayWindow(): void {
    this.replayUntil = 0;
    if (this.droppedReplies > 0) {
      console.debug(
        `[terminal] session ${this.sessionId.slice(0, 8)}: dropped ${this.droppedReplies} terminal repl${this.droppedReplies === 1 ? "y" : "ies"} provoked by the scrollback replay`,
      );
    }
    this.droppedReplies = 0;
  }

  /** Bind (or clear) the mount's pane-connection chip; fires immediately. A
   *  dropped-keys notice that arrived while no pane showed it starts its
   *  dismiss timer only now — it must be SEEN, not just emitted. */
  bindConnectionIndicator(cb: ((c: PaneConnection) => void) | null): void {
    this.onConnectionChange = cb;
    cb?.(this.connection);
    if (cb && this.noticePending) this.startNoticeTimer();
  }

  private startNoticeTimer(): void {
    this.noticePending = false;
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => {
      this.noticeTimer = null;
      if (this.connection.kind === "ok") this.setConnection(PANE_OK);
    }, DROPPED_NOTICE_MS);
  }

  private lostState(): PaneConnection {
    return {
      kind: "lost",
      droppedKeys: this.droppedKeys,
      exact: this.droppedExact,
    };
  }

  /** Move every in-flight keystroke into the dropped count. Acked frames the
   *  pane gave up on (≥ ACK_GIVE_UP_MS) are KNOWN unwritten — the server
   *  refuses frames that old; anything younger, or sent the old unacked
   *  way, only MAY be. */
  private strandInFlight(now = Date.now()): void {
    let n = this.unconfirmedKeys;
    if (this.unconfirmedKeys > 0) this.droppedExact = false;
    for (const p of this.pending.values()) {
      if (!p.user) continue;
      n++;
      if (now - p.t < ACK_GIVE_UP_MS) this.droppedExact = false;
    }
    this.droppedKeys += n;
    this.unconfirmedKeys = 0;
    this.pending.clear();
  }

  private agentNeedsInput(): boolean {
    // A permission / choice dialog is on screen: a letter may legitimately
    // print nothing, and the dialog already says the agent is waiting on you.
    return (
      agentsSocket.getSnapshot().statuses.get(this.sessionId)?.state.status ===
      "needs_input"
    );
  }

  private providerMeasured(): boolean {
    const provider = useStore
      .getState()
      .sessions.find((x) => x.id === this.sessionId)?.provider;
    return !!provider && SILENT_CHIP_PROVIDERS.has(provider);
  }

  private setConnection(c: PaneConnection): void {
    this.connection = c;
    this.onConnectionChange?.(c);
  }

  /** Abandon this pane's socket and reconnect now. Keys already sent on it
   *  but never answered may be stranded (the server fences them if they
   *  arrive late), so they're counted with the refused ones. */
  forceReconnect(): void {
    if (this.disposed || this.ended) return;
    this.strandInFlight();
    this.disarm();
    this.setConnection(this.lostState());
    this.retryDelay = 1000;
    this.connect();
  }

  /** Transport went stale: this pane's socket MAY share the dead path.
   *  With acked input the pane learns its own socket's health within ~1s of
   *  the next keystroke, so it is NOT cut here: every reconnect is a full
   *  reset + replay, and cutting every pane whenever the status heartbeat
   *  went stale on a busy server replayed every pane over and over. Without
   *  acks (older server) the pane has no other signal, so it still is. */
  transportLost(): void {
    if (this.disposed || this.ended || this.connection.kind === "lost") return;
    if (this.ackMode) {
      this.suspectSocket = true;
      return;
    }
    this.forceReconnect();
  }

  /** Transport recovered: reconnect a pane that was cut loose now, instead
   *  of waiting out its backoff (or a handshake that hung during the outage). */
  transportRecovered(): void {
    if (this.disposed || this.ended) return;
    if (this.connection.kind === "lost") {
      this.retryDelay = 1000;
      this.connect();
      return;
    }
    // Not cut while the transport was down (acked mode): find out whether
    // this pane's own socket survived, instead of assuming. A pane someone is
    // only WATCHING on a half-open socket would otherwise never recover.
    if (this.suspectSocket) {
      this.suspectSocket = false;
      this.sendProbe();
    }
  }

  private sendProbe(): void {
    const ws = this.wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !this.ackMode) {
      this.forceReconnect();
      return;
    }
    const seq = ++this.ackSeq;
    ws.send(encodeInputFrame(seq, performance.now() - this.openedAt, ""));
    this.probe = { seq, t: Date.now() };
  }

  /** Input watchdog, driven by the module tick. Only attached panes — a
   *  hidden pane can't be typed into. Skipped while the transport itself is
   *  down: the status bar already says so, and a per-pane chip on top would
   *  just repeat it once per pane. */
  watchdogTick(now: number): void {
    // A liveness probe nobody acked: the socket is half-open. Hidden panes
    // too (they'd show stale output when reattached).
    if (this.probe && now - this.probe.t >= ACK_GIVE_UP_MS) {
      console.warn(
        `[terminal] session ${this.sessionId.slice(0, 8)}: liveness probe unacknowledged for ${now - this.probe.t}ms — reconnecting the pane`,
      );
      this.probe = null;
      this.forceReconnect();
      return;
    }
    if (this.ackMode) {
      this.ackTick(now);
      return;
    }
    if (
      this.armedAt === null ||
      this.probing ||
      this.disposed ||
      this.ended ||
      !this.isAttached() ||
      transportHealth !== "connected" ||
      this.connection.kind !== "ok" ||
      now - this.armedAt < WATCHDOG_MS ||
      now < this.nextProbeAt
    ) {
      return;
    }
    void this.probeIo(this.armedAt);
  }

  /** The acked-input watchdog. Every threshold is 15–30× the worst healthy
   *  answer measured under load (see connectionWatch.ts). */
  private ackTick(now: number): void {
    if (
      this.disposed ||
      this.ended ||
      !this.isAttached() ||
      transportHealth !== "connected" ||
      this.connection.kind === "lost"
    ) {
      return;
    }
    // 1. Is my typing reaching the server?
    let oldest = Number.POSITIVE_INFINITY;
    let userKeys = 0;
    for (const p of this.pending.values()) {
      if (!p.user) continue;
      userKeys++;
      if (p.t < oldest) oldest = p.t;
    }
    if (userKeys > 0) {
      const age = now - oldest;
      if (age >= ACK_GIVE_UP_MS) {
        console.warn(
          `[terminal] session ${this.sessionId.slice(0, 8)}: ${userKeys} keystroke(s) unacknowledged for ${age}ms — reconnecting the pane`,
        );
        this.forceReconnect();
        return;
      }
      if (age >= ACK_LATE_MS) {
        if (
          this.connection.kind !== "unacked" ||
          this.connection.keys !== userKeys
        ) {
          this.setConnection({ kind: "unacked", keys: userKeys });
        }
        return;
      }
    }
    if (this.connection.kind === "unacked") this.setConnection(PANE_OK);
    // 2. The server has it — is the agent answering?
    if (this.armedAt === null || !this.armedCountable) return;
    if (this.agentNeedsInput() || !this.providerMeasured()) {
      if (
        this.connection.kind === "waiting" ||
        this.connection.kind === "silent"
      )
        this.setConnection(PANE_OK);
      return;
    }
    const age = now - this.armedAt;
    if (age >= WATCHDOG_MS) {
      if (this.connection.kind !== "silent") {
        this.setConnection({ kind: "silent", since: this.armedAt });
      }
    } else if (age >= WAITING_MS && this.connection.kind === "ok") {
      this.setConnection({ kind: "waiting", since: this.armedAt });
    }
  }

  /** A server ack: the keystroke is in the agent's PTY. A printing key now
   *  waits for the agent's echo (the "waiting / not responding" clock). */
  private onAck(seq: number): void {
    if (this.probe?.seq === seq) {
      this.probe = null;
      return;
    }
    const p = this.pending.get(seq);
    if (!p) return;
    this.pending.delete(seq);
    if (p.user && p.countable && this.armedAt === null) {
      this.armedAt = Date.now();
      this.armedCountable = true;
    }
    if (this.connection.kind === "unacked") {
      let overdue = false;
      const now = Date.now();
      for (const q of this.pending.values()) {
        if (q.user && now - q.t >= ACK_LATE_MS) overdue = true;
      }
      if (!overdue) this.setConnection(PANE_OK);
    }
  }

  private disarm(): void {
    this.armedAt = null;
    this.armedCountable = false;
    this.probeFailures = 0;
    this.nextProbeAt = 0;
  }

  private async probeIo(armedAt: number): Promise<void> {
    this.probing = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3_000);
    let io: IoProbe;
    try {
      io = await request<IoProbe>(
        `/api/agents/${encodeURIComponent(this.sessionId)}/io`,
        { fresh: true, signal: controller.signal },
      );
    } catch (err) {
      if (this.armedAt !== armedAt || this.disposed || this.ended) return;
      // 404: no live PTY (session ending — its 4010 is on the way) or a
      // server too old to have /io. Nothing to judge; stand down.
      if (err instanceof ApiError && err.status === 404) {
        this.disarm();
        return;
      }
      // Anything else (401, 5xx, timeout) with the transport still "healthy":
      // the server can't vouch for our unanswered key. Back off, say so, and
      // after a few tries cut the pane loose — a reconnect is cheap and its
      // own failure is visible, whereas waiting forever is not.
      this.probeFailures++;
      this.nextProbeAt = Date.now() + PROBE_RETRY_MS;
      if (this.probeFailures === 1) {
        console.warn(
          `[terminal] session ${this.sessionId.slice(0, 8)}: /io probe failed (${err instanceof ApiError ? (err.status ?? err.code) : String(err)}); retrying`,
        );
      }
      if (this.probeFailures >= MAX_PROBE_FAILURES) {
        console.warn(
          `[terminal] session ${this.sessionId.slice(0, 8)}: input unanswered and the server can't confirm it after ${this.probeFailures} probes — reconnecting the pane`,
        );
        this.forceReconnect();
      }
      return;
    } finally {
      clearTimeout(timeout);
      this.probing = false;
    }
    // A byte (or a reconnect) landed while we asked — already answered.
    if (this.armedAt !== armedAt || this.disposed || this.ended) return;
    this.probeFailures = 0;
    const verdict = classifyIoProbe(io, Date.now() - armedAt);
    if (verdict === "socket-dead") {
      console.warn(
        `[terminal] session ${this.sessionId.slice(0, 8)}: input unanswered and the server never saw it — reconnecting the pane`,
      );
      this.forceReconnect();
      return;
    }
    const provider = useStore
      .getState()
      .sessions.find((x) => x.id === this.sessionId)?.provider;
    if (
      this.armedCountable &&
      provider &&
      SILENT_CHIP_PROVIDERS.has(provider) &&
      !this.agentNeedsInput()
    ) {
      this.setConnection({ kind: "silent", since: armedAt });
    } else {
      // The server has the key but it can't prove the agent stuck (an arrow
      // at a boundary legitimately prints nothing; an unmeasured provider may
      // go quiet mid-turn). No chip; stop re-probing until the next byte
      // re-arms us.
      this.disarm();
    }
  }

  /** One-click recovery for a parked viewport: back to the live tail. Works
   *  on a deferred-ended session too (final output still on screen) — only a
   *  fully disposed instance refuses (its xterm would throw). */
  jumpToLatest(): void {
    if (this.disposed) return;
    this.scrollToTail();
    this.setUserScrolledUp(false);
  }

  /** Scroll to the live tail without the onScroll handler mistaking it for a
   *  user scroll (which would flip userScrolledUp and park the pane). */
  private scrollToTail(): void {
    this.programmaticScroll = true;
    this.terminal.scrollToBottom();
    this.programmaticScroll = false;
  }

  private setUserScrolledUp(v: boolean): void {
    if (this.userScrolledUp === v) return;
    this.userScrolledUp = v;
    this.onFollowChange?.(v);
  }

  private isHostVisible(): boolean {
    return this.host.offsetWidth > 0 && this.host.offsetHeight > 0;
  }

  private setStatusIfActive(status: string): void {
    const { activePane, setStatus } = useStore.getState();
    if (activePane?.type === "session" && activePane.id === this.sessionId) {
      setStatus(status);
    }
  }

  private connect(): void {
    // `ended` too, not just `disposed`: after a deferred session-end the
    // instance is intentionally alive (final output on screen) — a
    // visibilitychange-driven reconnect to the dead session would reach
    // onopen before the server's 4004 close, and its reset() would blank
    // exactly the output the deferral preserves.
    if (this.disposed || this.ended) return;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.scrollTimer) {
      clearTimeout(this.scrollTimer);
      this.scrollTimer = null;
    }
    this.wsRef.current?.close();

    // client + gen let the server fence input that arrives late on a socket
    // this pane has already replaced (routes/terminal.ts). Query params, not
    // a socket message: an unknown message would be typed into the agent by
    // an older server.
    this.gen = ++nextGen;
    // Anything still in flight belonged to the socket being replaced.
    this.strandInFlight();
    this.ackMode = false; // re-negotiated per socket, via the replay marker
    this.ackSeq = 0;
    this.probe = null; // belonged to the socket being replaced
    this.suspectSocket = false;
    // The zero for sentAtMs is taken BEFORE the socket exists, so it always
    // precedes the server's own open. The server then under-estimates a
    // frame's age by at most the handshake time. Taken in onopen instead, a
    // late dispatch (main thread busy with other panes' replays) would make
    // every frame look older than it is, and past INPUT_MAX_AGE_MS the server
    // would silently drop every key on a healthy socket.
    this.openedAt = performance.now();
    const ws = new WebSocket(
      `${WS_URL}/ws/terminal/${this.sessionId}?client=${TERMINAL_CLIENT_ID}&gen=${this.gen}&replayMark=1&inputAck=1&replayGeom=1`,
    );
    // Acks arrive as binary frames; ArrayBuffer keeps decoding synchronous.
    ws.binaryType = "arraybuffer";

    ws.onopen = () => {
      // Superseded-socket guard: connect() may replace this socket before its
      // events land; a stale socket must never act on the live state.
      if (this.wsRef.current !== ws || this.disposed) return;
      this.retryDelay = 1000;
      this.consecutiveDrops = 0;
      // The server replays the FULL scrollback on every connect. On a
      // REconnect (sleep/wake, network blip, server restart) the terminal
      // still holds that history — without a reset the replay would append a
      // duplicate copy, and since this instance now outlives mounts the
      // duplication would be permanent and cumulative.
      if (this.everConnected) this.terminal.reset();
      this.everConnected = true;
      // The full-scrollback replay starts now (first connect too — a page
      // reload replays exactly the same way).
      this.droppedReplies = 0;
      // Armed in PARSE order, not now: xterm parses its write queue later, so
      // a LIVE copy the old socket delivered may still be queued. An empty
      // write's callback runs after everything queued before it and before
      // this socket's replay frames (ADR-166).
      this.terminal.write("", () => {
        if (this.wsRef.current !== ws || this.disposed) return;
        this.clipboardReplay = true;
        this.replayFramed = false;
        this.droppedClipboardWrites = 0;
      });
      this.replayUntil =
        Date.now() +
        (serverSendsReplayMark
          ? REPLAY_REPLY_CAP_MS
          : REPLAY_REPLY_CAP_UNCONFIRMED_MS);
      // Follow-state resets ONLY once the socket actually opened (reset +
      // full replay re-pin the bottom). Resetting at connect START would
      // dismiss the pill during a FAILED reconnect attempt while the
      // viewport is still genuinely parked.
      this.setUserScrolledUp(false);
      // A flag armed by a pre-reconnect frame must not survive into the new
      // socket's life — its consuming callback may never have fired (write
      // threw / socket died), and a stale arm would yank an unrelated later
      // frame.
      this.repinAfterWrite = false;
      this.setStatusIfActive(`connected: ${this.sessionId.slice(0, 8)}`);
      // Healthy again. Keys that couldn't be carried stay visible for a
      // moment ("N keystrokes may not have been sent") rather than vanishing
      // with the chip.
      this.disarm();
      this.unconfirmedKeys = 0;
      const dropped = this.droppedKeys;
      const exact = this.droppedExact;
      this.droppedKeys = 0;
      this.droppedExact = true;
      this.setConnection({ kind: "ok", droppedKeys: dropped, exact });
      if (this.noticeTimer) {
        clearTimeout(this.noticeTimer);
        this.noticeTimer = null;
      }
      this.noticePending = false;
      if (dropped > 0) {
        if (this.onConnectionChange) this.startNoticeTimer();
        else this.noticePending = true; // shown on the next attach
      }
      // The reconnect-path repaint nudge is RETAINED — this is where it was
      // born (#16: "fixes cursor-below-rendering after buffer replay"): the
      // replayed bytes can leave a full-screen TUI's cursor/screen state
      // subtly stale until the app itself redraws. Firing it here is safe
      // for the ADR-087 jump: onopen just reset follow-state to pinned, so
      // codex's 3J rebuild cannot strand a parked viewport (and the ED3
      // hook is the net). Only the WINDOW-FOCUS nudge was the bug — that
      // one fired on every app-switch against the user's parked state.
      if (document.hasFocus() && this.isAttached()) {
        nudgeResize(ws, this.terminal);
      }
    };

    ws.onmessage = (event) => {
      if (this.wsRef.current !== ws || this.disposed) return;
      // Binary = the control plane (acks). NEVER written to the terminal.
      if (typeof event.data !== "string") {
        const seq =
          event.data instanceof ArrayBuffer ? decodeAckFrame(event.data) : null;
        if (seq !== null) this.onAck(seq);
        return;
      }
      // Any byte back answers every keystroke so far — including a busy
      // agent's spinner repaint, which is why a long tool run never trips
      // the watchdog.
      this.disarm();
      this.unconfirmedKeys = 0;
      if (
        this.connection.kind === "silent" ||
        this.connection.kind === "waiting"
      )
        this.setConnection(PANE_OK);
      try {
        this.terminal.write(event.data, () => {
          // Same superseded-socket rule as every WS handler: a callback
          // queued under socket A must not act after socket B took over
          // (onopen already reset the state it would touch).
          if (this.wsRef.current !== ws || this.disposed) return;
          if (this.repinAfterWrite) {
            this.repinAfterWrite = false;
            this.scrollToTail();
            this.setUserScrolledUp(false);
          }
        });
      } catch (err) {
        // Reachable for SYNCHRONOUS parses only — xterm parses inline on the
        // first write after user input (_didUserInput); the common async
        // path throws inside WriteBuffer instead (wedging it until the next
        // reconnect, whose onopen also clears this flag). Either way an
        // armed re-pin whose callback never fires must not leak into a
        // later, unrelated frame.
        this.repinAfterWrite = false;
        // xterm.js v6.0.0 has a bug in its DECRQM ($p) handler that throws
        // on certain escape sequences emitted by Ink (used by Claude Code).
        // An uncaught throw mid-write freezes the terminal — isolate it here
        // so the next chunk still renders.
        console.warn("terminal.write() threw, continuing:", err);
      }
      if (!this.userScrolledUp) {
        if (this.scrollTimer) clearTimeout(this.scrollTimer);
        this.scrollTimer = setTimeout(() => {
          this.scrollToTail();
        }, 100);
      }
    };

    ws.onclose = (event) => {
      // A superseded socket's close must not schedule a reconnect — that was
      // the churn loop: stale onclose arms a timer that closes the healthy
      // replacement, whose onclose arms the next, forever.
      if (this.wsRef.current !== ws || this.disposed) return;
      if (event.code === 4010 || event.code === 4004) {
        // Session ended / not found — this terminal has no future. Drop the
        // cache entry FIRST (the invariant: a dead session must not hold a
        // keep-alive slot or a reconnect loop — a throw in the store calls
        // below must not leave a zombie), then route the UI away.
        this.endSession();
        const store = useStore.getState();
        const { activePane } = store;
        if (
          activePane?.type === "session" &&
          activePane.id === this.sessionId &&
          // …UNLESS this id is mid-restart: the 4010 here is the kill leg of a
          // kill→attach under the SAME id, NOT a genuine session end. Routing the
          // pane away would drop the user to the empty state instead of keeping
          // the pane put while the fresh PTY comes up — the actual "restart
          // closes the pane" bug. restartSession bumps the reload nonce right
          // after attach, which re-acquires a terminal bound to the new PTY in
          // this same still-mounted pane. (endSession above already freed this
          // dead socket's slot, which the re-acquire needs.) See restartingIds.
          !restartingIds.has(this.sessionId)
        ) {
          store.switchPane(null);
        }
        store.fetchSessions();
        return;
      }
      if (event.code === 4011) {
        // The server fenced THIS (current) socket as superseded — it should
        // only ever fence an older generation. Reconnect as for any drop,
        // but leave a breadcrumb: the generation bookkeeping disagreed.
        console.warn(
          `[terminal] session ${this.sessionId.slice(0, 8)}: current socket (gen ${this.gen}) was fenced as superseded by the server`,
        );
      }
      this.consecutiveDrops++;
      if (this.consecutiveDrops > 0 && this.consecutiveDrops % 10 === 0) {
        // A detached cached terminal retries invisibly — leave a breadcrumb
        // so sustained failure (bad proxy, expired upgrade) is diagnosable.
        console.warn(
          `[terminal] session ${this.sessionId.slice(0, 8)}: ` +
            `${this.consecutiveDrops} consecutive WS drops, still retrying (delay ${this.retryDelay}ms)`,
        );
      }
      this.setStatusIfActive("reconnecting...");
      // Unconditional, even if already "lost": a replacement socket that
      // carried keys and then closed still stranded them.
      this.strandInFlight();
      this.disarm();
      this.setConnection(this.lostState());
      this.reconnectTimer = setTimeout(() => {
        this.retryDelay = Math.min(this.retryDelay * 2, MAX_RETRY_DELAY);
        this.connect();
      }, this.retryDelay);
    };
    ws.onerror = (event) => {
      console.warn(`WebSocket error for session ${this.sessionId}:`, event);
    };

    this.wsRef.current = ws;
  }

  // Fit the terminal to its host and push the size to the PTY — but ONLY if
  // the fit would produce a PLAUSIBLE geometry. A freshly (re)created WebGL
  // renderer may not have measured its character cell yet, so the proposed
  // cols/rows can be wildly too small (isPlausibleFit's headline case).
  // isDegenerate alone only blocks the 2×1 floor, so such a mis-measure would
  // otherwise reach the PTY and wedge the remote tty until a manual refresh
  // (the idle self-shrink). On an implausible proposal we skip both the fit
  // and the send, invalidate the cache (so a later box change still retries),
  // and let scheduleFit retry on a settled frame. Returns true when there is
  // nothing left to retry: the fit was applied, or it waits for focus.
  //
  // INVARIANT (ADR-161): xterm's size changes only together with the PTY's.
  // A pane resized on its own parses the agent's output at the wrong size,
  // and on an alternate-screen TUI (Claude no_flicker) that is LOSSY: the
  // alternate screen doesn't reflow, so a shrink drops the top rows and
  // growing back leaves blank rows at the bottom. The PTY never changed, so no
  // SIGWINCH reaches the agent and its differential renderer never repaints:
  // the bottom half sits at the top until a hard refresh. Two rules keep it:
  //  - The proposal is vetted BEFORE fit(), so a rejected size never reaches
  //    xterm.
  //  - While the window is unfocused the PTY isn't told (#125: only the
  //    focused window drives the PTY's single size, so a second dashboard
  //    window can't fight over it), so xterm isn't resized either; the fit
  //    waits for handleFocus, which re-fits and sends. Until then the pane
  //    keeps the size it last fitted while focused (the PTY's size, unless
  //    another window resized the PTY since).
  // A focused fit with no OPEN socket still applies, and sendResize sends
  // nothing. That gap closes on the reconnect: the server always sends the
  // PTY's size first (replay-begin), the pane parses the replay at it, and
  // the end marker re-fits and sends.
  private applyFit(): boolean {
    if (this.disposed || !this.isHostVisible()) return false;
    const w = this.host.offsetWidth;
    const h = this.host.offsetHeight;
    let dims: { cols: number; rows: number } | undefined;
    try {
      dims = this.fitAddon.proposeDimensions();
    } catch (err) {
      console.warn("fitAddon.proposeDimensions() failed:", err);
      return false;
    }
    if (!dims || !isPlausibleFit(dims.cols, dims.rows, w, h)) {
      this.lastFitW = 0;
      this.lastFitH = 0;
      return false;
    }
    // A plausible proposal means the renderer has settled: consume the
    // recreate refresh even when the fit itself waits for focus. A background
    // window (where WebGL context losses happen) would otherwise keep any
    // rows the unsettled first refresh got wrong. Client-only, zero bytes to
    // the PTY.
    if (this.pendingRecreateRefresh) {
      this.pendingRecreateRefresh = false;
      this.terminal.refresh(0, this.terminal.rows - 1);
    }
    if (!document.hasFocus()) return true; // waits for handleFocus
    try {
      this.fitAddon.fit();
    } catch (err) {
      console.warn("fitAddon.fit() failed:", err);
      return false;
    }
    this.lastFitW = w;
    this.lastFitH = h;
    if (this.wsRef.current) sendResize(this.wsRef.current, this.terminal);
    return true;
  }

  // Fit on the next frame(s), retrying while the renderer still reports an
  // implausible size — a single rAF isn't always enough for a recreated
  // renderer or a slow font swap to measure its cell.
  private scheduleFit(retries = 5): void {
    if (this.disposed) return;
    requestAnimationFrame(() => {
      if (this.disposed || !this.isHostVisible()) return;
      if (this.applyFit()) return;
      if (retries > 0) this.scheduleFit(retries - 1);
      // Exhausted all retries while still visible — the renderer never
      // settled. Log so a mis-sized terminal is diagnosable instead of a
      // silent give-up (the not-visible case returned above, so no noise).
      else
        console.warn(
          "[autonomOS] terminal fit still implausible after retries; leaving PTY size unchanged",
        );
    });
  }

  // Load the WebGL renderer and keep it alive across GPU context loss.
  // xterm's WebglAddon silently stops painting if its GL context is lost
  // — common when several panes each hold a context (browsers cap WebGL
  // contexts) or after a GPU reset. Without an onContextLoss handler the
  // terminal appears to freeze until something forces a full repaint. Disposing and recreating the
  // addon on context loss resumes live rendering.
  private loadWebglAddon(): void {
    if (this.disposed || this.webglAddon) return;
    // `addon` hoisted out of the try (review): the dominant throw site is
    // loadAddon()/activate() — AFTER the GL context exists but BEFORE the
    // field is assigned — so a field-based dispose in the catch was a no-op
    // exactly where the orphaned-context hazard lives.
    let addon: IWebglAddon | null = null;
    try {
      addon = this.createWebglAddon();
      if (!addon) return;
      this.terminal.loadAddon(addon);
      this.webglAddon = addon;
      // const alias: `addon` is a let for the catch's dispose, and let-
      // narrowing doesn't survive into a later-invoked closure.
      const live = addon;
      live.onContextLoss(() => {
        live.dispose();
        if (this.webglAddon === live) this.webglAddon = null;
        // Rebuild on the next visible frame so rendering resumes.
        if (!this.disposed && this.isHostVisible()) {
          this.loadWebglAddon();
          // The recreated renderer hasn't measured its character cell yet;
          // fitting against that stale/unsettled cell mis-computes cols/rows
          // and shrinks the PTY. scheduleFit re-fits on settled frames (with
          // retries + the plausibility guard) and corrects the PTY to the
          // real size, invalidating the change-cache so the ResizeObserver
          // is free to re-fit at the same box. This is the fix for the idle
          // WebGL context-loss self-shrink.
          this.scheduleFit();
        }
      });
    } catch (err) {
      console.warn("WebGL addon failed, falling back to canvas renderer:", err);
      // Dispose the LOCAL, not the field: a throw inside loadAddon/activate
      // leaves a live GL context with the field still null — the next
      // visibility toggle would create a SECOND context (the very pressure
      // that triggers context loss). Inner try keeps loadWebglAddon
      // throw-safe for attach() (dispose on a half-activated addon can
      // itself throw; an escape here would leave the pane unfitted).
      try {
        addon?.dispose();
      } catch {
        // best effort — the context is lost either way
      }
      this.webglAddon = null;
    }
    if (this.webglAddon) {
      // HARDENING (not a fix — the fullscreen-blackout bug stays open): a
      // freshly (re)created renderer paints only rows xterm marks dirty
      // afterward; force a full-viewport re-rasterization from the intact
      // buffer so any stale/blank rows a dying context left behind repaint.
      // Client-side only — zero bytes to the PTY (NOT the ADR-087 nudge
      // class), no re-stream/parse (NOT the pre-#316 slow-switch class),
      // ms-scale on rare events. Outside the try: a refresh throw must not
      // orphan the addon. Cannot fire per-frame: guarded by the
      // early-return above, so this runs only on genuine (re)creation.
      this.terminal.refresh(0, this.terminal.rows - 1);
      // The immediate refresh can rasterize against an unsettled atlas (this
      // file documents recreated renderers needing >1 frame to measure);
      // applyFit's success branch consumes this flag for one more refresh
      // once the renderer has provably settled (review suggestion).
      this.pendingRecreateRefresh = true;
    }
  }

  // Touch scroll with inertial scrolling — attached to the HOST (which moves
  // with the terminal between panes), so the listeners install exactly once.
  private installTouchScroll(): void {
    let touchStartY: number | null = null;
    let touchAccum = 0;
    let velocity = 0;
    let lastTouchTime = 0;
    const LINE_HEIGHT_FALLBACK = 14;
    const FRICTION = 0.92;
    const MIN_VELOCITY = 0.3;

    const getLineHeight = (): number =>
      (this.terminal.options.fontSize ?? LINE_HEIGHT_FALLBACK) *
      (this.terminal.options.lineHeight ?? 1);

    const stopInertia = () => {
      if (this.inertiaRaf !== null) {
        cancelAnimationFrame(this.inertiaRaf);
        this.inertiaRaf = null;
      }
    };

    this.host.addEventListener(
      "touchstart",
      (e: TouchEvent) => {
        if (e.touches.length === 1) {
          stopInertia();
          touchStartY = e.touches[0].clientY;
          touchAccum = 0;
          velocity = 0;
          lastTouchTime = Date.now();
        }
      },
      { passive: true },
    );

    this.host.addEventListener(
      "touchmove",
      (e: TouchEvent) => {
        if (this.disposed || touchStartY === null || e.touches.length !== 1)
          return;
        e.preventDefault();

        const now = Date.now();
        const dy = touchStartY - e.touches[0].clientY;
        const dt = Math.max(1, now - lastTouchTime);
        touchStartY = e.touches[0].clientY;
        lastTouchTime = now;

        velocity = 0.6 * (dy / dt) + 0.4 * velocity;

        const lineHeight = getLineHeight();
        if (lineHeight <= 0) return;
        touchAccum += dy;

        const lines = Math.trunc(touchAccum / lineHeight);
        if (lines !== 0) {
          this.terminal.scrollLines(lines);
          touchAccum -= lines * lineHeight;
        }
      },
      { passive: false },
    );

    this.host.addEventListener(
      "touchend",
      () => {
        touchStartY = null;

        if (Math.abs(velocity) < MIN_VELOCITY) {
          velocity = 0;
          touchAccum = 0;
          return;
        }

        let lastFrame = performance.now();
        let inertiaAccum = 0;

        const inertiaStep = (now: number) => {
          if (this.disposed) return;
          const dt = now - lastFrame;
          lastFrame = now;

          velocity *= FRICTION;
          if (Math.abs(velocity) < MIN_VELOCITY) {
            velocity = 0;
            this.inertiaRaf = null;
            return;
          }

          const lineHeight = getLineHeight();
          if (lineHeight <= 0) return;

          inertiaAccum += velocity * dt;
          const lines = Math.trunc(inertiaAccum / lineHeight);
          if (lines !== 0) {
            this.terminal.scrollLines(lines);
            inertiaAccum -= lines * lineHeight;
          }
          this.inertiaRaf = requestAnimationFrame(inertiaStep);
        };

        this.inertiaRaf = requestAnimationFrame(inertiaStep);
      },
      { passive: true },
    );
  }
}

/** Reconnect-only repaint nudge: briefly perturb the PTY size then restore,
 *  forcing a full-screen TUI to redraw after buffer replay (#16). Never call
 *  from focus/visibility paths — ADR-087. */
function nudgeResize(ws: WebSocket, terminal: TerminalInstance): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  const { cols, rows } = terminal;
  if (isDegenerate(cols, rows)) return;
  ws.send(JSON.stringify({ type: "resize", cols: cols - 1, rows }));
  setTimeout(() => sendResize(ws, terminal), 50);
}

function sendResize(ws: WebSocket, terminal: TerminalInstance): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  const { cols, rows } = terminal;
  if (isDegenerate(cols, rows)) return;
  ws.send(JSON.stringify({ type: "resize", cols, rows }));
}

/** Safely read a terminal buffer line as text. Returns null on error or missing line. */
function getLineText(
  terminal: TerminalInstance,
  bufferLineNumber: number,
): string | null {
  try {
    const line = terminal.buffer.active.getLine(bufferLineNumber - 1);
    return line?.translateToString(true) ?? null;
  } catch {
    return null;
  }
}

/**
 * Detects plain-text URLs (http:// and https://) in terminal output.
 * Ctrl+Click (Cmd+Click on Mac) opens them in the browser.
 */
class UrlLinkProvider implements ILinkProvider {
  private readonly pattern =
    /https?:\/\/[^\s"'`<>)\]},;]+[^\s"'`<>)\]},;.:!?]/g;
  private readonly terminal: TerminalInstance;

  constructor(terminal: TerminalInstance) {
    this.terminal = terminal;
  }

  provideLinks(
    bufferLineNumber: number,
    callback: (links: ILink[] | undefined) => void,
  ): void {
    const text = getLineText(this.terminal, bufferLineNumber);
    if (!text) {
      callback(undefined);
      return;
    }

    const links: ILink[] = [];

    let match: RegExpExecArray | null;
    // biome-ignore lint/suspicious/noAssignInExpressions: standard regex loop
    while ((match = this.pattern.exec(text)) !== null) {
      const url = match[0];
      const startX = match.index;

      links.push({
        range: {
          start: { x: startX + 1, y: bufferLineNumber },
          end: { x: startX + url.length + 1, y: bufferLineNumber },
        },
        text: url,
        activate: (event) => {
          if (hasPrimaryModifier(event)) {
            deduplicatedOpen(url);
          }
        },
      });
    }
    this.pattern.lastIndex = 0;

    callback(links.length > 0 ? links : undefined);
  }
}

/**
 * xterm's custom key handler — the terminal-side half of the key-capture
 * boundary (ADR-063). Returns false to DECLINE a key (xterm won't encode it
 * for the PTY; the event still propagates to the browser un-cancelled).
 *
 * ADR-065 freed the legacy ctrl+d/w/b swallow (dead reservations from the
 * pre-dockview split shortcuts): ctrl+d (EOF), ctrl+w-on-Mac (delete-word)
 * and ctrl+b-on-Mac (tmux prefix, readline back-char) now reach the shell
 * again. What still declines: registry-reserved chords (isReservedChord —
 * covers ctrl+b on non-Mac, where ctrl IS `mod` and mod+b is the sidebar)
 * and the mod-key cases below.
 *
 * Exported for the key-policy unit tests; only LiveTerminal wires it.
 */
export function handleKeyEvent(
  event: KeyboardEvent,
  terminal: TerminalInstance,
  wsRef: { current: WebSocket | null },
  /** The owning LiveTerminal's input path, so mod-key sends are counted
   *  like typed ones. Absent (tests, legacy callers): direct send. */
  send?: (data: string) => void,
): boolean {
  if (event.type !== "keydown") return true;

  // App-reserved chords (mod+1..9 pane switching, mod+B, mod+/ — see
  // src/shortcuts/registry.ts) are declined so xterm never encodes them for
  // the PTY. In practice the global dispatcher's capture-phase stopPropagation
  // already keeps them from reaching xterm; this consult is defense in depth
  // that keeps the terminal's decline list synchronized with the registry.
  if (isReservedChord(event)) return false;

  if (!hasPrimaryModifier(event)) return true;

  if (event.key === "c" || event.key === "v") return true;
  if (!isMac && event.shiftKey && (event.key === "C" || event.key === "V"))
    return true;

  const sendToWs = (data: string) => {
    if (send) {
      send(data);
      return;
    }
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(data);
    }
  };

  // Terminal-scoped mod bindings live in ONE documented table
  // (shortcuts/terminalKeymap.ts) — clear (moved to mod+shift+K by the
  // quick-switcher ADR), select-all, readline sends, and the deliberate mod+W
  // decline. Printed-letter matching keeps CapsLock working and Dvorak
  // un-stolen; see each entry's `why`.
  const binding = matchTerminalKey(event);
  if (!binding) return true;
  switch (binding.action.type) {
    case "clear":
      terminal.clear();
      // Best-effort for browser chords sharing the combo (Firefox non-Mac
      // Ctrl+Shift+K is its devtools console and may be browser-reserved;
      // the console can open alongside the clear — accepted).
      event.preventDefault();
      return false;
    case "selectAll":
      terminal.selectAll();
      return false;
    case "send":
      sendToWs(binding.action.bytes);
      return false;
    case "decline":
      return false;
    default: {
      // Exhaustiveness: a new action type must be handled here to compile.
      const _unhandled: never = binding.action;
      return true;
    }
  }
}
