/**
 * Transient pill over the terminal pane reporting what an OSC 52 clipboard
 * write came to (ADR-166): copied, blocked (no recent press in the pane), or
 * failed. A failed copy is a button: the browser refused the write for lack
 * of a recent gesture, and clicking it IS that gesture. Coalescing and
 * auto-dismiss are owned by useTerminal.
 */

/** One toast at a time per pane. `id` is bumped on each show so React
 *  remounts the pill and re-runs the entrance animation. */
export type CopyToastState =
  /** The OSC 52 write reached the clipboard (`chars` in code points). */
  | { id: number; kind: "copied"; chars: number }
  /** The write was refused (no user gesture: Safari, or plain HTTP after the
   *  activation window). The toast is a button: clicking it is the gesture. */
  | { id: number; kind: "failed"; text: string }
  /** A live write was refused by ADR-166's gate: no recent click or key
   *  press in this pane, so it wasn't the user's copy. */
  | { id: number; kind: "blocked" };

const STYLE_ID = "copy-toast-keyframes";
if (typeof document !== "undefined" && !document.getElementById(STYLE_ID)) {
  const el = document.createElement("style");
  el.id = STYLE_ID;
  el.textContent = `
    @keyframes copy-toast-in {
      from { opacity: 0; transform: translateY(4px); }
      to   { opacity: 1; transform: translateY(0); }
    }
  `;
  document.head.appendChild(el);
}

interface CopyToastProps {
  toast: CopyToastState | null;
  /** Click-to-copy for a failed toast. Called synchronously in the click
   *  handler, so the browser counts the click as the copy's gesture. */
  onRetry?: (text: string) => void;
}

const PILL =
  "absolute right-3 bottom-12 z-10 flex items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground shadow-lg";
const ENTER = { animation: "copy-toast-in 140ms ease-out" };
const OK_COLOR = "#73c991";
const WARN_COLOR = "#ea6c73";

export function CopyToast({ toast, onRetry }: CopyToastProps) {
  if (!toast) return null;
  if (toast.kind === "failed") {
    const { text } = toast;
    return (
      // A real button: clicking it is the user gesture the original write
      // lacked. bottom-12 (not bottom-3) stacks above the UsageQueueButton.
      <button
        key={toast.id}
        type="button"
        onClick={() => onRetry?.(text)}
        className={`${PILL} cursor-pointer hover:bg-accent`}
        style={ENTER}
      >
        <span aria-hidden="true" style={{ color: WARN_COLOR }}>
          ⚠
        </span>
        <span>Copy failed · click to copy</span>
      </button>
    );
  }
  const ok = toast.kind === "copied";
  return (
    // <output> carries an implicit role="status" + polite live region, so the
    // notice is announced to screen readers without an explicit role.
    <output
      // key remounts the element each time so the entrance animation replays.
      key={toast.id}
      className={`pointer-events-none ${PILL}`}
      style={ENTER}
    >
      <span aria-hidden="true" style={{ color: ok ? OK_COLOR : WARN_COLOR }}>
        {ok ? "✓" : "⚠"}
      </span>
      <span>
        {toast.kind === "copied"
          ? `Copied ${toast.chars.toLocaleString()} char${toast.chars === 1 ? "" : "s"}`
          : "Clipboard write blocked: select text to copy"}
      </span>
    </output>
  );
}
