// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { Field } from "./Field";

describe("Field", () => {
  it("labels the wrapped control with the title text", () => {
    render(
      <Field label="Name">
        <input />
      </Field>,
    );
    expect(screen.getByRole("textbox", { name: "Name" })).toBeTruthy();
  });

  it("accepts rich label content", () => {
    render(
      <Field label={<>Label <em>(optional)</em></>}>
        <input />
      </Field>,
    );
    expect(screen.getByRole("textbox", { name: /Label\s+\(optional\)/ })).toBeTruthy();
  });

  it("puts caller layout classes on the label wrapper", () => {
    const { container } = render(
      <Field label="X" className="flex-1">
        <input />
      </Field>,
    );
    const cls = (container.querySelector("label") as HTMLElement).className;
    expect(cls).toContain("flex-1");
    expect(cls).toContain("block");
  });

  it("renders the title above the control", () => {
    const { container } = render(
      <Field label="Title">
        <input />
      </Field>,
    );
    const kids = Array.from((container.querySelector("label") as HTMLElement).children).map((c) => c.tagName);
    expect(kids).toEqual(["SPAN", "INPUT"]);
  });
});
