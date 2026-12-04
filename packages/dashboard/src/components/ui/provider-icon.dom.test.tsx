// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import "../../test/setup-dom";
import { act } from "@testing-library/react";
import { useStore } from "../../store";
import { treeLineGuidesPropsEqual } from "../Sidebar";
import type { AgentStatus } from "./agent-status-icon";
import { ProviderAgentIcon, ProviderIcon } from "./provider-icon";

/**
 * provider-icon — the "Provider + status" agent icon. The provider's official
 * mark is the main glyph; status rides in a corner badge. These assert the
 * user-visible behavior (which provider mark, which status badge) via stable
 * aria-labels rather than SVG path internals.
 */
describe("ProviderIcon", () => {
  const cases: Array<[string | undefined, string]> = [
    ["claude-code", "Claude"],
    ["codex", "Codex"],
    ["gemini-cli", "Gemini"],
    ["antigravity", "Antigravity"],
    ["something-else", "Agent"], // unknown → neutral fallback glyph
    [undefined, "Agent"],
  ];

  for (const [provider, ariaLabel] of cases) {
    it(`renders the "${ariaLabel}" mark for provider="${provider}"`, () => {
      const { container } = render(<ProviderIcon provider={provider} />);
      expect(
        container.querySelector(
          `svg[aria-label="${ariaLabel}"], img[alt="${ariaLabel}"]`,
        ),
      ).not.toBeNull();
    });
  }
});

describe("ProviderAgentIcon", () => {
  // The provider mark and the status corner badge both render, each with its
  // own aria-label. Status collapses into the same categories as AgentStatusIcon.
  const statusCases: Array<[AgentStatus, string]> = [
    ["idle", "Idle"],
    ["working", "Working"],
    ["needs_input", "Needs input"],
    ["stopped", "Stopped"],
    ["unknown", "Unknown"],
  ];

  for (const [status, badgeLabel] of statusCases) {
    it(`shows the provider mark + "${badgeLabel}" badge for status="${status}"`, () => {
      const { container } = render(
        <ProviderAgentIcon provider="codex" status={status} />,
      );
      expect(container.querySelector('svg[aria-label="Codex"]')).not.toBeNull();
      expect(
        container.querySelector(`svg[aria-label="${badgeLabel}"]`),
      ).not.toBeNull();
    });
  }

  it("honors the size prop on the wrapper", () => {
    const { container } = render(
      <ProviderAgentIcon provider="claude-code" status="idle" size={22} />,
    );
    const wrapper = container.firstElementChild as HTMLElement;
    expect(wrapper).toHaveStyle({ width: "22px", height: "22px" });
  });
});

/**
 * Render fan-out guards. These assert that the two EXPORTED icons are
 * React.memo-wrapped (structurally) and that TreeLineGuides' comparator
 * compares by value. They do not prove renders are skipped: that is measured
 * by the browser render probe (185 → ~46 renders per status frame). The
 * unexported StatusCorner / MonochromeMark wrappers are covered only by it.
 */
describe("render fan-out: memoized leaf visuals", () => {
  it("the provider/status icons are React.memo components", () => {
    const memo = Symbol.for("react.memo");
    for (const c of [ProviderAgentIcon, ProviderIcon]) {
      expect((c as unknown as { $$typeof: symbol }).$$typeof).toBe(memo);
    }
  });

  it("treeLineGuidesPropsEqual compares ancestorIsLast BY VALUE (it's rebuilt every render)", () => {
    const base = {
      depth: 2,
      isLastChild: false,
      ancestorIsLast: [false, true],
      lineColor: "#333",
    };
    expect(
      treeLineGuidesPropsEqual(base, {
        ...base,
        ancestorIsLast: [false, true],
      }),
    ).toBe(true);
    expect(
      treeLineGuidesPropsEqual(base, { ...base, ancestorIsLast: [true, true] }),
    ).toBe(false);
    expect(
      treeLineGuidesPropsEqual(base, { ...base, ancestorIsLast: [false] }),
    ).toBe(false);
    expect(treeLineGuidesPropsEqual(base, { ...base, depth: 3 })).toBe(false);
    expect(treeLineGuidesPropsEqual(base, { ...base, isLastChild: true })).toBe(
      false,
    );
    expect(treeLineGuidesPropsEqual(base, { ...base, lineColor: "#444" })).toBe(
      false,
    );
  });
});

describe("provider marks render unaltered, the same on every theme", () => {
  // Codex is the cloud mark (#242, restored), ALWAYS white #f0f6fc on every
  // theme (Terry's pick: no tile, nothing theme-dependent), never the theme's
  // text gray and never dimmed. Claude keeps its brand clay.
  const mark = (provider: string, label: string) => {
    const { container, unmount } = render(<ProviderIcon provider={provider} />);
    const svg = container.querySelector(
      `svg[aria-label="${label}"]`,
    ) as SVGElement;
    const seen = {
      color: svg.style.color,
      d: svg.querySelector("path")?.getAttribute("d") ?? "",
      style: svg.getAttribute("style") ?? "",
    };
    unmount();
    return seen;
  };
  it("Antigravity is OUR neutral glyph: it takes the theme's text color, so it differs by theme (ADR-168)", () => {
    const colors = (["daylight", "midnight"] as const).map((theme) => {
      act(() => useStore.setState({ theme }));
      return mark("antigravity", "Antigravity").color;
    });
    expect(colors[0]).not.toBe("");
    expect(colors[0]).not.toBe(colors[1]);
  });
  for (const theme of ["daylight", "midnight", "void"] as const) {
    it(`${theme}: the Codex cloud is the same white, undimmed; Claude is its brand clay`, () => {
      act(() => useStore.setState({ theme }));
      const c = mark("codex", "Codex");
      expect(c.color).toBe("rgb(240, 246, 252)");
      expect(c.style).not.toMatch(/opacity|filter/);
      expect(mark("claude-code", "Claude").color).toBe("rgb(217, 119, 87)");
    });
  }

  it("the Codex path is the cloud mark, byte-identical to @lobehub/icons-static-svg `codex` (NOTICE)", () => {
    const { d } = mark("codex", "Codex");
    expect(createHash("sha256").update(d).digest("hex")).toBe(
      "667c7f51889219b60d4b67260502b52583a29c188bde0c38fe5ac0123ce30f76",
    );
  });
});
