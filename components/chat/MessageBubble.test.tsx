// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AppProvider } from "@/contexts/AppContext";
import { MessageBubble } from "./MessageBubble";
import type { AgentConfig, Message } from "@/api/types";

const mermaidRenderer = vi.hoisted(() => ({ initialize: vi.fn(), render: vi.fn() }));
vi.mock("mermaid", () => ({ default: mermaidRenderer }));

const errorReports = vi.hoisted(() => ({ pushErrorToast: vi.fn() }));
vi.mock("@/lib/ui/error-report", () => ({ pushErrorToast: errorReports.pushErrorToast }));

beforeEach(() => {
  errorReports.pushErrorToast.mockClear();
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    disconnect() {}
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("MessageBubble image attachments", () => {
  it("keeps a steering message visible when delivery is uncertain", () => {
    const message: Message = {
      id: "uncertain-steer",
      role: "user",
      content: "Focus on the API.",
      created_at: "2026-11-05T00:00:00.000Z",
      status: "steering_uncertain",
    };

    render(<AppProvider><MessageBubble message={message} showAvatar={false} /></AppProvider>);

    expect(screen.getByText("Focus on the API.")).toBeTruthy();
    expect(screen.getByText("Delivery uncertain")).toBeTruthy();
  });

  it("hides technical metadata but not failed responses, and reveals diagnostics on request", () => {
    const message: Message = {
      id: "profile-diagnostics",
      role: "assistant",
      content: "Here is the useful summary.",
      created_at: "2026-10-23T12:00:00.000Z",
      transcript_status: "failed",
      status_reason: "Provider disconnected",
      metadata: { memory_recall: { memory_hits: 2, message_hits: 1 } },
      tool_events: [
        { id: "ok", phase: "result", name: "successful_tool", payload: { ok: true } },
        { id: "bad", phase: "result", name: "failed_tool", payload: { error: "Permission denied" } },
      ],
    };
    const { rerender } = render(
      <AppProvider><MessageBubble message={message} showDiagnostics={false} /></AppProvider>,
    );
    expect(screen.getByText("Here is the useful summary.")).toBeTruthy();
    expect(screen.getByText("Response failed")).toBeTruthy();
    expect(screen.getByText(/Provider disconnected/)).toBeTruthy();
    expect(screen.getByText("failed_tool")).toBeTruthy();
    expect(screen.queryByText("successful_tool")).toBeNull();
    expect(screen.queryByText(/Recalled/)).toBeNull();
    rerender(<AppProvider><MessageBubble message={message} showDiagnostics /></AppProvider>);
    expect(screen.getByText("successful_tool")).toBeTruthy();
    expect(screen.getByText(/Recalled/)).toBeTruthy();
  });
  it("renders sent images at viewport-sized bubble width while preserving original pixel bounds", () => {
    const content = JSON.stringify([
      { type: "image", media_type: "image/png", data: "iVBORw0KGgo=" },
    ]);
    const message: Message = {
      id: "img-1",
      role: "user",
      content,
      created_at: "2026-08-15T12:00:00.000Z",
      status: "confirmed",
    };

    render(
      <AppProvider>
        <MessageBubble message={message} showAvatar={false} />
      </AppProvider>,
    );

    const img = screen.getByAltText("attached image");
    expect(img.className).toContain("w-full");
    expect(img.getAttribute("style")).toContain("object-fit: contain");
    let node: HTMLElement | null = img;
    while (node && !String(node.className).includes("max-w-[calc(100%-2.25rem)]")) {
      node = node.parentElement;
    }
    expect(node).toBeTruthy();
  });

  it("opens image preview in an in-app dialog with a close control", () => {
    const content = JSON.stringify([
      { type: "image", media_type: "image/png", data: "iVBORw0KGgo=" },
    ]);
    const message: Message = {
      id: "img-2",
      role: "user",
      content,
      created_at: "2026-08-15T12:00:00.000Z",
      status: "confirmed",
    };

    render(
      <AppProvider>
        <MessageBubble message={message} showAvatar={false} />
      </AppProvider>,
    );

    fireEvent.click(screen.getByAltText("attached image"));

    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Close" })[0]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens markdown images in the same viewport-sized preview dialog", () => {
    const message: Message = {
      id: "img-md-1",
      role: "assistant",
      content: "Here is one: ![diagram](/api/v1/files/diagram.png)",
      created_at: "2026-08-15T12:00:00.000Z",
      status: "confirmed",
    };

    render(
      <AppProvider>
        <MessageBubble message={message} showAvatar={false} />
      </AppProvider>,
    );

    fireEvent.click(screen.getByAltText("diagram"));

    const dialog = screen.getByRole("dialog");
    expect(dialog).toBeTruthy();
    const preview = screen.getAllByAltText("diagram").at(-1)!;
    expect(preview.className).toContain("max-h-full");
    expect(preview.className).toContain("max-w-full");
    expect(preview.className).toContain("object-contain");
  });
});

describe("MessageBubble Mermaid diagrams", () => {
  beforeEach(() => {
    mermaidRenderer.initialize.mockReset();
    mermaidRenderer.render.mockReset();
    mermaidRenderer.render.mockResolvedValue({
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 20"><text>Diagram</text></svg>',
    });
  });

  it.each([
    "flowchart TD\n  A[Start] --> B[Finish]",
    "usecase-beta\n  actor User\n  Login(Sign in)\n  User --> Login",
  ])("renders Mermaid code blocks as sanitized diagram previews: %s", async (source) => {
    const message: Message = {
      id: "mermaid-preview",
      role: "assistant",
      content: `\`\`\`mermaid\n${source}\n\`\`\``,
      created_at: "2026-08-15T12:00:00.000Z",
      status: "confirmed",
    };

    render(
      <AppProvider>
        <MessageBubble message={message} showAvatar={false} />
      </AppProvider>,
    );

    expect(await screen.findByRole("img", { name: "Mermaid diagram" })).toBeTruthy();
  });
});

describe("MessageBubble transcript status", () => {
  it("shows the persisted interruption reason below the partial reply", () => {
    render(
      <AppProvider>
        <MessageBubble
          message={{
            id: "assistant-interrupted",
            role: "assistant",
            content: "The partial response",
            created_at: "2026-08-15T12:00:00.000Z",
            transcript_status: "interrupted",
            status_reason: "Stopped by user.",
          }}
          showAvatar={false}
        />
      </AppProvider>,
    );

    expect(screen.getByRole("status").textContent).toContain("Response interrupted");
    expect(screen.getByRole("status").textContent).toContain("Stopped by user.");
  });

  it("shows a safe status reason for a failed run with no response text", () => {
    render(
      <AppProvider>
        <MessageBubble
          message={{
            id: "assistant-failed",
            role: "assistant",
            content: "",
            created_at: "2026-08-15T12:00:00.000Z",
            category: "run_error",
            transcript_status: "failed",
            status_reason: "The response could not be prepared.",
          }}
          showAvatar={false}
        />
      </AppProvider>,
    );

    expect(screen.getByRole("status").textContent).toContain("Run failed");
    expect(screen.getByRole("status").textContent).toContain("The response could not be prepared.");
  });
});

describe("MessageBubble local file links", () => {  it("renders a local markdown link as an inline snippet instead of a localhost anchor", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({
        path: "C:\\repo\\README.md",
        name: "README.md",
        size: 12,
        renderable: true,
        snippet: "# Jarela",
        truncated: false,
      }),
    } as Response);
    const message: Message = {
      id: "local-link-1",
      role: "assistant",
      content: "Open [README](README.md)",
      created_at: "2026-08-16T12:00:00.000Z",
      status: "confirmed",
    };

    render(
      <AppProvider>
        <MessageBubble message={message} showAvatar={false} threadId="thread-1" />
      </AppProvider>,
    );

    const linkButton = screen.getByRole("button", { name: /README/i });
    expect(screen.queryByRole("link", { name: /README/i })).toBeNull();

    fireEvent.click(linkButton);

    expect(fetchMock).toHaveBeenCalledWith("/api/v1/local-file?href=README.md&thread_id=thread-1");
    expect(await screen.findByText("# Jarela")).toBeTruthy();
  });
});

describe("MessageBubble automation activity", () => {
  it("shows bridge listener outcome on the original inbound message card", () => {
    const message: Message = {
      id: "bridge-message-1",
      role: "user",
      category: "bridge",
      content: "[bridge:b1]\n[chat_id:chat-1]\n[chat_name:Family]\n[chat_type:group]\n[message_role:counterpart]\n[sender_id:diana]\n[sender_name:Diana]\n\nCompetition invitation",
      created_at: "2026-08-16T12:34:00.000Z",
      status: "confirmed",
      metadata: { bridge_conversation: { key: "b1:chat-1", bridge_id: "b1", chat_id: "chat-1" } },
    };

    render(
      <AppProvider>
        <MessageBubble
          message={message}
          attachedActivity={{
            version: 1,
            source_kind: "bridge",
            source_id: "b1:chat-1",
            label: "Message from Diana",
            state: "complete",
            disposition: "no_action",
            occurrence_count: 2,
            first_at: "2026-08-16T12:00:00.000Z",
            last_at: "2026-08-16T12:34:00.000Z",
          }}
          showAvatar={false}
        />
      </AppProvider>,
    );

    expect(screen.getByText("No action needed · 2 checks")).toBeTruthy();
    expect(screen.getByText("Competition invitation")).toBeTruthy();
  });

  it("shows scheduled-task and watcher context inside the related assistant response", () => {
    const message: Message = {
      id: "watcher-response-1",
      role: "assistant",
      category: "watcher",
      content: "The watched value changed.",
      created_at: "2026-08-16T12:34:00.000Z",
      status: "confirmed",
    };

    render(
      <AppProvider>
        <MessageBubble
          message={message}
          attachedActivity={{
            version: 1,
            source_kind: "watcher",
            source_id: "watcher-1",
            label: "Temperature watcher",
            state: "complete",
            disposition: "action",
            occurrence_count: 1,
            first_at: "2026-08-16T12:00:00.000Z",
            last_at: "2026-08-16T12:34:00.000Z",
            detail: "The temperature changed from 18 to 22.",
          }}
          showAvatar={false}
        />
      </AppProvider>,
    );

    expect(screen.getByRole("status").textContent).toContain("Action taken");
    expect(screen.getByText("The watched value changed.")).toBeTruthy();
    fireEvent.click(screen.getByText("Trigger"));
    expect(screen.getByText("The temperature changed from 18 to 22.")).toBeTruthy();
  });

  it("distinguishes a system cancellation from a user stop", () => {
    const message: Message = {
      id: "activity-system-cancel",
      role: "assistant",
      content: "Inbox watcher: cancelled by the system",
      created_at: "2026-08-16T12:34:00.000Z",
      status: "confirmed",
      metadata: {
        automation_activity: {
          version: 1,
          source_kind: "watcher",
          source_id: "watcher-2",
          label: "Inbox watcher",
          state: "complete",
          disposition: "cancelled",
          cancel_actor: "system",
          cancel_reason: "the app shut down or restarted while the run was in flight",
          occurrence_count: 1,
          first_at: "2026-08-16T12:00:00.000Z",
          last_at: "2026-08-16T12:34:00.000Z",
        },
      },
    };

    render(
      <AppProvider>
        <MessageBubble message={message} />
      </AppProvider>,
    );

    const row = screen.getByRole("status");
    expect(row.textContent).toContain("Cancelled by system");
    expect(row.textContent).not.toContain("Stopped by user");
    fireEvent.click(screen.getByLabelText("Show automation activity details"));
    expect(screen.getByText("the app shut down or restarted while the run was in flight")).toBeTruthy();
  });

  it("renders a centered activity row and expands available details", () => {
    const lastAt = "2026-08-16T12:34:00.000Z";
    const message: Message = {
      id: "activity-1",
      role: "assistant",
      content: "Inbox watcher: no action needed",
      created_at: lastAt,
      status: "confirmed",
      metadata: {
        automation_activity: {
          version: 1,
          source_kind: "watcher",
          source_id: "watcher-1",
          label: "Inbox watcher",
          state: "complete",
          disposition: "no_action",
          occurrence_count: 3,
          first_at: "2026-08-16T12:00:00.000Z",
          last_at: lastAt,
          detail: "Checked for new messages.",
          preview: "No matching messages.",
          error: "One mailbox was unavailable.",
        },
      },
    };

    render(
      <AppProvider>
        <MessageBubble message={message} />
      </AppProvider>,
    );

    const row = screen.getByRole("status");
    expect(row.textContent).toContain("Watcher");
    expect(row.textContent).toContain("Inbox watcher");
    expect(row.textContent).toContain("No action needed");
    expect(row.textContent).toContain("3 checks");
    expect(row.textContent).toContain(
      new Date(lastAt).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }),
    );
    expect(screen.queryByText("Checked for new messages.")).toBeNull();
    expect(screen.queryByLabelText("Copy message text")).toBeNull();

    const disclosure = screen.getByRole("button", { name: "Show automation activity details" });
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(disclosure);
    expect(screen.getByText("Checked for new messages.")).toBeTruthy();
    expect(screen.getByText("No matching messages.")).toBeTruthy();
    expect(screen.getByText("One mailbox was unavailable.")).toBeTruthy();
    expect(disclosure.getAttribute("aria-expanded")).toBe("true");
  });
});

describe("MessageBubble bridge device role", () => {
  it("renders a device chip for a paired user speaking through their own device", () => {
    const message: Message = {
      id: "bridge-device-1",
      role: "user",
      category: "bridge",
      content: "[bridge:b1]\n[chat_id:device-chat]\n[chat_name:Companion]\n[chat_type:dm]\n[message_role:device]\n[sender_id:user-1]\n[sender_name:Paired User]\n\nAre you there?",
      created_at: "2026-08-16T12:34:00.000Z",
      status: "confirmed",
    };

    render(
      <AppProvider>
        <MessageBubble message={message} showAvatar={false} />
      </AppProvider>,
    );

    expect(screen.getByText("device")).toBeTruthy();
    expect(screen.queryByText("dm")).toBeNull();
    expect(screen.getByText("Paired User")).toBeTruthy();
    expect(screen.getByText("Are you there?")).toBeTruthy();
  });
});

describe("MessageBubble references", () => {
  it("opens web references in a new window and keeps in-app references in place", () => {
    const message: Message = {
      id: "references-1",
      role: "assistant",
      content: "Answer with references.",
      created_at: "2026-08-16T12:00:00.000Z",
      status: "confirmed",
      metadata: {
        citations: {
          sources: [
            { n: 1, label: "Web source", href: "https://example.com/page" },
            { n: 2, label: "Capabilities", href: "/?tab=tools" },
            { n: 3, label: "notes.md", href: "notes/plan.md" },
          ],
        },
      },
    };

    render(
      <AppProvider>
        <MessageBubble message={message} showAvatar={false} threadId="thread-1" />
      </AppProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /3 references/ }));

    const web = screen.getByRole("link", { name: "Web source" });
    expect(web.getAttribute("target")).toBe("_blank");
    expect(web.getAttribute("rel")).toBe("noopener noreferrer");

    const inApp = screen.getByRole("link", { name: "Capabilities" });
    expect(inApp.getAttribute("target")).toBeNull();
  });

  it("opens a local file reference with the OS default app", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ok: true }),
    } as Response);
    const message: Message = {
      id: "references-2",
      role: "assistant",
      content: "Answer with a file reference.",
      created_at: "2026-08-16T12:00:00.000Z",
      status: "confirmed",
      metadata: {
        citations: { sources: [{ n: 1, label: "notes.md", href: "notes/plan.md" }] },
      },
    };

    render(
      <AppProvider>
        <MessageBubble message={message} showAvatar={false} threadId="thread-1" />
      </AppProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /1 reference/ }));
    fireEvent.click(screen.getByRole("button", { name: /notes\.md/ }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/v1/local-file", expect.objectContaining({ method: "POST" })));
    expect(JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body))).toEqual({
      href: "notes/plan.md",
      thread_id: "thread-1",
    });
  });
});

describe("MessageBubble voice errors", () => {
  it("surfaces a server TTS failure in a visible error toast", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/v1/voice/tts")) {
        return new Response(JSON.stringify({ error: "OpenRouter TTS 402: Insufficient credits." }), {
          status: 502,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ version: "test" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const agent = {
      id: "agent-1",
      name: "Voice",
      voice_enabled: true,
      voice_stt_engine: "openrouter",
      voice_tts_engine: "openrouter",
      voice_openrouter_stt_model: "openai/whisper-1",
      voice_openrouter_tts_model: "google/gemini-2.5-flash-tts",
      voice_openrouter_voice: "Kore",
      voice_tts_format: "mp3",
      voice_browser_voice: "",
    } as unknown as AgentConfig;
    const message: Message = {
      id: "voice-error",
      role: "assistant",
      content: "Hello there.",
      created_at: "2026-12-05T00:00:00.000Z",
    };

    render(
      <AppProvider>
        <MessageBubble message={message} agentConfig={agent} showAvatar={false} />
      </AppProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Play voice" }));

    await waitFor(() => expect(errorReports.pushErrorToast).toHaveBeenCalled());
    expect(errorReports.pushErrorToast).toHaveBeenCalledWith(expect.objectContaining({
      title: "Could not play the reply aloud",
      summary: "OpenRouter TTS 402: Insufficient credits.",
    }));
    expect(fetchMock).toHaveBeenCalled();
  });
});
