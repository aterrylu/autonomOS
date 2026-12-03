// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import "../test/setup-dom";
import { CopyToast } from "./CopyToast";

describe("CopyToast", () => {
  it("renders nothing when there is no toast", () => {
    const { container } = render(<CopyToast toast={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the copied character count on success", () => {
    render(<CopyToast toast={{ id: 1, kind: "copied", chars: 218 }} />);
    expect(screen.getByRole("status")).toHaveTextContent("Copied 218 chars");
  });

  it("uses the singular 'char' for a single character", () => {
    render(<CopyToast toast={{ id: 2, kind: "copied", chars: 1 }} />);
    expect(screen.getByRole("status")).toHaveTextContent("Copied 1 char");
  });

  it("a failed copy is a button whose click retries with the ORIGINAL text (ADR-166)", () => {
    const onRetry = vi.fn();
    render(
      <CopyToast
        toast={{ id: 3, kind: "failed", text: "the selection" }}
        onRetry={onRetry}
      />,
    );
    const button = screen.getByRole("button", { name: /copy failed/i });
    expect(button).toHaveTextContent("Copy failed · click to copy");
    expect(button).not.toHaveTextContent("the selection");
    fireEvent.click(button);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry).toHaveBeenCalledWith("the selection");
  });

  it("a blocked write says why and is not clickable", () => {
    render(<CopyToast toast={{ id: 4, kind: "blocked" }} />);
    expect(screen.getByRole("status")).toHaveTextContent(
      "Clipboard write blocked: select text to copy",
    );
    expect(screen.queryByRole("button")).toBeNull();
  });
});
