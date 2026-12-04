/**
 * Read OSC 9 desktop notifications (`ESC ] 9 ; <text> BEL|ST`) out of a
 * PTY's output stream (ADR-167).
 *
 * Antigravity CLI fires no hook while an approval dialog is open, and its
 * statusline keeps saying `tool_use`. With `notifications: true` it writes
 * `OSC 9;Antigravity CLI needs tool confirmation` instead (measured on agy
 * 1.5.23), which is the only signal that the agent is waiting for a person.
 *
 * Chunk-boundary safe: a PTY read can end in the middle of the sequence, so an
 * unterminated tail is carried into the next chunk (bounded, so a stray
 * `ESC ] 9 ;` with no terminator can't grow the buffer forever).
 */

const OSC9_RE = /\x1b\]9;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const OPEN = "\x1b]9;";
/** The longest unterminated tail kept between chunks. */
const MAX_PENDING = 1024;

/** Returns `feed(chunk)`, which calls `onText` for each complete OSC 9. */
export function createOsc9Scanner(
  onText: (text: string) => void,
): (chunk: string) => void {
  let pending = "";
  return (chunk) => {
    const data = pending + chunk;
    let consumed = 0;
    OSC9_RE.lastIndex = 0;
    for (let m = OSC9_RE.exec(data); m; m = OSC9_RE.exec(data)) {
      onText(m[1]);
      consumed = OSC9_RE.lastIndex;
    }
    // Keep only a possibly-unfinished OSC 9 for the next chunk: an open
    // `ESC ] 9 ;` (bounded), or a tail that may still become one.
    const open = data.lastIndexOf(OPEN);
    if (open >= consumed && data.length - open <= MAX_PENDING) {
      pending = data.slice(open);
    } else {
      const esc = data.lastIndexOf("\x1b");
      const tail = esc >= consumed ? data.slice(esc) : "";
      pending = tail && OPEN.startsWith(tail) ? tail : "";
    }
  };
}
