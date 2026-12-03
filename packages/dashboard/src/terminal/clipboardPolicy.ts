/**
 * Who may write the operator's clipboard through OSC 52 (ADR-166).
 *
 * Any program running in an agent's terminal can emit OSC 52, so a clipboard
 * write is a capability, not just output. It is applied only when it plainly
 * answers something the user just did in THAT pane: Claude Code's
 * copy-on-select follows a drag, its /copy picker follows keys. Everything
 * else is dropped:
 *   - replay:     the server's scrollback replay (first show, page load, every
 *                 reconnect) re-parses OLD copies; re-applying them put a stale
 *                 selection over whatever the user had copied since.
 *   - hidden:     an off-screen pane (keep-alive cache) still parses live
 *                 output; its agent must not change the clipboard unseen.
 *   - no-gesture: a visible pane, but no pointer or key press in it recently.
 */

/** How long after a pointer/key press in a pane its OSC 52 is still the
 *  answer to it. Claude Code replies after the drag ends plus a network round
 *  trip; on a tmux host it may first wait on `tmux load-buffer` (2s timeout,
 *  retried once). 10s covers that with room to spare. */
export const CLIPBOARD_GESTURE_WINDOW_MS = 10_000;

export type ClipboardVerdict = "apply" | "replay" | "hidden" | "no-gesture";

export function clipboardWriteVerdict(state: {
  /** The bytes being parsed are the server's scrollback replay. */
  replaying: boolean;
  /** The pane is mounted on screen (not parked in the keep-alive cache). */
  attached: boolean;
  /** ms since the last pointer/key press inside this pane (Infinity: never). */
  msSinceGesture: number;
}): ClipboardVerdict {
  if (state.replaying) return "replay";
  if (!state.attached) return "hidden";
  if (!(state.msSinceGesture <= CLIPBOARD_GESTURE_WINDOW_MS)) {
    return "no-gesture";
  }
  return "apply";
}
