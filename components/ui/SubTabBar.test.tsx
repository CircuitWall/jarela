// @vitest-environment jsdom
import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { SubTabBar, type SubTabItem } from "./SubTabBar";

const tabs: ReadonlyArray<SubTabItem<"credentials" | "harness">> = [
  { id: "credentials", label: "Credentials" },
  { id: "harness", label: "Harnesses", groupStart: "Advanced" },
];

it("renders a decorative group label without adding a tab or tab stop", () => {
  render(
    <SubTabBar
      ariaLabel="Settings sub-section"
      tabs={tabs}
      active="credentials"
      onChange={vi.fn()}
    />,
  );

  const tablist = screen.getByRole("tablist", { name: "Settings sub-section" });
  expect(within(tablist).getByText("Advanced").getAttribute("aria-hidden")).toBe("true");
  expect(within(tablist).queryByRole("tab", { name: "Advanced" })).toBeNull();
  expect(within(tablist).getAllByRole("tab")).toHaveLength(2);
});

it("keeps keyboard navigation on tabs across a group boundary", () => {
  const onChange = vi.fn();
  render(
    <SubTabBar
      ariaLabel="Settings sub-section"
      tabs={tabs}
      active="credentials"
      onChange={onChange}
    />,
  );

  const tablist = screen.getByRole("tablist", { name: "Settings sub-section" });
  fireEvent.keyDown(tablist, { key: "ArrowRight" });
  expect(onChange).toHaveBeenCalledWith("harness");
});
