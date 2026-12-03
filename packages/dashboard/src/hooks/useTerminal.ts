import { useCallback, useEffect, useRef, useState } from "react";
import type { CopyToastState } from "../components/CopyToast";
import { THEMES, useStore } from "../store";
import { PANE_OK, type PaneConnection } from "../terminal/connectionWatch";
import {
  acquireTerminal,
  type ClipboardNotice,
  disposeTerminal,
  focusTerminal,
  getLiveTerminal,
  type LiveTerminal,
} from "../terminal/liveTerminals";
import { copyTextToClipboard } from "../terminal/xterm-backend";
import {
  COPY_TOAST_DISPLAY_MS,
  COPY_TOAST_FAILED_DISPLAY_MS,
  shouldSuppressCopyToast,
} from "../utils/copyToast";

// Re-exports: the focus registry and key policy moved to the keep-alive
// terminal module (ADR: terminal instance keep-alive), but their public import
// site stays here — Sidebar/NotificationPanel/shortcut actions and the
// key-policy tests all import from this hook module.
export { focusTerminal, handleKeyEvent } from "../terminal/liveTerminals";

/**
 * Borrows the KEEP-ALIVE terminal for `sessionId` while mounted.
 *
 * The xterm instance, its scrollback buffer, and its WebSocket live in
 * `terminal/liveTerminals.ts` and SURVIVE unmount — dockview re-creates panels
 * on every agent switch (ADR-047's accepted teardown), and before the cache
 * that meant disposing the terminal + re-streaming the entire scrollback from
 * the server on every switch. This hook only reparents the cached terminal's
 * host element into this mount's container and points the per-mount callbacks
 * (copy toast) at this mount.
 */
export function useTerminal(
  containerRef: React.RefObject<HTMLDivElement | null>,
  sessionId: string,
) {
  // Transient "Copied N chars" confirmation for OSC 52 auto-copy. State drives
  // the CopyToast overlay; refs hold the coalescing/auto-dismiss bookkeeping so
  // the handler stays stable across renders.
  const [copyToast, setCopyToast] = useState<CopyToastState | null>(null);
  // True while the viewport is parked off-bottom (trackpad flick /
  // Shift+PageUp) — drives the "Jump to latest" recovery pill.
  const [followOff, setFollowOff] = useState(false);
  // Pane-level connection chip: "Connection lost · reconnecting…" /
  // "Agent not responding · Ns" / the post-reconnect dropped-keys notice.
  const [connection, setConnection] = useState<PaneConnection>(PANE_OK);
  // The mount's OWN entry — jumpToLatest must not go through the cache: a
  // deferred-ended session (final output on screen, 4010 freed its slot) is
  // uncached but very much clickable, and a cache-miss ?. would render the
  // pill as a silent no-op button exactly there.
  const entryRef = useRef<LiveTerminal | null>(null);
  const copyToastIdRef = useRef(0);
  const copyToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastCopyTextRef = useRef<string | null>(null);
  const lastCopyAtRef = useRef(0);

  const showCopyToast = useCallback((toast: CopyToastState) => {
    setCopyToast(toast);
    if (copyToastTimerRef.current) clearTimeout(copyToastTimerRef.current);
    copyToastTimerRef.current = setTimeout(
      () => setCopyToast(null),
      // A failed copy offers a click-to-copy retry: leave time to click it.
      toast.kind === "failed"
        ? COPY_TOAST_FAILED_DISPLAY_MS
        : COPY_TOAST_DISPLAY_MS,
    );
  }, []);

  const handleClipboardCopy = useCallback(
    (notice: ClipboardNotice) => {
      if (notice.kind === "blocked") {
        copyToastIdRef.current += 1;
        showCopyToast({ id: copyToastIdRef.current, kind: "blocked" });
        return;
      }
      const { text } = notice;
      const ok = notice.kind === "copied";
      const now = Date.now();
      // Coalesce streaming re-syncs of an unchanged selection into one toast.
      if (
        shouldSuppressCopyToast(
          { text: lastCopyTextRef.current, at: lastCopyAtRef.current },
          { text, ok, at: now },
        )
      ) {
        lastCopyAtRef.current = now;
        return;
      }
      lastCopyTextRef.current = text;
      lastCopyAtRef.current = now;
      copyToastIdRef.current += 1;
      showCopyToast(
        ok
          ? {
              id: copyToastIdRef.current,
              kind: "copied",
              chars: [...text].length,
            }
          : { id: copyToastIdRef.current, kind: "failed", text },
      );
    },
    [showCopyToast],
  );

  /** The failed toast's click: a FRESH user gesture, which the OSC 52 write
   *  arriving over the network didn't have (Safari demands one; Chrome on a
   *  plain-HTTP origin needs one for execCommand). Must start the write
   *  synchronously, inside the click's own call stack. */
  const retryCopy = useCallback(
    (text: string) => {
      void copyTextToClipboard(text).then((ok) => {
        copyToastIdRef.current += 1;
        showCopyToast(
          ok
            ? {
                id: copyToastIdRef.current,
                kind: "copied",
                chars: [...text].length,
              }
            : { id: copyToastIdRef.current, kind: "failed", text },
        );
      });
    },
    [showCopyToast],
  );

  // Clear the pending dismiss timer on unmount.
  useEffect(
    () => () => {
      if (copyToastTimerRef.current) clearTimeout(copyToastTimerRef.current);
    },
    [],
  );

  const theme = useStore((s) => s.theme);
  const setStatus = useStore((s) => s.setStatus);

  // Track whether this session is the active one.
  const activePane = useStore((s) => s.activePane);
  const isActive =
    activePane?.type === "session" && activePane.id === sessionId;

  // Bumped when this session's PTY is replaced under a stable id (restart /
  // rename-restart). It's in the attach effect's deps so the pane re-acquires a
  // fresh terminal even when the pane was already focused (switchPane(sameId) is
  // a no-op, so nothing else would remount it). See store.reloadTerminal.
  const reloadNonce = useStore((s) => s.terminalReloadNonce[sessionId] ?? 0);
  // Tracks the nonce this mount last acted on. Initialized to the current value,
  // so it differs ONLY when the nonce is bumped WHILE mounted (restart-while-
  // focused) — never on a fresh mount / switch-back, which must reuse the cached
  // terminal (ADR-072 keep-alive), not dispose it.
  const prevNonceRef = useRef(reloadNonce);

  // Auto-clear unread notifications whenever this session is active and has unreads
  const markRead = useStore((s) => s.markNotificationsRead);
  const unreadCount = useStore((s) => s.notificationCounts[sessionId] ?? 0);
  useEffect(() => {
    if (isActive && unreadCount > 0) {
      markRead(sessionId);
    }
  }, [isActive, unreadCount, sessionId, markRead]);

  // Attach the keep-alive terminal for this session to this mount's container.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    // Race-proof reload: on a nonce bump the PTY under this id was replaced, so
    // force-drop any lingering cached terminal before acquiring — closing the
    // window where the kill's 4010 hasn't uncached the old one yet (it would
    // otherwise be a cache HIT and re-attach the dead terminal). Guarded to fire
    // ONLY on a bump-while-mounted; a fresh mount / switch-back keeps the cache
    // hit so keep-alive still re-streams nothing (ADR-072).
    if (prevNonceRef.current !== reloadNonce) {
      prevNonceRef.current = reloadNonce;
      disposeTerminal(sessionId);
    }

    const entry = acquireTerminal(sessionId);
    if (!entry) {
      const store = useStore.getState();
      if (
        store.activePane?.type === "session" &&
        store.activePane.id === sessionId
      ) {
        setStatus("terminal failed to load");
      }
      container.textContent =
        "Terminal failed to initialize. Reload the dashboard to retry.";
      container.style.cssText =
        "color:#ea6c73;padding:16px;font-size:13px;font-family:monospace";
      return;
    }

    entry.attach(container, handleClipboardCopy);
    entry.bindFollowIndicator(setFollowOff);
    entry.bindConnectionIndicator(setConnection);
    entryRef.current = entry;

    return () => {
      // Pass the container so a stale cleanup (dockview created the new
      // panel's mount before removing ours) can't detach the newer mount.
      // detach() clears the follow sink too, and it is ownership-checked —
      // clearing it here separately would let a stale mount blank the newer
      // mount's pill.
      entry.detach(container);
    };
  }, [sessionId, setStatus, containerRef, handleClipboardCopy, reloadNonce]);

  // Focus the terminal when it becomes the active session — AND after a reload
  // (restart) of the already-active pane. Two things were wrong the first time:
  // (a) `isActive` alone can't detect a restart-while-focused (activePane never
  // changes), so `reloadNonce` is a dep; (b) the raw `terminal.focus()` fired
  // the instant the fresh terminal was acquired, before its xterm textarea was
  // attached + visible, so the focus silently landed on <body> (the #353 lesson:
  // can't focus what isn't focusable yet — this was the real hole Terry hit).
  // `focusTerminal` is the fix for (b): it POLLS via rAF until the textarea is
  // actually visible (`offsetParent !== null`), then focuses. reloadNonce is an
  // intentional re-run TRIGGER, not a value read in the body.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadNonce is an intentional re-run trigger, not read in the body.
  useEffect(() => {
    if (isActive) {
      focusTerminal(sessionId);
    }
  }, [isActive, sessionId, reloadNonce]);

  // Update theme on the live terminal
  useEffect(() => {
    const entry = getLiveTerminal(sessionId);
    if (entry) {
      entry.terminal.options.theme = THEMES[theme].terminal;
    }
  }, [theme, sessionId]);

  const jumpToLatest = useCallback(() => entryRef.current?.jumpToLatest(), []);

  return { copyToast, retryCopy, followOff, jumpToLatest, connection };
}
