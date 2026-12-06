import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamChunk } from "@/lib/agents/base";
import { createDelegationBudget } from "@/lib/agents/delegation-budget";

const tmpRoot = mkdtempSync(join(tmpdir(), "jarela-test-run-thread-retry-"));
process.env.JARELA_DB_DIR = tmpRoot;

const streamWithConfigMock = vi.fn();

vi.mock("@/lib/agents/llm", () => ({
  streamWithConfig: (...args: unknown[]) => streamWithConfigMock(...args),
}));

vi.mock("@/lib/scheduler", () => ({
  startScheduler: () => {},
}));

const { prepareThreadRun, persistAssistantMessage } = await import("./run-thread");
const { collectStream } = await import("./stream-collector");
const { deleteModelConfig, upsertModelConfig } = await import("@/lib/stores/model-config");
const { upsertAgentConfig } = await import("@/lib/stores/agent-configs");
const { resetConfigCache } = await import("@/lib/env/config");
const { createThread, getMessagesPage, getMessages } = await import("@/lib/stores/threads");
const { setThreadContextPin, setThreadWarmSummary } = await import("@/lib/stores/threads");
const prepareApi = await import("@/lib/agents/prepare");
const warmSummaryBackground = await import("@/lib/agents/warm-summary-background");
const { createAssistantTranscriptDraft, persistAssistantDraftChunk } = await import("./transcript-draft");
const { spillFileBuffer } = await import("@/lib/attachments/spill");
const { transientRetryStream } = await import("./run-retry");
const retryModule = await import("./run-retry");
const stallClassifier = await import("./hallucination-classifier");
const embeddings = await import("@/lib/embeddings");

afterAll(() => {
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
});

function chunks(...items: StreamChunk[]): AsyncIterable<StreamChunk> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const item of items) yield item;
    },
  };
}

describe("prepareThreadRun transient retry", () => {
  it("does not start an unbudgeted citation-checker inference for delegated output", async () => {
    upsertAgentConfig({
      id: "delegated-no-citation-inference",
      name: "Delegate",
      identity: "helper",
      instructions: "Be helpful.",
      tools: [],
      model_config_name: null,
      citation_strictness: "strict",
      anti_hallucination_model_config: "checker",
    });
    const thread = createThread("delegated-no-citation-inference");
    const checkerSpy = vi.spyOn(stallClassifier, "classifyStall").mockResolvedValue(null);

    try {
      persistAssistantMessage(
        thread.thread_id,
        "The delegate completed the task. [1]",
        ["delegate_to_agent"],
        [{
          id: "delegate-result",
          phase: "result",
          name: "delegate_to_agent",
          payload: { ok: true, agent_name: "Helper", thread_id: "child-thread" },
        }],
        "delegation",
      );

      expect(checkerSpy).not.toHaveBeenCalled();
    } finally {
      checkerSpy.mockRestore();
    }
  });

  it("does not start unbudgeted warm-summary inference for delegated runs", async () => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    upsertAgentConfig({
      id: "delegated-no-warm-inference", name: "Delegate", identity: "helper", instructions: "Be helpful.",
      tools: [], model_config_name: null, usage_strategy: "high_reasoning",
    });
    const thread = createThread("delegated-no-warm-inference");
    setThreadContextPin(thread.thread_id, "old boundary", 1);
    setThreadWarmSummary(thread.thread_id, "stale summary", "previous boundary", null, null, null, 0);
    const historyWindowSpy = vi.spyOn(prepareApi, "buildHistoryWindow");
    const refreshSpy = vi.spyOn(warmSummaryBackground, "kickWarmSummaryRefresh");
    const boundarySpy = vi.spyOn(warmSummaryBackground, "kickBoundaryCompaction");
    const qualityGateSpy = vi.spyOn(retryModule, "stallRetryStream");
    const recallSpy = vi.spyOn(embeddings, "recall");
    streamWithConfigMock.mockReturnValue(chunks({ type: "done", data: {} }));

    try {
      const prepared = await prepareThreadRun({
        thread_id: thread.thread_id,
        message: "A bounded delegated task",
        user_category: "delegation",
        context_profile: { include_hot: true, include_warm: true, include_facts: false, include_recall: false },
        _delegation_depth: 1,
        _delegation_ancestors: ["parent-agent"],
        _delegation_budget: createDelegationBudget(),
      });

      expect(historyWindowSpy.mock.calls[0]?.[6]).toMatchObject({ includeWarm: false });
      expect(refreshSpy).not.toHaveBeenCalled();
      expect(boundarySpy).not.toHaveBeenCalled();
      expect(qualityGateSpy).not.toHaveBeenCalled();
      expect(recallSpy).not.toHaveBeenCalled();
      await collectStream(prepared.stream);
    } finally {
      historyWindowSpy.mockRestore();
      refreshSpy.mockRestore();
      boundarySpy.mockRestore();
      qualityGateSpy.mockRestore();
      recallSpy.mockRestore();
    }
  });

  it("cancels backoff without preparing another attempt", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const prepareRetry = vi.fn(async () => ({ stream: chunks({ type: "done", data: {} }) }));
    try {
      const collected = collectStream(transientRetryStream(
        chunks({ type: "error", data: { code: "rate_limited", message: "429", retry_after_ms: 60_000 } }),
        { thread_id: "backoff-test", message: "hello", signal: controller.signal },
        1,
        prepareRetry,
      ));
      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      expect(await collected).toMatchObject({ terminal: "error", aborted: true, errorCode: "aborted" });
      expect(prepareRetry).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the watchdog's typed timeout when the backoff itself is aborted", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const prepareRetry = vi.fn(async () => ({ stream: chunks({ type: "done", data: {} }) }));
    try {
      const collected = collectStream(transientRetryStream(
        chunks({ type: "error", data: { code: "rate_limited", message: "429", retry_after_ms: 60_000 } }),
        { thread_id: "backoff-watchdog", message: "hello", signal: controller.signal },
        1,
        prepareRetry,
      ));
      await vi.advanceTimersByTimeAsync(0);
      controller.abort("run_idle_timeout");
      const out = await collected;
      expect(out.errorCode).toBe("run_idle_timeout");
      expect(out.aborted).toBeUndefined();
      expect(prepareRetry).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("carries the abort actor when a system abort interrupts the backoff", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const prepareRetry = vi.fn(async () => ({ stream: chunks({ type: "done", data: {} }) }));
    try {
      const collected = collectStream(transientRetryStream(
        chunks({ type: "error", data: { code: "rate_limited", message: "429", retry_after_ms: 60_000 } }),
        { thread_id: "backoff-shutdown", message: "hello", signal: controller.signal },
        1,
        prepareRetry,
      ));
      await vi.advanceTimersByTimeAsync(0);
      controller.abort("server_shutdown");
      expect(await collected).toMatchObject({
        terminal: "error",
        aborted: true,
        abortActor: "system",
        abortReason: "server_shutdown",
      });
      expect(prepareRetry).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("honors a negative model verdict with no explanation instead of falling back to regex", async () => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    upsertAgentConfig({
      id: "negative-stall-verdict", name: "Classifier", identity: "helper", instructions: "Be helpful.", tools: [], model_config_name: null,
      anti_hallucination_mode: "model", anti_hallucination_model_config: "default",
    });
    const thread = createThread("negative-stall-verdict");
    const classifier = vi.spyOn(stallClassifier, "classifyStall").mockResolvedValue({ stalled: false, reason: "" });
    try {
      streamWithConfigMock.mockReturnValue(chunks({ type: "text_delta", data: { delta: "Let me check." } }, { type: "done", data: {} }));
      const prepared = await prepareThreadRun({
        thread_id: thread.thread_id, message: "Explain this phrase.",
        context_profile: { include_hot: true, include_warm: false, include_facts: false, include_recall: false },
      });
      const collected = await collectStream(prepared.stream);
      expect(collected.assistantContent).toBe("Let me check.");
      expect(streamWithConfigMock).toHaveBeenCalledTimes(1);
      persistAssistantMessage(thread.thread_id, collected.assistantContent, collected.usedTools, collected.toolEvents,
        null, null, null, null, null, null, undefined, { actionCheckAccepted: collected.actionCheckAccepted });
      expect(getMessages(thread.thread_id).at(-1)?.content).toBe("Let me check.");
    } finally {
      classifier.mockRestore();
    }
  });

  it("does not override a model-accepted prior action with the current-turn regex validator", async () => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    upsertAgentConfig({
      id: "accepted-prior-action", name: "Classifier", identity: "helper", instructions: "Be helpful.", tools: [], model_config_name: null,
      anti_hallucination_mode: "model", anti_hallucination_model_config: "default",
    });
    const thread = createThread("accepted-prior-action");
    const classifier = vi.spyOn(stallClassifier, "classifyStall").mockResolvedValue({ stalled: false, reason: "" });
    try {
      streamWithConfigMock.mockReturnValue(chunks({ type: "text_delta", data: { delta: "I updated the file earlier." } }, { type: "done", data: {} }));
      const prepared = await prepareThreadRun({
        thread_id: thread.thread_id, message: "What did you do?",
        context_profile: { include_hot: true, include_warm: false, include_facts: false, include_recall: false },
      });
      const collected = await collectStream(prepared.stream);
      expect(streamWithConfigMock).toHaveBeenCalledTimes(1);
      persistAssistantMessage(thread.thread_id, collected.assistantContent, collected.usedTools, collected.toolEvents,
        null, null, null, null, null, null, undefined, { actionCheckAccepted: collected.actionCheckAccepted });
      expect(getMessages(thread.thread_id).at(-1)?.content).toBe("I updated the file earlier.");
    } finally {
      classifier.mockRestore();
    }
  });

  it("replaces a model-flagged unsupported claim rather than appending to it", async () => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    upsertAgentConfig({
      id: "flagged-action-replacement", name: "Classifier", identity: "helper", instructions: "Be helpful.", tools: [], model_config_name: null,
      anti_hallucination_mode: "model", anti_hallucination_model_config: "default",
    });
    const thread = createThread("flagged-action-replacement");
    const classifier = vi.spyOn(stallClassifier, "classifyStall")
      .mockResolvedValueOnce({ stalled: true, reason: "No evidence of the update." })
      .mockResolvedValueOnce({ stalled: false, reason: "" });
    try {
      streamWithConfigMock
        .mockReturnValueOnce(chunks({ type: "text_delta", data: { delta: "I updated the file." } }, { type: "done", data: {} }))
        .mockReturnValueOnce(chunks({ type: "text_delta", data: { delta: "I cannot confirm the update." } }, { type: "done", data: {} }));
      const prepared = await prepareThreadRun({
        thread_id: thread.thread_id, message: "Was the file updated?",
        context_profile: { include_hot: true, include_warm: false, include_facts: false, include_recall: false },
      });
      const collected = await collectStream(prepared.stream);
      expect(collected.assistantContent).toBe("I cannot confirm the update.");
      expect(streamWithConfigMock).toHaveBeenCalledTimes(2);
    } finally {
      classifier.mockRestore();
    }
  });

  it("audits a transient-failure retry's answer only once, not once per wrapper layer", async () => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    upsertAgentConfig({
      id: "transient-then-accepted", name: "Classifier", identity: "helper", instructions: "Be helpful.", tools: [], model_config_name: null,
      anti_hallucination_mode: "model", anti_hallucination_model_config: "default",
    });
    const thread = createThread("transient-then-accepted");
    const classifier = vi.spyOn(stallClassifier, "classifyStall").mockResolvedValue({ stalled: false, reason: "" });
    try {
      streamWithConfigMock
        .mockImplementationOnce(() => chunks(
          { type: "error", data: { code: "stream_error", message: "stream connection reset by peer" } },
        ))
        .mockImplementationOnce(() => chunks(
          { type: "text_delta", data: { delta: "All good now." } },
          { type: "done", data: {} },
        ));
      const prepared = await prepareThreadRun({
        thread_id: thread.thread_id, message: "Ping",
        context_profile: { include_hot: true, include_warm: false, include_facts: false, include_recall: false },
      });
      const collected = await collectStream(prepared.stream);
      expect(collected.assistantContent).toBe("All good now.");
      expect(streamWithConfigMock).toHaveBeenCalledTimes(2);
      // The nested prepareThreadRun call triggered by the transient retry
      // already runs its own full stallRetryStream pass; the outer wrapper
      // around the whole transient-retry chain must defer to that verdict
      // instead of re-invoking the classifier on the identical final text.
      expect(classifier).toHaveBeenCalledTimes(1);
      expect(collected.actionCheckAccepted).toBe(true);
    } finally {
      classifier.mockRestore();
    }
  });

  it("explains a flagged claim without retrying an attempted write", async () => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    upsertAgentConfig({
      id: "flagged-action-write-guard", name: "Classifier", identity: "helper", instructions: "Be helpful.", tools: [], model_config_name: null,
      anti_hallucination_mode: "model", anti_hallucination_model_config: "default",
    });
    const thread = createThread("flagged-action-write-guard");
    const classifier = vi.spyOn(stallClassifier, "classifyStall").mockResolvedValue({ stalled: true, reason: "Update not confirmed." });
    try {
      streamWithConfigMock.mockReturnValue(chunks(
        { type: "tool_call", data: { id: "write-1", name: "file_write", arguments: { path: "example.txt" } } },
        { type: "tool_result", data: { id: "write-1", name: "file_write", result: { ok: false } } },
        { type: "text_delta", data: { delta: "I updated the file." } },
        { type: "done", data: {} },
      ));
      const prepared = await prepareThreadRun({
        thread_id: thread.thread_id, message: "Update the file.",
        context_profile: { include_hot: true, include_warm: false, include_facts: false, include_recall: false },
      });
      const collected = await collectStream(prepared.stream);
      expect(streamWithConfigMock).toHaveBeenCalledTimes(1);
      expect(collected.assistantContent).toContain("advisory action-evidence check flagged a possible unsupported claim");
      expect(collected.assistantContent).toContain("avoid duplicate side effects");
      expect(classifier.mock.calls[0][1].toolResultSummaries[0]).toContain('arguments: {"path":"example.txt"}');
    } finally {
      classifier.mockRestore();
    }
  });

  it("respects an explicit action-check Off setting under strict citation mode", async () => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    upsertAgentConfig({
      id: "strict-action-check-off", name: "Classifier", identity: "helper", instructions: "Be helpful.", tools: [], model_config_name: null,
      citation_strictness: "strict",
      anti_hallucination_mode: "off",
      anti_hallucination_model_config: "default",
    });
    const thread = createThread("strict-action-check-off");
    const classifier = vi.spyOn(stallClassifier, "classifyStall").mockResolvedValue({ stalled: false, reason: "" });
    try {
      streamWithConfigMock.mockReturnValue(chunks(
        { type: "text_delta", data: { delta: "Completed the review." } },
        { type: "done", data: {} },
      ));
      const prepared = await prepareThreadRun({
        thread_id: thread.thread_id,
        message: "Review this response.",
        context_profile: { include_hot: true, include_warm: false, include_facts: false, include_recall: false },
      });
      await collectStream(prepared.stream);
      expect(classifier).not.toHaveBeenCalled();
    } finally {
      classifier.mockRestore();
    }
  });

  it("does not upgrade Regex to a citation model audit in strict mode", async () => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    upsertAgentConfig({
      id: "strict-regex-no-audit", name: "Audit", identity: "helper", instructions: "Be helpful.", tools: [], model_config_name: null,
      anti_hallucination_mode: "regex", anti_hallucination_model_config: "default", citation_strictness: "strict",
    });
    const thread = createThread("strict-regex-no-audit");
    const classifier = vi.spyOn(stallClassifier, "classifyStall");
    try {
      streamWithConfigMock.mockReturnValue(chunks({ type: "text_delta", data: { delta: "Example answer." } }, { type: "done", data: {} }));
      const prepared = await prepareThreadRun({
        thread_id: thread.thread_id, message: "Give an example.",
        context_profile: { include_hot: true, include_warm: false, include_facts: false, include_recall: false },
      });
      await collectStream(prepared.stream);
      expect(classifier).not.toHaveBeenCalled();
    } finally {
      classifier.mockRestore();
    }
  });

  it("persists citation findings from the combined model check", async () => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    upsertAgentConfig({
      id: "combined-audit-persist", name: "Audit", identity: "helper", instructions: "Be helpful.", tools: [], model_config_name: null,
      anti_hallucination_mode: "model", anti_hallucination_model_config: "default", citation_strictness: "informational",
    });
    const thread = createThread("combined-audit-persist");
    const citations = { checker_model: "default", claims: [
      { text: "Example claim", marker: null, link: null, verified: false, reason: "No marker", impact: "high" as const },
    ], unverified_links: [] };
    const classifier = vi.spyOn(stallClassifier, "classifyStall").mockResolvedValue({ stalled: false, reason: "", citations });
    try {
      streamWithConfigMock.mockReturnValue(chunks({ type: "text_delta", data: { delta: "Example claim." } }, { type: "done", data: {} }));
      const prepared = await prepareThreadRun({
        thread_id: thread.thread_id, message: "Give an example.",
        context_profile: { include_hot: true, include_warm: false, include_facts: false, include_recall: false },
      });
      const collected = await collectStream(prepared.stream);
      expect(classifier).toHaveBeenCalledTimes(1);
      persistAssistantMessage(thread.thread_id, collected.assistantContent, collected.usedTools, collected.toolEvents,
        null, null, null, null, null, null, undefined, { actionCheckAccepted: collected.actionCheckAccepted, citationAudit: collected.citationAudit });
      const metadata = JSON.parse(getMessages(thread.thread_id).at(-1)?.metadata ?? "{}");
      expect(metadata.citations).toMatchObject({ ...citations, sources: [] });
    } finally {
      classifier.mockRestore();
    }
  });

  it("uses combined strict citation findings to replace an unsupported answer", async () => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    upsertAgentConfig({
      id: "combined-strict-retry", name: "Audit", identity: "helper", instructions: "Be helpful.", tools: [], model_config_name: null,
      anti_hallucination_mode: "model", anti_hallucination_model_config: "default", citation_strictness: "strict",
    });
    const thread = createThread("combined-strict-retry");
    const classifier = vi.spyOn(stallClassifier, "classifyStall")
      .mockResolvedValueOnce({ stalled: false, reason: "", citations: {
        checker_model: "default", claims: [
          { text: "Example claim", marker: null, link: null, verified: false, reason: "No marker", impact: "high" },
        ], unverified_links: [],
      } })
      .mockResolvedValueOnce({ stalled: false, reason: "", citations: {
        checker_model: "default", claims: [], unverified_links: [],
      } });
    try {
      streamWithConfigMock
        .mockReturnValueOnce(chunks({ type: "text_delta", data: { delta: "Example claim." } }, { type: "done", data: {} }))
        .mockReturnValueOnce(chunks({ type: "text_delta", data: { delta: "The source is unavailable." } }, { type: "done", data: {} }));
      const prepared = await prepareThreadRun({
        thread_id: thread.thread_id, message: "Give an example.",
        context_profile: { include_hot: true, include_warm: false, include_facts: false, include_recall: false },
      });
      const collected = await collectStream(prepared.stream);
      expect(collected.assistantContent).toBe("The source is unavailable.");
      expect(classifier).toHaveBeenCalledTimes(2);
      expect(collected.citationAudit?.verdict.claims).toEqual([]);
    } finally {
      classifier.mockRestore();
    }
  });

  it("blocks state-changing tools on a completion turn even when the old user request asked for a restart", async () => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    upsertAgentConfig({ id: "completion-read-only", name: "Completion", identity: "helper", instructions: "Be helpful.", tools: ["restart_server", "local_exec"], model_config_name: null });
    const thread = createThread("completion-read-only");
    streamWithConfigMock.mockReturnValue(chunks({ type: "done", data: {} }));
    const prepared = await prepareThreadRun({
      thread_id: thread.thread_id, message: "Restart requested earlier.", _system_signal_continuation: true,
      context_profile: { include_hot: true, include_warm: false, include_facts: false, include_recall: false },
    });
    await collectStream(prepared.stream);
    const options = streamWithConfigMock.mock.calls[0][2] as { agent_run_config: { allowed_tools: string[]; tool_permission_map: Array<{ name: string; permission: string; permission_reason: string }> } };
    expect(options.agent_run_config.allowed_tools).not.toContain("restart_server");
    expect(options.agent_run_config.allowed_tools).not.toContain("local_exec");
    expect(options.agent_run_config.tool_permission_map.find((entry) => entry.name === "restart_server"))
      .toMatchObject({ permission: "disabled", permission_reason: "signal_continuation_read_only" });
    expect(options.agent_run_config.tool_permission_map.find((entry) => entry.name === "invoke_tool")?.permission_reason)
      .not.toBe("signal_continuation_read_only");
  });

  it("trims bound tools to the bind budget, keeps pinned tools, and leaves the rest reachable through invoke_tool", async () => {
    process.env.JARELA_TOOL_BIND_BUDGET = "20";
    resetConfigCache();
    try {
      upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
      upsertAgentConfig({ id: "bind-budget", name: "Bind Budget", identity: "helper", instructions: "Be helpful.", tools: ["memory_write", "file_write"], model_config_name: null });
      const thread = createThread("bind-budget");
      streamWithConfigMock.mockReturnValue(chunks({ type: "done", data: {} }));
      const prepared = await prepareThreadRun({
        thread_id: thread.thread_id, message: "hello",
        context_profile: { include_hot: true, include_warm: false, include_facts: false, include_recall: false },
      });
      await collectStream(prepared.stream);
      const options = streamWithConfigMock.mock.calls[0][2] as { agent_run_config: { allowed_tools: string[]; tool_permission_map: Array<{ name: string; permission: string; permission_reason: string }> } };
      const bound = options.agent_run_config.allowed_tools;
      expect(bound.length).toBeLessThanOrEqual(20);
      expect(bound).toEqual(expect.arrayContaining(["invoke_tool", "list_tools", "compact_context", "memory_write", "file_write"]));
      const trimmed = options.agent_run_config.tool_permission_map.filter((entry) => entry.permission_reason === "proxy_only");
      expect(trimmed.length).toBeGreaterThan(0);
      expect(trimmed.every((entry) => !bound.includes(entry.name))).toBe(true);
    } finally {
      delete process.env.JARELA_TOOL_BIND_BUDGET;
      resetConfigCache();
    }
  });

  beforeEach(() => {
    streamWithConfigMock.mockReset();
    process.env.JARELA_MODEL_ROUTER_MODE = "off";
  });

  it("does not duplicate the persisted user prompt in retried model history", async () => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    upsertAgentConfig({
      id: "agent-retry",
      name: "Retry Agent",
      identity: "helper",
      instructions: "Be helpful.",
      tools: [],
      model_config_name: null,
    });
    const thread = createThread("agent-retry");

    streamWithConfigMock
      .mockImplementationOnce((_threadId: string, _messages: unknown[], _options: unknown, _signal: unknown) => chunks(
        { type: "error", data: { code: "rate_limited", message: "429 retry after 1 second" } },
      ))
      .mockImplementationOnce((_threadId: string, _messages: unknown[], _options: unknown, _signal: unknown) => chunks(
        {
          type: "done",
          data: {
            message_id: "done-1",
            usage: { input_tokens: 1, output_tokens: 1, source: "estimate" },
            provider: "openai",
            model_id: "gpt-4o-mini",
            model_config_name: "default",
          },
        },
      ));

    const prepared = await prepareThreadRun({
      thread_id: thread.thread_id,
      message: "Ping",
      context_profile: {
        include_hot: true,
        include_warm: false,
        include_facts: false,
        include_recall: false,
      },
    });

    const collected = await collectStream(prepared.stream);
    expect(collected.terminal).toBe("done");
    expect(streamWithConfigMock).toHaveBeenCalledTimes(2);

    const secondMessages = streamWithConfigMock.mock.calls[1][1] as Array<{ role: string; content: string | unknown[] }>;
    const pingCount = secondMessages.filter((m) => m.role === "user" && m.content === "Ping").length;
    expect(pingCount).toBe(1);
  });

  it("preserves current-turn media and the current index across a transient retry", async () => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    upsertAgentConfig({
      id: "agent-retry-media",
      name: "Retry Media Agent",
      identity: "helper",
      instructions: "Be helpful.",
      tools: [],
      model_config_name: null,
    });
    const thread = createThread("agent-retry-media");
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64");

    streamWithConfigMock
      .mockImplementationOnce(() => chunks(
        { type: "error", data: { code: "rate_limited", message: "429 retry after 1 second" } },
      ))
      .mockImplementationOnce(() => chunks({
        type: "done",
        data: {
          message_id: "done-media",
          usage: { input_tokens: 1, output_tokens: 1, source: "estimate" },
          provider: "openai",
          model_id: "gpt-4o-mini",
          model_config_name: "default",
        },
      }));

    const prepared = await prepareThreadRun({
      thread_id: thread.thread_id,
      message: "Look at this",
      attachments: [{ type: "image", media_type: "image/png", data: png }],
      context_profile: { include_hot: true, include_warm: false, include_facts: false, include_recall: false },
    });
    const collected = await collectStream(prepared.stream);
    expect(collected.terminal).toBe("done");
    expect(streamWithConfigMock).toHaveBeenCalledTimes(2);

    const secondMessages = streamWithConfigMock.mock.calls[1][1] as Array<{ role: string; content: unknown }>;
    const current = secondMessages[0]?.content as Array<{ type: string }>;
    expect(current.some((part) => part.type === "image_ref")).toBe(true);
    const options = streamWithConfigMock.mock.calls[1][2] as {
      agent_run_config?: { current_turn_index?: number; required_media?: string[] };
    };
    expect(options.agent_run_config).toMatchObject({ current_turn_index: 0, required_media: ["image"] });
  });

  it("keeps attachment refs and their first-turn interpretation in later history", async () => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    upsertAgentConfig({
      id: "agent-attachment-history",
      name: "Attachment History Agent",
      identity: "helper",
      instructions: "Be helpful.",
      tools: [],
      model_config_name: null,
    });
    const thread = createThread("agent-attachment-history");
    const importedRef = await spillFileBuffer(Buffer.from("external attachment"), "text/plain", "external.txt");
    const interpretation = "The attachment describes a two-step deployment process.";
    const outsidePath = join(tmpdir(), "outside-jarela.txt");
    const filesystemReference = {
      type: "file_reference",
      storage: "filesystem",
      ref: outsidePath,
      filename: "outside-jarela.txt",
      media_type: "text/plain",
      size: 24,
      sha256: "b".repeat(64),
    };
    streamWithConfigMock
      .mockReturnValueOnce(chunks(
        { type: "tool_call", data: { id: "file-read-1", name: "invoke_tool", arguments: { name: "file_read", args: { path: outsidePath } } } },
        { type: "tool_result", data: { id: "file-read-1", name: "invoke_tool", result: JSON.stringify({ ok: true, tool: "file_read", status: "done", result: JSON.stringify({ ok: true, attachment_reference: filesystemReference }) }) } },
        { type: "text_delta", data: { delta: interpretation } },
        { type: "done", data: {} },
      ))
      .mockReturnValueOnce(chunks({ type: "done", data: {} }));

    const firstTurn = await prepareThreadRun({
      thread_id: thread.thread_id,
      message: "Review these attachments.",
      attachments: [
        { type: "file", name: "inline.txt", media_type: "text/plain", data: "inline attachment" },
        importedRef,
      ],
      context_profile: { include_hot: true, include_warm: false, include_facts: false, include_recall: false },
    });
    const firstTurnResult = await collectStream(firstTurn.stream);
    persistAssistantMessage(thread.thread_id, firstTurnResult.assistantContent, firstTurnResult.usedTools, firstTurnResult.toolEvents);

    const firstTurnMessages = getMessagesPage(thread.thread_id, 10).messages;
    const storedUserContent = firstTurnMessages.find((message) => message.role === "user")?.content;
    expect(storedUserContent).toBeDefined();
    const storedParts = JSON.parse(storedUserContent!) as Array<{ type: string; name?: string; filename?: string; data?: string }>;
    const storedRefs = storedParts.filter((part) => part.type === "file_ref");
    expect(storedRefs.map((part) => part.filename)).toEqual(["inline.txt", "external.txt"]);
    expect(JSON.stringify(storedParts)).not.toContain("inline attachment");
    const assistantMessage = firstTurnMessages.find((message) => message.role === "assistant");
    expect(assistantMessage?.content).toBe(interpretation);
    const assistantMetadata = JSON.parse(assistantMessage?.metadata ?? "{}") as {
      attachment_handling?: { interpretation_message_id: string; references: Array<{ storage: string; ref: string }> };
    };
    expect(assistantMetadata.attachment_handling?.interpretation_message_id).toBe(assistantMessage?.msg_id);
    expect(assistantMetadata.attachment_handling?.references).toEqual(expect.arrayContaining([
      expect.objectContaining({ storage: "filesystem", ref: outsidePath }),
      expect.objectContaining({ storage: "jarela", ref: importedRef.name }),
    ]));

    const secondTurn = await prepareThreadRun({
      thread_id: thread.thread_id,
      message: "What did those files say?",
      context_profile: { include_hot: true, include_warm: false, include_facts: false, include_recall: false },
    });
    const secondTurnHistory = streamWithConfigMock.mock.calls[1][1] as Array<{ role: string; content: string | unknown[] }>;
    const assistantHistory = secondTurnHistory.find((message) => message.role === "assistant")?.content;
    expect(JSON.stringify(secondTurnHistory)).toContain(storedRefs[0].name);
    expect(JSON.stringify(secondTurnHistory)).toContain(importedRef.name);
    expect(assistantHistory).toContain(interpretation);
    expect(assistantHistory).toContain(outsidePath);
    await collectStream(secondTurn.stream);
  });

  it("retries a provider-neutral pre-output stream failure", async () => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    upsertAgentConfig({
      id: "agent-stream-error",
      name: "Stream Error Agent",
      identity: "helper",
      instructions: "Be helpful.",
      tools: [],
      model_config_name: null,
    });
    const thread = createThread("agent-stream-error");

    streamWithConfigMock
      .mockImplementationOnce(() => chunks(
        { type: "error", data: { code: "stream_error", message: "stream connection reset by peer" } },
      ))
      .mockImplementationOnce(() => chunks(
        {
          type: "done",
          data: {
            message_id: "done-stream-error",
            usage: { input_tokens: 1, output_tokens: 1, source: "estimate" },
            provider: "openai",
            model_id: "gpt-4o-mini",
            model_config_name: "default",
          },
        },
      ));

    const prepared = await prepareThreadRun({
      thread_id: thread.thread_id,
      message: "Ping",
      context_profile: {
        include_hot: true,
        include_warm: false,
        include_facts: false,
        include_recall: false,
      },
    });

    const collected = await collectStream(prepared.stream);
    expect(collected.terminal).toBe("done");
    expect(streamWithConfigMock).toHaveBeenCalledTimes(2);
  });

  it("does not hold a run for a Retry-After longer than the automatic retry cap", async () => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    upsertAgentConfig({
      id: "agent-long-retry-after",
      name: "Long Retry-After Agent",
      identity: "helper",
      instructions: "Be helpful.",
      tools: [],
      model_config_name: null,
    });
    const thread = createThread("agent-long-retry-after");
    streamWithConfigMock.mockImplementationOnce(() => chunks(
      { type: "error", data: { code: "rate_limited", message: "429", retry_after_ms: 60_001 } },
    ));

    const prepared = await prepareThreadRun({
      thread_id: thread.thread_id,
      message: "Ping",
      context_profile: { include_hot: true, include_warm: false, include_facts: false, include_recall: false },
    });

    const collected = await collectStream(prepared.stream);
    expect(collected.terminal).toBe("error");
    expect(streamWithConfigMock).toHaveBeenCalledTimes(1);
  });

  it("uses the agent strategy for routing and retry policy despite legacy router fields", async () => {
    process.env.JARELA_MODEL_ROUTER_MODE = "heuristic";
    process.env.JARELA_MODEL_ROUTER_POLICY = "balanced";

    upsertModelConfig("m-cheap", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    upsertModelConfig("m-quality", "openai", "gpt-4.1", { api_key: "sk-test" }, false);
    upsertAgentConfig({
      id: "agent-retry-policy",
      name: "Retry Policy Agent",
      identity: "helper",
      instructions: "Be helpful.",
      tools: [],
      model_config_name: null,
      usage_strategy: "cost_saving",
      router_enabled: false,
      router_policy: "quality",
    });
    const thread = createThread("agent-retry-policy");

    streamWithConfigMock
      .mockImplementationOnce((_threadId: string, _messages: unknown[], _options: unknown, _signal: unknown) => chunks(
        { type: "error", data: { code: "rate_limited", message: "429 retry after 1 second" } },
      ))
      .mockImplementationOnce((_threadId: string, _messages: unknown[], _options: unknown, _signal: unknown) => chunks(
        {
          type: "done",
          data: {
            message_id: "done-policy-1",
            usage: { input_tokens: 1, output_tokens: 1, source: "estimate" },
            provider: "openai",
            model_id: "gpt-4o-mini",
            model_config_name: "m-cheap",
          },
        },
      ));

    const prepared = await prepareThreadRun({
      thread_id: thread.thread_id,
      message: "Ping",
      context_profile: {
        include_hot: true,
        include_warm: false,
        include_facts: false,
        include_recall: false,
      },
    });

    const collected = await collectStream(prepared.stream);
    expect(collected.terminal).toBe("done");
    expect(streamWithConfigMock).toHaveBeenCalledTimes(2);

    const firstOpts = streamWithConfigMock.mock.calls[0][2] as {
      agent_run_config?: { route_decision?: { policy?: string } };
    };
    const secondOpts = streamWithConfigMock.mock.calls[1][2] as {
      agent_run_config?: { route_decision?: { policy?: string } };
    };

    // First run should honor the agent-level override.
    expect(firstOpts.agent_run_config?.route_decision?.policy).toBe("cheap");
    // Retry should advance from cheap -> balanced. If it reverts to the global
    // seed (balanced), it would incorrectly jump to quality.
    expect(secondOpts.agent_run_config?.route_decision?.policy).toBe("balanced");
  });

  it("applies cost-saving routing while honoring explicit output limits and retaining one provider retry", async () => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", {
      api_key: "sk-test",
      context_window_tokens: 131_072,
      max_tokens: 8_192,
    }, true);
    upsertModelConfig("m-cheap", "openai", "gpt-4o-mini", {
      api_key: "sk-test",
      context_window_tokens: 131_072,
      max_tokens: 8_192,
    }, false);
    upsertModelConfig("m-quality", "openai", "gpt-4.1", {
      api_key: "sk-test",
      context_window_tokens: 131_072,
      max_tokens: 8_192,
    }, false);
    upsertAgentConfig({
      id: "agent-cost-saving",
      name: "Cost Saving Agent",
      identity: "helper",
      instructions: "Be helpful.",
      tools: [],
      model_config_name: null,
      usage_strategy: "cost_saving",
      router_enabled: false,
      router_policy: "quality",
    });
    const thread = createThread("agent-cost-saving");

    streamWithConfigMock
      .mockImplementationOnce(() => chunks(
        { type: "error", data: { code: "stream_error", message: "connection reset" } },
      ))
      .mockImplementationOnce(() => chunks(
        { type: "error", data: { code: "stream_error", message: "connection reset" } },
      ));

    const prepared = await prepareThreadRun({
      thread_id: thread.thread_id,
      message: "Summarize briefly",
      context_profile: { include_hot: true, include_warm: false, include_facts: false, include_recall: false },
    });
    const collected = await collectStream(prepared.stream);

    expect(collected.terminal).toBe("error");
    expect(streamWithConfigMock).toHaveBeenCalledTimes(2);
    expect(prepared.context_snapshot.context_window_tokens).toBe(76_800);
    const firstOptions = streamWithConfigMock.mock.calls[0][2] as {
      agent_run_config: {
        route_decision: { source: string; policy?: string };
        max_output_tokens?: number;
        output_reserve_tokens?: number;
        system_prompt: string;
      };
    };
    expect(firstOptions.agent_run_config.route_decision).toMatchObject({ source: "heuristic", policy: "cheap" });
    expect(firstOptions.agent_run_config.max_output_tokens).toBe(8_192);
    expect(firstOptions.agent_run_config.output_reserve_tokens).toBe(8_192);
    expect(firstOptions.agent_run_config.system_prompt).toContain("Economical response style");
  });

  it("applies cost-saving to the model's real window and turns thinking off where the provider allows", async () => {
    upsertModelConfig("ds-flash", "deepseek", "deepseek-flash", { api_key: "sk-test" }, false);
    upsertAgentConfig({
      id: "agent-cost-saving-thinking",
      name: "Cost Saving Thinking Agent",
      identity: "helper",
      instructions: "Be helpful.",
      tools: [],
      model_config_name: "ds-flash",
      usage_strategy: "cost_saving",
    });
    const thread = createThread("agent-cost-saving-thinking");
    streamWithConfigMock.mockReturnValue(chunks({ type: "done", data: {} }));

    const prepared = await prepareThreadRun({
      thread_id: thread.thread_id,
      message: "hey",
      context_profile: { include_hot: true, include_warm: false, include_facts: false, include_recall: false },
    });
    await collectStream(prepared.stream);

    expect(prepared.context_snapshot.context_window_tokens).toBe(600_000);
    const options = streamWithConfigMock.mock.calls[0][2] as {
      agent_run_config: { max_output_tokens?: number; thinking_params?: unknown };
    };
    expect(options.agent_run_config.thinking_params).toEqual({ thinking: { type: "disabled" } });
    expect(options.agent_run_config.max_output_tokens).toBe(393_216);
  });

  it("uses the known model output limit when the model config keeps thinking on", async () => {
    upsertModelConfig("ds-think", "deepseek", "deepseek-flash", {
      api_key: "sk-test",
      thinking: { type: "enabled" },
    }, false);
    upsertAgentConfig({
      id: "agent-cost-saving-explicit-thinking",
      name: "Cost Saving Explicit Thinking Agent",
      identity: "helper",
      instructions: "Be helpful.",
      tools: [],
      model_config_name: "ds-think",
      usage_strategy: "cost_saving",
    });
    const thread = createThread("agent-cost-saving-explicit-thinking");
    streamWithConfigMock.mockReturnValue(chunks({ type: "done", data: {} }));

    const prepared = await prepareThreadRun({
      thread_id: thread.thread_id,
      message: "hey",
      context_profile: { include_hot: true, include_warm: false, include_facts: false, include_recall: false },
    });
    await collectStream(prepared.stream);

    const options = streamWithConfigMock.mock.calls[0][2] as {
      agent_run_config: { max_output_tokens?: number; thinking_params?: unknown };
    };
    expect(options.agent_run_config.thinking_params).toBeUndefined();
    expect(options.agent_run_config.max_output_tokens).toBe(393_216);
  });

  it("lifts the cost-saving context cap for attachment turns and honors explicit output limits", async () => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", {
      api_key: "sk-test",
      context_window_tokens: 131_072,
      max_tokens: 8_192,
    }, true);
    upsertAgentConfig({
      id: "agent-cost-saving-attachment",
      name: "Cost Saving Attachment Agent",
      identity: "helper",
      instructions: "Be helpful.",
      tools: [],
      model_config_name: null,
      usage_strategy: "cost_saving",
    });
    const thread = createThread("agent-cost-saving-attachment");
    streamWithConfigMock.mockReturnValue(chunks({ type: "done", data: {} }));

    const prepared = await prepareThreadRun({
      thread_id: thread.thread_id,
      message: "Summarize the attached file",
      attachments: [{
        type: "file_ref",
        name: "attachment.txt",
        filename: "attachment.txt",
        media_type: "text/plain",
        size: 4_000,
      }],
      context_profile: { include_hot: true, include_warm: false, include_facts: false, include_recall: false },
    });
    await collectStream(prepared.stream);

    expect(prepared.context_snapshot.context_window_tokens).toBe(128_000);
    const options = streamWithConfigMock.mock.calls[0][2] as {
      agent_run_config: {
        route_decision: { policy?: string };
        max_output_tokens?: number;
        system_prompt: string;
      };
    };
    expect(options.agent_run_config.route_decision.policy).toBe("cheap");
    expect(options.agent_run_config.max_output_tokens).toBe(8_192);
    expect(options.agent_run_config.system_prompt).toContain("Economical response style");
  });

  it("flags a local stall without starting a quality retry under cost-saving", async () => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    upsertAgentConfig({
      id: "agent-cost-saving-stall",
      name: "Cost Saving Stall Agent",
      identity: "helper",
      instructions: "Be helpful.",
      tools: [],
      model_config_name: null,
      usage_strategy: "cost_saving",
    });
    const thread = createThread("agent-cost-saving-stall");
    streamWithConfigMock.mockReturnValue(chunks(
      { type: "text_delta", data: { delta: "Working on it!" } },
      { type: "done", data: {} },
    ));

    const prepared = await prepareThreadRun({
      thread_id: thread.thread_id,
      message: "Do the task",
      context_profile: { include_hot: true, include_warm: false, include_facts: false, include_recall: false },
    });
    const collected = await collectStream(prepared.stream);

    expect(collected.terminal).toBe("done");
    expect(collected.assistantContent).toContain("Automatic quality retry is disabled");
    expect(streamWithConfigMock).toHaveBeenCalledTimes(1);
  });

  it("adds env override and restart tools to the effective self-config surface", async () => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    upsertAgentConfig({
      id: "agent-env-config",
      name: "Env Config Agent",
      identity: "helper",
      instructions: "Be helpful.",
      tools: [],
      model_config_name: null,
    });
    const thread = createThread("agent-env-config");

    streamWithConfigMock.mockImplementationOnce(() => chunks(
      {
        type: "done",
        data: {
          message_id: "done-env-1",
          usage: { input_tokens: 1, output_tokens: 1, source: "estimate" },
          provider: "openai",
          model_id: "gpt-4o-mini",
          model_config_name: "default",
        },
      },
    ));

    await prepareThreadRun({
      thread_id: thread.thread_id,
      message: "Lower the idle timeout and restart if needed",
      context_profile: {
        include_hot: true,
        include_warm: false,
        include_facts: false,
        include_recall: false,
      },
    });

    const firstOpts = streamWithConfigMock.mock.calls[0][2] as {
      agent_run_config?: { allowed_tools?: string[] };
    };
    expect(firstOpts.agent_run_config?.allowed_tools).toEqual(expect.arrayContaining([
      "set_env_var",
      "restart_server",
    ]));
  });

  it.each([
    "jira_create_issue",
    "github_create_issue",
    "schedule_task",
    "file_write",
  ])("does not auto-retry after a %s tool loop", async (toolName) => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    upsertAgentConfig({
      id: `agent-write-loop-guard-${toolName}`,
      name: `Write Loop Guard ${toolName}`,
      identity: "helper",
      instructions: "Be helpful.",
      tools: [toolName],
      model_config_name: null,
    });
    const thread = createThread(`agent-write-loop-guard-${toolName}`);
    const toolArgs = { title: "Repeated side effect", body: "Do it once" };

    streamWithConfigMock.mockImplementationOnce(() => chunks(
      {
        type: "tool_call",
        data: { id: "call-1", name: toolName, arguments: toolArgs },
      },
      { type: "tool_result", data: { id: "call-1", name: toolName, result: { id: "created-1" } } },
      {
        type: "tool_call",
        data: { id: "call-2", name: toolName, arguments: toolArgs },
      },
      { type: "tool_result", data: { id: "call-2", name: toolName, result: { id: "created-2" } } },
      {
        type: "tool_call",
        data: { id: "call-3", name: toolName, arguments: toolArgs },
      },
      { type: "tool_result", data: { id: "call-3", name: toolName, result: { id: "created-3" } } },
      { type: "text_delta", data: { delta: "Creating it now." } },
      {
        type: "done",
        data: {
          message_id: "done-write-loop",
          usage: { input_tokens: 1, output_tokens: 1, source: "estimate" },
          provider: "openai",
          model_id: "gpt-4o-mini",
          model_config_name: "default",
        },
      },
    ));

    const prepared = await prepareThreadRun({
      thread_id: thread.thread_id,
      message: "Create the external record once",
      context_profile: {
        include_hot: true,
        include_warm: false,
        include_facts: false,
        include_recall: false,
      },
    });

    const collected = await collectStream(prepared.stream);
    expect(collected.terminal).toBe("done");
    expect(streamWithConfigMock).toHaveBeenCalledTimes(1);
    expect(collected.usedTools).toEqual([toolName, toolName]);
    expect(collected.toolEvents.filter((event) => event.phase === "call")).toHaveLength(3);
    expect(collected.assistantContent).toContain("Retry guard skipped automatic retry");
    expect(collected.assistantContent).toContain(toolName);
    expect(collected.assistantContent).not.toContain("↻ Auto-retry");
  });

  it("does not let a rejected invoke_tool proxy call satisfy write-evidence — a claimed save that was actually rejected must still trigger the fabrication retry", async () => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    upsertAgentConfig({
      id: "agent-proxy-fabrication",
      name: "Proxy Fabrication Agent",
      identity: "helper",
      instructions: "Be helpful.",
      tools: ["file_write"],
      model_config_name: null,
    });
    const thread = createThread("agent-proxy-fabrication");

    streamWithConfigMock
      .mockImplementationOnce(() => chunks(
        {
          type: "tool_call",
          data: { id: "call-1", name: "invoke_tool", arguments: { name: "file_write", args_json: "not valid json" } },
        },
        {
          type: "tool_result",
          data: {
            id: "call-1",
            name: "invoke_tool",
            result: { ok: false, tool: "file_write", status: "rejected", error: "args_json must be a JSON object string", error_code: "bad_args_json" },
          },
        },
        { type: "text_delta", data: { delta: "I've saved the file for you." } },
        {
          type: "done",
          data: {
            message_id: "done-proxy-fabrication-1",
            usage: { input_tokens: 1, output_tokens: 1, source: "estimate" },
            provider: "openai",
            model_id: "gpt-4o-mini",
            model_config_name: "default",
          },
        },
      ))
      .mockImplementationOnce(() => chunks(
        { type: "text_delta", data: { delta: "That failed — the arguments weren't valid JSON. Let me retry with correct args." } },
        {
          type: "done",
          data: {
            message_id: "done-proxy-fabrication-2",
            usage: { input_tokens: 1, output_tokens: 1, source: "estimate" },
            provider: "openai",
            model_id: "gpt-4o-mini",
            model_config_name: "default",
          },
        },
      ));

    const prepared = await prepareThreadRun({
      thread_id: thread.thread_id,
      message: "Save this note to the file",
      context_profile: {
        include_hot: true,
        include_warm: false,
        include_facts: false,
        include_recall: false,
      },
    });

    const chunkTypes: string[] = [];
    const collected = await collectStream(prepared.stream, {
      onChunk: (chunk) => chunkTypes.push(chunk.type),
    });

    expect(collected.terminal).toBe("done");
    // Retried — the rejected proxy call must not have satisfied write-evidence.
    expect(streamWithConfigMock).toHaveBeenCalledTimes(2);
    // Discarded via reset_text (fabrication path), not the "state-changing
    // tools already ran" write-guard skip.
    expect(chunkTypes).toContain("reset_text");
    expect(collected.assistantContent).not.toContain("I've saved the file");
    expect(collected.assistantContent).not.toContain("Retry guard skipped automatic retry");
    expect(collected.assistantContent).toBe("That failed — the arguments weren't valid JSON. Let me retry with correct args.");
  });

  it("aborts the stalled attempt's own signal before starting the tool-loop retry (prevents the abandoned provider call from racing a duplicate attempt)", async () => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    upsertAgentConfig({
      id: "agent-loop-abort",
      name: "Loop Abort Agent",
      identity: "helper",
      instructions: "Be helpful.",
      tools: ["web_search"],
      model_config_name: null,
    });
    const thread = createThread("agent-loop-abort");
    const toolArgs = { q: "same query" };

    let firstAttemptSignal: AbortSignal | undefined;
    streamWithConfigMock
      .mockImplementationOnce((_threadId: string, _messages: unknown[], _options: unknown, signal: AbortSignal) => {
        firstAttemptSignal = signal;
        return chunks(
          { type: "tool_call", data: { id: "call-1", name: "web_search", arguments: toolArgs } },
          { type: "tool_call", data: { id: "call-2", name: "web_search", arguments: toolArgs } },
          { type: "tool_call", data: { id: "call-3", name: "web_search", arguments: toolArgs } },
        );
      })
      .mockImplementationOnce((_threadId: string, _messages: unknown[], _options: unknown, _signal: AbortSignal) => {
        // By the time the retry attempt starts, the original (abandoned)
        // attempt's own signal must already be aborted — otherwise its
        // still-running provider call and this new attempt could both
        // execute web_search concurrently.
        expect(firstAttemptSignal?.aborted).toBe(true);
        return chunks({
          type: "done",
          data: {
            message_id: "done-loop-abort",
            usage: { input_tokens: 1, output_tokens: 1, source: "estimate" },
            provider: "openai",
            model_id: "gpt-4o-mini",
            model_config_name: "default",
          },
        });
      });

    const prepared = await prepareThreadRun({
      thread_id: thread.thread_id,
      message: "Search repeatedly",
      context_profile: {
        include_hot: true,
        include_warm: false,
        include_facts: false,
        include_recall: false,
      },
    });

    const collected = await collectStream(prepared.stream);
    expect(collected.terminal).toBe("done");
    expect(streamWithConfigMock).toHaveBeenCalledTimes(2);
    expect(firstAttemptSignal?.aborted).toBe(true);
  });

  // Issues #576 / #577: the output validator (ADR-0037) flags a completed
  // reply as fabricated and auto-retries. Before the fix, the flagged reply
  // and the retry both landed in the persisted/rendered message, glued
  // together with a "↻" separator. The fix discards the flagged reply via
  // a `reset_text` chunk, so only the corrected retry should survive.
  it("discards the flagged reply instead of concatenating it with the retry", async () => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    upsertAgentConfig({
      id: "agent-fabrication-retry",
      name: "Fabrication Retry Agent",
      identity: "helper",
      instructions: "Be helpful.",
      tools: [],
      model_config_name: null,
    });
    const thread = createThread("agent-fabrication-retry");

    streamWithConfigMock
      .mockImplementationOnce(() => chunks(
        { type: "text_delta", data: { delta: "I patched the file to fix the bug." } },
        {
          type: "done",
          data: {
            message_id: "done-fabrication-1",
            usage: { input_tokens: 1, output_tokens: 1, source: "estimate" },
            provider: "openai",
            model_id: "gpt-4o-mini",
            model_config_name: "default",
          },
        },
      ))
      .mockImplementationOnce(() => chunks(
        { type: "text_delta", data: { delta: "Treating this as a proposal since no tool was called: the bug is a missing null check on line 12." } },
        {
          type: "done",
          data: {
            message_id: "done-fabrication-2",
            usage: { input_tokens: 1, output_tokens: 1, source: "estimate" },
            provider: "openai",
            model_id: "gpt-4o-mini",
            model_config_name: "default",
          },
        },
      ));

    const prepared = await prepareThreadRun({
      thread_id: thread.thread_id,
      message: "Did you fix the null-check bug?",
      context_profile: {
        include_hot: true,
        include_warm: false,
        include_facts: false,
        include_recall: false,
      },
    });

    const chunkTypes: string[] = [];
    const collected = await collectStream(prepared.stream, {
      onChunk: (chunk) => chunkTypes.push(chunk.type),
    });

    expect(collected.terminal).toBe("done");
    expect(streamWithConfigMock).toHaveBeenCalledTimes(2);
    // The reset_text chunk is what tells the client/persistence buffers to
    // drop the flagged reply — this is the structural fix for issue #576.
    expect(chunkTypes).toContain("reset_text");
    // Only the retry's own text should survive — the flagged reply is gone,
    // and there is no "↻" glue between two copies.
    expect(collected.assistantContent).not.toContain("I patched the file");
    expect(collected.assistantContent).not.toContain("↻");
    expect(collected.assistantContent).toBe(
      "Treating this as a proposal since no tool was called: the bug is a missing null check on line 12.",
    );
  });

  it.each([
    ["failed", [
      { type: "text_delta", data: { delta: "partial correction" } },
      { type: "error", data: { code: "stream_error", message: "synthetic failure" } },
    ]],
    ["empty", [
      { type: "text_delta", data: { delta: "" } },
      { type: "done", data: {} },
    ]],
    ["interrupted", [
      { type: "text_delta", data: { delta: "partial correction" } },
      { type: "done", data: { aborted: true } },
    ]],
  ] as const)("keeps the original draft when replacement is %s", async (outcome, replacement) => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    const agentId = `replacement-${outcome}`;
    upsertAgentConfig({ id: agentId, name: "Replacement", identity: "helper", instructions: "Be helpful.", tools: [], model_config_name: null });
    const thread = createThread(agentId);
    const draft = "Option A costs 10 units. Option B costs 20 units. I saved the comparison.";
    streamWithConfigMock
      .mockReturnValueOnce(chunks({ type: "text_delta", data: { delta: draft } }, { type: "done", data: {} }))
      .mockReturnValueOnce(chunks(...replacement));
    const prepared = await prepareThreadRun({
      thread_id: thread.thread_id, message: "Compare the options.",
      context_profile: { include_hot: true, include_warm: false, include_facts: false, include_recall: false },
    });
    const events: StreamChunk[] = [];
    const collected = await collectStream(prepared.stream, { onChunk: (chunk) => events.push(chunk) });
    expect(collected.assistantContent).toBe(draft);
    if (outcome === "empty") expect(collected).toMatchObject({ terminal: "error", errorCode: "correction_failed" });
    expect(events.some((event) => event.type === "reset_text")).toBe(false);
    expect(events.filter((event) => event.type === "text_delta")).toHaveLength(1);
  });

  it("provides the whole draft and commits replacement text only after completion", async () => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    upsertAgentConfig({ id: "replacement-complete", name: "Replacement", identity: "helper", instructions: "Be helpful.", tools: [], model_config_name: null });
    const thread = createThread("replacement-complete");
    const draft = `Comparison details: ${"x".repeat(2_100)}\nFinal table row: option B costs 20 units. I saved the comparison.`;
    let completed = false;
    streamWithConfigMock
      .mockReturnValueOnce(chunks({ type: "text_delta", data: { delta: draft } }, { type: "done", data: {} }))
      .mockImplementationOnce(() => ({
        async *[Symbol.asyncIterator]() {
          yield { type: "text_delta", data: { delta: "The complete comparison. " } } as StreamChunk;
          completed = true;
          yield { type: "text_delta", data: { delta: "It was not saved." } } as StreamChunk;
          yield { type: "done", data: {} } as StreamChunk;
        },
      }));
    const prepared = await prepareThreadRun({
      thread_id: thread.thread_id, message: "Compare the options.",
      context_profile: { include_hot: true, include_warm: false, include_facts: false, include_recall: false },
    });
    const events: StreamChunk[] = [];
    const collected = await collectStream(prepared.stream, {
      onChunk: (chunk) => {
        if (chunk.type === "reset_text") expect(completed).toBe(true);
        events.push(chunk);
      },
    });
    expect(JSON.stringify(streamWithConfigMock.mock.calls[1][1])).toContain("Final table row: option B costs 20 units");
    expect(events.slice(-3).map((chunk) => chunk.type)).toEqual(["reset_text", "text_delta", "done"]);
    expect(events.some((chunk) => chunk.type === "status" && chunk.data.label === "Checking answer...")).toBe(true);
    expect(collected.assistantContent).toBe("The complete comparison. It was not saved.");
  });

  it.each(["success", "failure"])("persists the complete comparison across correction and finalization (%s)", async (outcome) => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    const agentId = `persisted-comparison-${outcome}`;
    upsertAgentConfig({ id: agentId, name: "Persistence", identity: "helper", instructions: "Be helpful.", tools: [], model_config_name: null });
    const thread = createThread(agentId);
    const table = "| Option | Cost |\n| --- | --- |\n| A | 10 |\n| B | 20 |\n| C | 30 |\n| D | 40 |\n| E | 50 |";
    const draftText = `${table}\nI saved the comparison.`;
    const repairedText = `${table}\nThe comparison has not been saved.`;
    let release!: () => void;
    let markPending!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const pending = new Promise<void>((resolve) => { markPending = resolve; });
    streamWithConfigMock
      .mockReturnValueOnce(chunks({ type: "text_delta", data: { delta: draftText } }, { type: "done", data: {} }))
      .mockImplementationOnce(() => ({
        async *[Symbol.asyncIterator]() {
          yield { type: "text_delta", data: { delta: table } } as StreamChunk;
          markPending();
          await gate;
          if (outcome === "failure") {
            yield { type: "error", data: { code: "stream_error", message: "synthetic correction failure" } } as StreamChunk;
            return;
          }
          yield { type: "text_delta", data: { delta: "\nThe comparison has not been saved." } } as StreamChunk;
          yield { type: "done", data: {} } as StreamChunk;
        },
      }));
    const prepared = await prepareThreadRun({
      thread_id: thread.thread_id, message: "Compare five options.",
      context_profile: { include_hot: true, include_warm: false, include_facts: false, include_recall: false },
    });
    const draft = createAssistantTranscriptDraft(thread.thread_id);
    const collecting = collectStream(prepared.stream, { onChunk: (chunk) => persistAssistantDraftChunk(draft, chunk) });
    try {
      await pending;
      expect(getMessages(thread.thread_id).find((message) => message.msg_id === draft.msg_id))
        .toMatchObject({ content: draftText, transcript_status: "in_progress" });
      release();
      const collected = await collecting;
      expect(collected.terminal).toBe(outcome === "success" ? "done" : "error");
      persistAssistantMessage(
        thread.thread_id, collected.assistantContent, collected.usedTools, collected.toolEvents,
        null, collected.usage, prepared.context_snapshot, prepared.source_manifest, null, null, undefined,
        { draftMessageId: draft.msg_id, transcriptStatus: outcome === "success" ? "completed" : "failed" },
      );
      const assistants = getMessages(thread.thread_id).filter((message) => message.role === "assistant");
      expect(assistants).toHaveLength(1);
      expect(assistants[0].msg_id).toBe(draft.msg_id);
      expect(assistants[0].content).toContain(table);
      expect(assistants[0].transcript_status).toBe(outcome === "success" ? "completed" : "failed");
      if (outcome === "success") expect(assistants[0].content).toBe(repairedText);
      else {
        expect(assistants[0].content.startsWith(draftText)).toBe(true);
        expect(assistants[0].content).toContain("Output validator flagged");
      }
    } finally {
      release();
      await collecting;
    }
  });

  it("keeps the flagged reply when preparing its replacement fails", async () => {
    upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
    upsertAgentConfig({
      id: "agent-fabrication-prepare-failure",
      name: "Fabrication Prepare Failure Agent",
      identity: "helper",
      instructions: "Be helpful.",
      tools: [],
      model_config_name: null,
    });
    const thread = createThread("agent-fabrication-prepare-failure");

    streamWithConfigMock.mockImplementationOnce(() => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "text_delta", data: { delta: "I patched the file to fix the bug." } } as StreamChunk;
        deleteModelConfig("default");
        yield {
          type: "done",
          data: {
            message_id: "done-fabrication-prepare-failure",
            usage: { input_tokens: 1, output_tokens: 1, source: "estimate" },
            provider: "openai",
            model_id: "gpt-4o-mini",
            model_config_name: "default",
          },
        } as StreamChunk;
      },
    }));

    const prepared = await prepareThreadRun({
      thread_id: thread.thread_id,
      message: "Did you fix the null-check bug?",
      context_profile: {
        include_hot: true,
        include_warm: false,
        include_facts: false,
        include_recall: false,
      },
    });

    const chunkTypes: string[] = [];
    const collected = await collectStream(prepared.stream, {
      onChunk: (chunk) => chunkTypes.push(chunk.type),
    });

    expect(collected.terminal).toBe("error");
    expect(chunkTypes).not.toContain("reset_text");
    expect(chunkTypes).toContain("text_delta");
    expect(collected.assistantContent).toBe("I patched the file to fix the bug.");
  });

  describe("workflow step contract auto-retry", () => {
    const done = (id: string): StreamChunk => ({
      type: "done",
      data: { message_id: id, usage: { input_tokens: 1, output_tokens: 1, source: "estimate" }, provider: "openai", model_id: "gpt-4o-mini", model_config_name: "default" },
    });
    const step = (status: string, evidence?: string) => ({
      id: "run-tests", label: "Run tests", input: "Diff", output: "Results", validation: "Run the suite", status,
      ...(evidence ? { validation_evidence: evidence } : {}),
    });
    const rejectedTurn = (n: number) => chunks(
      { type: "tool_call", data: { id: `wf-${n}`, name: "workflow_progress", arguments: { workflow_id: "release_check", items: [step("done")] } } },
      { type: "tool_result", data: { id: `wf-${n}`, name: "workflow_progress", result: JSON.stringify({ ok: false, workflow_id: "release_check", error: "Every completed workflow item requires observed validation_evidence." }) } },
      { type: "text_delta", data: { delta: `Turn ${n}.` } },
      done(`done-wf-${n}`),
    );
    const setup = async (agentId: string) => {
      upsertModelConfig("default", "openai", "gpt-4o-mini", { api_key: "sk-test" }, true);
      upsertAgentConfig({ id: agentId, name: "Workflow Agent", identity: "helper", instructions: "Be helpful.", tools: ["workflow_progress"], model_config_name: null });
      const thread = createThread(agentId);
      return prepareThreadRun({
        thread_id: thread.thread_id,
        message: "Check the release",
        context_profile: { include_hot: true, include_warm: false, include_facts: false, include_recall: false },
      });
    };
    const lastUserText = (callIndex: number) => {
      const messages = streamWithConfigMock.mock.calls[callIndex][1] as Array<{ role?: string; content?: unknown }>;
      return JSON.stringify(messages[messages.length - 1]);
    };

    it("retries a step whose update was rejected and stops once the contract is met", async () => {
      streamWithConfigMock
        .mockImplementationOnce(() => rejectedTurn(1))
        .mockImplementationOnce(() => chunks(
          { type: "tool_call", data: { id: "wf-2", name: "workflow_progress", arguments: { workflow_id: "release_check", items: [step("done", "npm test: 120 passed")] } } },
          { type: "tool_result", data: { id: "wf-2", name: "workflow_progress", result: JSON.stringify({ ok: true, workflow_id: "release_check", state: { phase: null, summary: "", error: null, checklist: [step("done", "npm test: 120 passed")] } }) } },
          { type: "text_delta", data: { delta: "Verified." } },
          done("done-wf-2"),
        ));

      const collected = await collectStream((await setup("agent-workflow-retry")).stream);

      expect(collected.terminal).toBe("done");
      expect(streamWithConfigMock).toHaveBeenCalledTimes(2);
      expect(lastUserText(1)).toContain("attempt 2 of 3");
      expect(lastUserText(1)).toContain("Run tests");
      expect(collected.assistantContent).toContain("Turn 1.");
      expect(collected.assistantContent).toContain("Verified.");
    });

    it("does not attribute a continuation-only citation audit to the combined answer", async () => {
      streamWithConfigMock
        .mockImplementationOnce(() => rejectedTurn(1))
        .mockImplementationOnce(() => chunks(
          { type: "tool_call", data: { id: "wf-2", name: "workflow_progress", arguments: { workflow_id: "release_check", items: [step("done", "tests passed")] } } },
          { type: "tool_result", data: { id: "wf-2", name: "workflow_progress", result: JSON.stringify({ ok: true, workflow_id: "release_check", state: { phase: null, summary: "", error: null, checklist: [step("done", "tests passed")] } }) } },
          { type: "text_delta", data: { delta: "Verified." } },
          done("done-wf-2"),
        ));
      const prepared = await setup("workflow-unified-audit");
      upsertAgentConfig({
        id: "workflow-unified-audit", name: "Workflow Agent", identity: "helper", instructions: "Be helpful.", tools: ["workflow_progress"], model_config_name: null,
        anti_hallucination_mode: "model", anti_hallucination_model_config: "default", citation_strictness: "informational",
      });
      const classifier = vi.spyOn(stallClassifier, "classifyStall").mockResolvedValue({
        stalled: false, reason: "", citations: { checker_model: "default", claims: [], unverified_links: [] },
      });
      try {
        const collected = await collectStream(prepared.stream);
        expect(classifier).toHaveBeenCalledTimes(2);
        expect(collected.assistantContent).toContain("Turn 1.");
        expect(collected.assistantContent).toContain("Verified.");
        expect(collected.citationAudit).toBeUndefined();
        expect(collected.actionCheckAccepted).toBe(false);
      } finally {
        classifier.mockRestore();
      }
    });

    it("gives up after three attempts and tells the user the step still fails", async () => {
      streamWithConfigMock
        .mockImplementationOnce(() => rejectedTurn(1))
        .mockImplementationOnce(() => rejectedTurn(2))
        .mockImplementationOnce(() => rejectedTurn(3))
        .mockImplementationOnce(() => rejectedTurn(4));

      const collected = await collectStream((await setup("agent-workflow-retry-exhausted")).stream);

      expect(collected.terminal).toBe("done");
      expect(streamWithConfigMock).toHaveBeenCalledTimes(3);
      expect(lastUserText(2)).toContain("attempt 3 of 3");
      expect(collected.assistantContent).toContain("still failing the step contract after automatic retries");
    });
  });
});
