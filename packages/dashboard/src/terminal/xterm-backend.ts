import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import { deduplicatedOpen } from "../utils/deduplicatedOpen";
import { hasPrimaryModifier } from "../utils/platform";
import type { TerminalBackend, TerminalOptions } from "./types";

/**
 * Copy text to the system clipboard, with a fallback for insecure contexts.
 *
 * `navigator.clipboard` only exists in a *secure context* — HTTPS, or the
 * `localhost`/`127.0.0.1` exception that browsers grant even over plain HTTP.
 * When autonomOS is served over plain HTTP from a remote host (a LAN IP or a
 * hostname), the page is NOT a secure context and `navigator.clipboard` is
 * `undefined`. The bare property access `navigator.clipboard.writeText` would
 * then throw a `TypeError` synchronously, which is exactly why remote auto-copy
 * silently failed: Claude Code's OSC 52 bytes arrived intact, but the write
 * threw before anything reached the clipboard.
 *
 * We therefore probe for the API and fall back to the legacy
 * `document.execCommand("copy")` path, which is NOT secure-context-gated.
 * Both paths need a recent user gesture. An OSC 52 arrives a network round
 * trip after the drag that caused it, and the browsers' windows differ a lot
 * (measured, ADR-166: WebKit accepted 300ms after a click and refused at 1s;
 * Chromium accepted up to ~5s). If BOTH paths fail, the caller shows a
 * "Copy failed · click to copy" toast whose click is the missing gesture.
 *
 * Returns a promise resolving to whether the copy ultimately succeeded, so
 * callers can surface UI feedback (e.g. a "Copied" toast / "Copy failed").
 * Exported for unit testing the secure/insecure branches in isolation.
 */
export function copyTextToClipboard(text: string): Promise<boolean> {
  const clipboard = navigator.clipboard;
  if (clipboard?.writeText) {
    // Secure context (HTTPS or localhost). If the write is rejected anyway
    // (e.g. transient activation expired), fall back to the legacy path.
    return clipboard.writeText(text).then(
      () => true,
      (err) => {
        const ok = execCommandCopy(text);
        if (!ok) {
          console.warn(
            "OSC 52 copy failed: Clipboard API rejected and execCommand fallback also failed:",
            err,
          );
        }
        return ok;
      },
    );
  }
  // Insecure context (plain HTTP on a remote host): no Clipboard API at all.
  const ok = execCommandCopy(text);
  if (!ok) {
    console.warn(
      "OSC 52 copy failed: insecure context and execCommand fallback returned false",
    );
  }
  return Promise.resolve(ok);
}

/**
 * Legacy clipboard write via a transient off-screen `<textarea>` + the
 * deprecated `document.execCommand("copy")`. Deprecated but still broadly
 * supported, and — unlike the Clipboard API — it works in insecure contexts.
 * Restores the previously focused element so the terminal keeps keyboard focus.
 *
 * Returns whether the copy succeeded so the caller can surface a breadcrumb
 * when both this and the Clipboard API have failed.
 */
function execCommandCopy(text: string): boolean {
  if (typeof document === "undefined") return false;
  const previouslyFocused = document.activeElement as HTMLElement | null;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  // Keep it out of the layout/viewport and non-interactive.
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "0";
  textarea.style.left = "0";
  textarea.style.width = "1px";
  textarea.style.height = "1px";
  textarea.style.padding = "0";
  textarea.style.border = "none";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();
  let copied = false;
  try {
    copied = document.execCommand("copy");
  } catch {
    // execCommand can throw in some browsers; treat as a failed copy.
    copied = false;
  }
  textarea.remove();
  previouslyFocused?.focus?.();
  return copied;
}

let warnedAltInternalsMoved = false;

/** The private xterm.js internals resetInactiveAltBuffer reaches. */
interface XtermAltInternals {
  _core?: { buffers?: { alt?: { clear?: () => void } } };
}

/**
 * Workaround for an xterm.js bug that rotated no_flicker Claude panes
 * ("bottom half on top until a hard refresh", ADR-162).
 *
 * `Buffer.resize()` skips its whole adjustment block for an EMPTY buffer,
 * including the shrink of its line list, but still records the new row count.
 * The inactive alternate buffer is always empty (xterm clears it whenever the
 * normal buffer is active). So shrinking the terminal's rows on the normal
 * buffer leaves the alt buffer's list sized for the OLD row count. When an app
 * then enters the alternate screen, xterm sees a list that isn't full, so
 * every scroll at the bottom row grows it and moves `ybase` down. That's a
 * scroll offset on a buffer that has no scrollback, and it never goes away:
 * writes land `ybase` rows below where the viewport reads, wrapping around
 * the list, so the bottom rows show at the top. Every later repaint goes
 * through the same offset.
 *
 * The dashboard shrinks on the normal buffer on every first show and every
 * reconnect: the pane fits its box, then the replay-begin marker (ADR-135)
 * resizes to the PTY's size before the replay's `?1049h`.
 *
 * Clearing the inactive alt buffer rebuilds its list at the current size.
 * It's exactly what xterm does itself on every exit from the alternate screen,
 * and the inactive alt buffer holds nothing, so nothing is lost. It runs on
 * every resize, whatever the source (fit, replay geometry, anything later).
 * Returns false (and warns once per page) when xterm's internals no longer
 * have this shape, and a test fails on the installed xterm, so an upgrade that
 * moves them is caught in CI and never drops the fix silently at runtime.
 */
export function resetInactiveAltBuffer(terminal: Terminal): boolean {
  if (terminal.buffer.active.type !== "normal") return true;
  const alt = (terminal as unknown as XtermAltInternals)._core?.buffers?.alt;
  if (typeof alt?.clear !== "function") {
    // Once per page: onResize fires on every fit, and the cause doesn't change.
    if (!warnedAltInternalsMoved) {
      warnedAltInternalsMoved = true;
      console.warn(
        "[autonomOS] xterm internals moved: the ADR-162 alternate-buffer workaround is inactive (no_flicker panes may show rows rotated)",
      );
    }
    return false;
  }
  alt.clear();
  return true;
}

export function createXtermBackend(
  options: TerminalOptions,
  onClipboardCopy?: (info: { text: string; ok: boolean }) => void,
  /** Asked at PARSE time for every decoded OSC 52 write: false drops it
   *  unapplied (ADR-166: replay, an off-screen pane, no recent press in the
   *  pane). Gets the text so the owner can tell a re-sync of the copy it
   *  already applied from a new write. Absent: apply. */
  shouldApplyClipboard?: (text: string) => boolean,
): TerminalBackend {
  const terminal = new Terminal({
    ...options,
    macOptionIsMeta: true,
    allowProposedApi: true,
    scrollSensitivity: 3,
    linkHandler: {
      activate(event: MouseEvent, uri: string) {
        if (hasPrimaryModifier(event)) {
          deduplicatedOpen(uri);
        }
      },
    },
  });

  const fitAddon = new FitAddon();
  terminal.loadAddon(fitAddon);

  const unicodeAddon = new Unicode11Addon();
  terminal.loadAddon(unicodeAddon);
  terminal.unicode.activeVersion = "11";

  // xterm.js 6.0.0 has a bug where its built-in DECRQM (mode report) handler
  // throws `ReferenceError: t is not defined` on `CSI $ p` / `CSI ? $ p` —
  // Ink (used by Claude Code) emits `CSI ? 2026 $ p` to probe synchronized-output
  // support, which freezes the terminal mid-write. Shadow both handlers with a
  // safe no-op before the built-in runs.
  terminal.parser.registerCsiHandler(
    { intermediates: "$", final: "p" },
    () => true,
  );
  terminal.parser.registerCsiHandler(
    { prefix: "?", intermediates: "$", final: "p" },
    () => true,
  );

  // xterm.js 6.0.0 (still in 6.1.0-beta) resizes an EMPTY buffer without
  // shrinking its line list (ADR-162). See resetInactiveAltBuffer.
  terminal.onResize(() => resetInactiveAltBuffer(terminal));

  // OSC 52 writes to the system clipboard. Read requests (`?`) are dropped so
  // a remote process can't exfiltrate the user's clipboard. The clipboard write
  // itself is delegated to copyTextToClipboard, which handles insecure contexts
  // (plain HTTP on a remote host) where navigator.clipboard is undefined.
  terminal.parser.registerOscHandler(52, (data) => {
    const semi = data.indexOf(";");
    if (semi === -1) return true;
    const payload = data.slice(semi + 1);
    if (payload === "?") return true;
    let text: string;
    try {
      const bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
      text = new TextDecoder().decode(bytes);
    } catch (err) {
      console.warn("OSC 52 decode failed:", err);
      return true;
    }
    // A REPLAYED copy is history, not a request: re-applying it puts an old
    // selection back on the clipboard over whatever the user copied since
    // (ADR-166). Consumed either way so xterm never acts on it.
    let apply = true;
    try {
      apply = shouldApplyClipboard?.(text) ?? true;
    } catch (err) {
      // Fail closed: a throw escaping this parser callback would wedge
      // xterm's write queue, and a clipboard write we can't vet is dropped.
      console.warn("OSC 52 gate threw; clipboard write dropped:", err);
      apply = false;
    }
    if (!apply) return true;
    // Report the outcome so the UI can confirm the copy (auto-copy-on-select is
    // otherwise invisible). The write may resolve async (Clipboard API path).
    // copyTextToClipboard is designed never to reject; the .catch is a
    // defensive net so a future regression surfaces "Copy failed" rather than
    // an unhandled rejection swallowed inside this OSC parser callback.
    void copyTextToClipboard(text)
      .then((ok) => {
        onClipboardCopy?.({ text, ok });
      })
      .catch(() => {
        onClipboardCopy?.({ text, ok: false });
      });
    return true;
  });

  return {
    terminal: terminal as unknown as TerminalBackend["terminal"],
    fitAddon,
    createWebglAddon: () => new WebglAddon(),
  };
}
