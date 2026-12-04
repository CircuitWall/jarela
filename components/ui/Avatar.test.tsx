// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { Avatar, AgentAvatar, UserAvatar } from "./Avatar";

describe("Avatar", () => {
  it("renders the image with its alt text when a source is given", () => {
    render(<Avatar src="/a.png" alt="Ada" />);
    const img = screen.getByRole("img", { name: "Ada" }) as HTMLImageElement;
    expect(img.getAttribute("src")).toBe("/a.png");
  });

  it("falls back to the upper-cased first letter on the given colour", () => {
    const { container } = render(<Avatar initial="grace" colorClass="bg-accent" />);
    const el = container.firstElementChild as HTMLElement;
    expect(el.textContent).toBe("G");
    expect(el.className).toContain("bg-accent");
  });

  it("renders the fallback icon when there is no image or initial", () => {
    const { container } = render(<Avatar Fallback={() => <svg data-testid="fallback" />} />);
    expect(container.querySelector("[data-testid=fallback]")).toBeTruthy();
  });

  it("applies the requested size and appends caller layout classes", () => {
    const { container } = render(<Avatar initial="x" size="lg" className="shrink-0" />);
    const cls = (container.firstElementChild as HTMLElement).className;
    expect(cls).toContain("w-9");
    expect(cls).toContain("shrink-0");
  });

  it("leaves sizing to the caller for the fill size", () => {
    const { container } = render(<Avatar initial="x" size="fill" className="absolute inset-0" />);
    const cls = (container.firstElementChild as HTMLElement).className;
    expect(cls).not.toMatch(/\bw-\d/);
    expect(cls).toContain("absolute");
  });
});

describe("AgentAvatar", () => {
  it("uses the agent icon when present", () => {
    render(<AgentAvatar agent={{ id: "a1", name: "Ada", icon: "/ada.png" }} />);
    expect(screen.getByRole("img", { name: "Ada" })).toBeTruthy();
  });

  it("uses a deterministic gradient initial otherwise", () => {
    const { container, rerender } = render(<AgentAvatar agent={{ id: "a1", name: "ada", icon: null }} />);
    const first = (container.firstElementChild as HTMLElement).className;
    expect((container.firstElementChild as HTMLElement).textContent).toBe("A");
    expect(first).toContain("bg-gradient-to-br");
    rerender(<AgentAvatar agent={{ id: "a1", name: "ada", icon: null }} />);
    expect((container.firstElementChild as HTMLElement).className).toBe(first);
  });

  it("shows the bot fallback when there is no agent", () => {
    const { container } = render(<AgentAvatar agent={null} />);
    expect(container.querySelector("svg")).toBeTruthy();
  });

  it("can render decoratively with empty alt text", () => {
    const { container } = render(<AgentAvatar agent={{ id: "a1", name: "Ada", icon: "/ada.png" }} alt="" />);
    expect(container.querySelector("img")?.getAttribute("alt")).toBe("");
  });
});

describe("UserAvatar", () => {
  it("shows the profile initial on the accent colour", () => {
    const { container } = render(<UserAvatar profile={{ name: "sam", icon: null }} />);
    const el = container.firstElementChild as HTMLElement;
    expect(el.textContent).toBe("S");
    expect(el.className).toContain("bg-accent");
  });

  it("uses You as the image alt when the profile has no name", () => {
    render(<UserAvatar profile={{ name: "", icon: "/me.png" }} />);
    expect(screen.getByRole("img", { name: "You" })).toBeTruthy();
  });
});
