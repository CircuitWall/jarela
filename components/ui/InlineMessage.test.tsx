// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { InlineMessage } from "./InlineMessage";

describe("InlineMessage", () => {
  it("announces errors as an alert in the error colour", () => {
    render(<InlineMessage tone="error">Save failed</InlineMessage>);
    const el = screen.getByRole("alert");
    expect(el.textContent).toBe("Save failed");
    expect(el.className).toContain("text-red-700");
  });

  it.each([
    ["muted", "text-fg-muted"],
    ["success", "text-emerald-700"],
    ["warn", "text-amber-700"],
  ] as const)("announces %s messages politely as status", (tone, marker) => {
    render(<InlineMessage tone={tone}>Note</InlineMessage>);
    const el = screen.getByRole("status");
    expect(el.className).toContain(marker);
  });

  it("defaults to the muted tone", () => {
    render(<InlineMessage>Loading…</InlineMessage>);
    expect(screen.getByRole("status").className).toContain("text-fg-muted");
  });

  it("appends caller layout classes and passes other attributes through", () => {
    render(<InlineMessage tone="error" className="mt-2" id="err" data-testid="msg">x</InlineMessage>);
    const el = screen.getByTestId("msg");
    expect(el.className).toContain("mt-2");
    expect(el.id).toBe("err");
  });
});
