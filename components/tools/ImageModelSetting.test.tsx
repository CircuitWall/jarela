// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ImageModelSetting } from "./ImageModelSetting";

const catalogs = vi.hoisted(() => ({ imagesModels: vi.fn() }));
vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/client")>();
  return {
    ...actual,
    api: { ...actual.api, images: { models: catalogs.imagesModels } },
  };
});

beforeEach(() => {
  catalogs.imagesModels.mockReset().mockResolvedValue({
    models: [
      { provider: "google", id: "gemini-2.5-flash-image", label: "Gemini 2.5 Flash Image (default)" },
      { provider: "openrouter", id: "openai/gpt-image-1", label: "OpenAI: GPT Image 1" },
    ],
  });
});

function props(overrides: Partial<Parameters<typeof ImageModelSetting>[0]> = {}) {
  return {
    provider: "google",
    model: "",
    save: vi.fn().mockResolvedValue(undefined),
    onStatus: vi.fn(),
    onError: vi.fn(),
    ...overrides,
  };
}

describe("ImageModelSetting", () => {
  it("groups Google and OpenRouter models in one selector", async () => {
    render(<ImageModelSetting {...props()} />);

    expect(await screen.findByRole("option", { name: "gemini-2.5-flash-image — Gemini 2.5 Flash Image (default)" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "openai/gpt-image-1 — OpenAI: GPT Image 1" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "Google backend default" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Google" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "OpenRouter" })).toBeTruthy();
  });

  it("saves provider and model together when a model is picked", async () => {
    const p = props();
    render(<ImageModelSetting {...p} />);

    const select = await screen.findByLabelText("Default image model");
    fireEvent.change(select, { target: { value: "openrouter:openai/gpt-image-1" } });

    await waitFor(() => expect(p.save).toHaveBeenCalledWith([
      { name: "JARELA_IMAGE_PROVIDER", value: "openrouter" },
      { name: "JARELA_IMAGE_MODEL", value: "openai/gpt-image-1" },
    ]));
    expect(p.onStatus).toHaveBeenCalledWith("Saved image default: OpenRouter · openai/gpt-image-1.");
  });

  it("keeps a saved model selectable when discovery fails", async () => {
    catalogs.imagesModels.mockResolvedValue({
      models: [{ provider: "google", id: "gemini-2.5-flash-image", label: "Gemini 2.5 Flash Image (default)" }],
      error: "OpenRouter image catalog 503",
    });
    render(<ImageModelSetting {...props({ provider: "openrouter", model: "custom/image" })} />);

    expect(await screen.findByRole("option", { name: "custom/image — custom/image (saved)" })).toBeTruthy();
    expect(screen.getByText(/Some models could not be discovered: OpenRouter image catalog 503/)).toBeTruthy();
  });

  it("resets both env vars to their defaults", async () => {
    const p = props({ provider: "openrouter", model: "openai/gpt-image-1" });
    render(<ImageModelSetting {...p} />);

    fireEvent.click(screen.getByRole("button", { name: "Reset" }));

    await waitFor(() => expect(p.save).toHaveBeenCalledWith([
      { name: "JARELA_IMAGE_PROVIDER", value: null },
      { name: "JARELA_IMAGE_MODEL", value: null },
    ]));
  });
});
