// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { createRef } from "react";
import { Checkbox } from "./Checkbox";

describe("Checkbox", () => {
  it("names the checkbox from its label text", () => {
    render(<Checkbox>Enable thing</Checkbox>);
    expect(screen.getByRole("checkbox", { name: "Enable thing" })).toBeTruthy();
  });

  it("reflects the checked prop and reports changes", () => {
    const onChange = vi.fn();
    render(<Checkbox checked={false} onChange={onChange}>Flag</Checkbox>);
    fireEvent.click(screen.getByRole("checkbox", { name: "Flag" }));
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("passes disabled through to the input", () => {
    render(<Checkbox disabled checked={false} onChange={() => {}}>Locked</Checkbox>);
    expect((screen.getByRole("checkbox", { name: "Locked" }) as HTMLInputElement).disabled).toBe(true);
  });

  it("puts caller layout classes on the label and keeps the input styled", () => {
    const { container } = render(<Checkbox className="ml-2">Layout</Checkbox>);
    const label = container.querySelector("label") as HTMLElement;
    expect(label.className).toContain("ml-2");
    expect(label.className).toContain("items-center");
    expect(screen.getByRole("checkbox").className).toContain("accent-accent");
  });

  it("aligns to the first line for multi-line labels when asked", () => {
    const { container } = render(<Checkbox align="start">Long text</Checkbox>);
    expect((container.querySelector("label") as HTMLElement).className).toContain("items-start");
  });

  it("forwards the ref to the input", () => {
    const ref = createRef<HTMLInputElement>();
    render(<Checkbox ref={ref}>Ref</Checkbox>);
    expect(ref.current?.type).toBe("checkbox");
  });
});
