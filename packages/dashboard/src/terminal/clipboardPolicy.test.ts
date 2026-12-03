import { describe, expect, it } from "vitest";
import {
  CLIPBOARD_GESTURE_WINDOW_MS,
  clipboardWriteVerdict,
} from "./clipboardPolicy";

/** ADR-166: who may write the operator's clipboard through OSC 52. */
describe("clipboardWriteVerdict", () => {
  const live = { replaying: false, attached: true, msSinceGesture: 300 };

  it("applies a live write from a visible pane the user just pressed in", () => {
    expect(clipboardWriteVerdict(live)).toBe("apply");
    expect(
      clipboardWriteVerdict({
        ...live,
        msSinceGesture: CLIPBOARD_GESTURE_WINDOW_MS,
      }),
    ).toBe("apply");
  });

  it("never applies a REPLAYED write, even with a fresh gesture (a sidebar click is one)", () => {
    expect(clipboardWriteVerdict({ ...live, replaying: true })).toBe("replay");
  });

  it("never applies a write from a pane that isn't on screen", () => {
    expect(clipboardWriteVerdict({ ...live, attached: false })).toBe("hidden");
  });

  it("refuses a visible pane's write with no recent press in it", () => {
    expect(
      clipboardWriteVerdict({
        ...live,
        msSinceGesture: CLIPBOARD_GESTURE_WINDOW_MS + 1,
      }),
    ).toBe("no-gesture");
    expect(
      clipboardWriteVerdict({
        ...live,
        msSinceGesture: Number.POSITIVE_INFINITY,
      }),
    ).toBe("no-gesture");
    // A NaN (clock oddity) must fail closed, not slip through a `>` check.
    expect(clipboardWriteVerdict({ ...live, msSinceGesture: Number.NaN })).toBe(
      "no-gesture",
    );
  });
});
