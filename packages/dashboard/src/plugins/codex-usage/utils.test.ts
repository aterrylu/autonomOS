import { describe, expect, it } from "vitest";
import { formatPlan, windowLabel, windowTitle } from "./utils";

describe("codex-usage windowLabel (dynamic, plan-agnostic)", () => {
  it("labels day-multiples as days", () => {
    expect(windowLabel(43_200)).toBe("30d"); // free-plan primary
    expect(windowLabel(10_080)).toBe("7d"); // weekly
    expect(windowLabel(1_440)).toBe("1d");
  });

  it("labels hour-multiples as hours", () => {
    expect(windowLabel(300)).toBe("5h"); // 5-hour session window
    expect(windowLabel(60)).toBe("1h");
  });

  it("falls back to minutes for odd spans, and empty for none", () => {
    expect(windowLabel(90)).toBe("90m");
    expect(windowLabel(0)).toBe("");
    expect(windowLabel(-5)).toBe("");
  });
});

describe("codex-usage windowTitle (derived from length, not field name)", () => {
  it("names windows by their own duration so labels can't contradict the span", () => {
    expect(windowTitle(300)).toBe("Session"); // 5h
    expect(windowTitle(10_080)).toBe("Weekly"); // 7d
    expect(windowTitle(43_200)).toBe("Monthly"); // 30d — Terry's free plan
    expect(windowTitle(1_440)).toBe("Daily");
    expect(windowTitle(0)).toBe("Usage");
  });
});

describe("codex-usage formatPlan (known marketing names, unknown ids never hidden)", () => {
  it("shows bare Pro ids without an inferred quota multiplier, as codexbar does (#5206)", () => {
    // OpenAI's Pro tiers are Pro 100 / 200 / 500 now; the endpoint still says
    // only `prolite` / `pro`, so "Pro 5x" / "Pro 20x" would be a stale guess.
    expect(formatPlan("prolite")).toBe("Pro Lite");
    expect(formatPlan("pro_lite")).toBe("Pro Lite");
    expect(formatPlan("pro-lite")).toBe("Pro Lite");
    expect(formatPlan("PRO")).toBe("Pro");
    for (const id of ["prolite", "pro", "pro_lite"]) {
      expect(formatPlan(id)).not.toMatch(/\d+x\b/);
    }
  });

  it("passes an already-readable tier label through with its spaces", () => {
    expect(formatPlan("Pro 100")).toBe("Pro 100");
    expect(formatPlan("Pro 500")).toBe("Pro 500");
    expect(formatPlan("pro 10x")).toBe("Pro 10x");
    expect(formatPlan("Pro 20x")).toBe("Pro 20x"); // reported, not inferred
  });

  it("FUTURE-SAFETY: renders an unknown plan id word-split and capitalized", () => {
    expect(formatPlan("free_workspace")).toBe("Free Workspace");
    expect(formatPlan("k12")).toBe("K12");
    expect(formatPlan("ultra-max_2027")).toBe("Ultra Max-2027");
    expect(formatPlan("gpt-5")).toBe("GPT-5"); // agrees with the lane prettifier
    expect(formatPlan("free")).toBe("Free");
  });

  it("never returns a prototype member for an adversarial plan id", () => {
    expect(formatPlan("constructor")).toBe("Constructor");
    expect(formatPlan("__proto__")).toBe("Proto"); // word-split, not the prototype
    expect(typeof formatPlan("toString")).toBe("string");
  });

  it("never hides a separator-only plan id (shown raw, not null)", () => {
    expect(formatPlan("__")).toBe("__");
    expect(formatPlan("-")).toBe("-");
  });

  it("returns null when there is no plan", () => {
    expect(formatPlan(null)).toBeNull();
    expect(formatPlan("  ")).toBeNull();
    expect(formatPlan(undefined)).toBeNull();
  });
});
