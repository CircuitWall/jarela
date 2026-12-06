// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useChatSubmitHandlers } from "./useChatSubmitHandlers";
import type { ChatQueueApi } from "./useChatQueue";
import type { AgentConfig, ContentPart, ModelConfig, PendingAction } from "@/api/types";

const action: PendingAction = {
  id: "proposal-example", agent_id: "agent-example", kind: "ask_choice",
  payload: {}, reason: null, status: "approved", result: { selected_values: ["brief"] },
  created_at: "2026-10-29T18:00:00Z", decided_at: "2026-10-29T18:01:00Z",
};
const hiddenOptions = { messageMetadata: { hidden_from_chat: true } };

function setup(
  ready: boolean,
  attachments: ContentPart[] = [{ type: "text", text: "Unrelated composer attachment" }],
  agentConfig: AgentConfig | null = null,
  models: ModelConfig[] = [],
) {
  const queue: ChatQueueApi = {
    queue: [], queueRef: { current: [] }, drainQueueRef: { current: vi.fn() },
    isReady: () => ready, enqueue: vi.fn(), prepend: vi.fn(), removeQueued: vi.fn(), retry: vi.fn(),
  };
  const params: Parameters<typeof useChatSubmitHandlers>[0] = {
    agentId: action.agent_id, queue, attachments,
    setAttachments: vi.fn(), launchRun: vi.fn().mockResolvedValue(undefined),
    steerRun: vi.fn(), stopStreaming: vi.fn(), streaming: !ready,
    onCompact: vi.fn(), pendingAutoSpeakRef: { current: false }, agentConfig, models,
  };
  const hook = renderHook(() => useChatSubmitHandlers(params));
  return { ...hook, params, queue };
}

describe("chat steering", () => {
  it("does not queue or abort when the active run accepts a steer", async () => {
    const { result, params, queue } = setup(false, []);
    vi.mocked(params.steerRun).mockResolvedValue(true);

    await act(() => result.current.handleSubmit("Focus on the API."));

    expect(params.steerRun).toHaveBeenCalledWith("Focus on the API.");
    expect(queue.prepend).not.toHaveBeenCalled();
    expect(params.stopStreaming).not.toHaveBeenCalled();
  });

  it("falls back to queue-and-stop only when there is no active run to steer", async () => {
    const { result, params, queue } = setup(false, []);
    vi.mocked(params.steerRun).mockResolvedValue(false);

    await act(() => result.current.handleSubmit("Focus on the API."));

    expect(queue.prepend).toHaveBeenCalledWith("Focus on the API.", []);
    expect(params.stopStreaming).toHaveBeenCalledOnce();
  });
});

describe("media preflight", () => {
  it("keeps attachments and does not launch when the explicit model cannot read the image", async () => {
    const image = { type: "image" as const, media_type: "image/png", data: "abcd" };
    const model = {
      name: "text-only",
      provider: "deepseek",
      model_id: "deepseek-v4-pro",
      media: {
        image: { native: false, maxEdgePx: 2048, maxVisualTokens: 1_000, tokenizer: "openai_tiles" },
      },
      capabilities: {
        vision: false, tools: true, streaming: true, json_mode: true, web_search: false, audio: false, files: false,
      },
    } as unknown as ModelConfig;
    const { result, params } = setup(
      true,
      [image],
      { model_config_name: "text-only" } as AgentConfig,
      [model],
    );

    await act(() => result.current.handleSubmit("Describe this"));

    expect(params.launchRun).not.toHaveBeenCalled();
    expect(params.setAttachments).not.toHaveBeenCalled();
  });
});

describe("voice turns", () => {
  const agentConfig = { voice_auto_speak: true } as AgentConfig;
  const voiceOptions = { messageMetadata: { voice_input: true } };

  it("marks the turn as spoken and arms auto-speak when idle", async () => {
    const { result, params } = setup(true, [], agentConfig);
    await act(async () => {
      result.current.handleVoiceTranscript("  spoken turn  ");
    });
    expect(params.launchRun).toHaveBeenCalledWith("spoken turn", [], voiceOptions);
    expect(params.pendingAutoSpeakRef.current).toBe(true);
  });

  it("carries the voice marker through the queue", async () => {
    const { result, queue } = setup(false, [], agentConfig);
    await act(async () => {
      result.current.handleVoiceTranscript("spoken turn");
    });
    expect(queue.enqueue).toHaveBeenCalledWith("spoken turn", [], voiceOptions);
  });
});

describe("proposal response chat continuation", () => {
  it("starts a user turn when idle without consuming composer attachments", async () => {
    const { result, params } = setup(true);
    await act(() => result.current.handleProposalResolved(action));
    expect(params.launchRun).toHaveBeenCalledWith(expect.stringContaining(action.id), [], hiddenOptions);
    expect(params.launchRun).toHaveBeenCalledWith(expect.stringContaining("does not approve any separate change"), [], hiddenOptions);
    expect(params.setAttachments).not.toHaveBeenCalled();
    expect(params.stopStreaming).not.toHaveBeenCalled();
  });

  it("queues a response without interrupting an active run", async () => {
    const { result, params, queue } = setup(false);
    await act(() => result.current.handleProposalResolved(action));
    expect(queue.enqueue).toHaveBeenCalledWith(expect.stringContaining("check_proposal"), [], hiddenOptions);
    expect(params.launchRun).not.toHaveBeenCalled();
    expect(params.stopStreaming).not.toHaveBeenCalled();
  });

  it("allows further discussion before a late answer starts a separate contextual turn", async () => {
    const { result, params } = setup(true);
    await act(() => result.current.handleSubmit("Never mind the report; discuss the schedule instead."));
    expect(params.launchRun).toHaveBeenNthCalledWith(1,
      "Never mind the report; discuss the schedule instead.", params.attachments);
    await act(() => result.current.handleProposalResolved(action));
    expect(params.launchRun).toHaveBeenNthCalledWith(2, expect.stringContaining(action.id), [], hiddenOptions);
    expect(params.launchRun).toHaveBeenNthCalledWith(2,
      expect.stringContaining("do not revive cancelled or superseded tasks"), [], hiddenOptions);
    expect(params.launchRun).toHaveBeenNthCalledWith(2,
      expect.stringContaining("original question/options, not the most recent question in chat"), [], hiddenOptions);
  });

  it("appends a delayed answer after already queued discussion without steering or aborting", async () => {
    const { result, params, queue } = setup(false);
    await act(() => result.current.handleQueue("Discuss the revised scope first."));
    await act(() => result.current.handleProposalResolved(action));
    expect(queue.enqueue).toHaveBeenNthCalledWith(1, "Discuss the revised scope first.", params.attachments);
    expect(queue.enqueue).toHaveBeenNthCalledWith(2, expect.stringContaining(action.id), [], hiddenOptions);
    expect(queue.prepend).not.toHaveBeenCalled();
    expect(params.steerRun).not.toHaveBeenCalled();
    expect(params.stopStreaming).not.toHaveBeenCalled();
  });

  it("shows a friendly queue label instead of internal continuation instructions", () => {
    const { result, queue, rerender } = setup(false);
    queue.queue = [{
      id: "internal-response", text: "Internal proposal instructions", attachments: [], options: hiddenOptions,
    }, { id: "user-message", text: "My next question", attachments: [] }];
    rerender();
    expect(result.current.queuedMessages.map((message) => message.text)).toEqual([
      "Continue after your response", "My next question",
    ]);
  });

  it("does not continue the wrong agent's conversation", async () => {
    const { result, params, queue } = setup(true);
    await expect(result.current.handleProposalResolved({ ...action, agent_id: "other-agent" })).rejects.toThrow("different agent");
    expect(params.launchRun).not.toHaveBeenCalled();
    expect(queue.enqueue).not.toHaveBeenCalled();
  });
});
