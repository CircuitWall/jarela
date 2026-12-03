// Shared drain loop for agent stream consumers: accumulates text, records tool
// events, and surfaces the terminal state.

import type { StreamChunk } from "@/lib/agents/base";
import type { AbortActor } from "@/lib/agents/abort-reason";
import type { RouteDecisionMetadata } from "@/api/types";
import type { PersistedToolEvent } from "@/lib/stores/threads";
import type { AssistantUsageSnapshot } from "@/lib/agents/run-thread";
import { ToolOutcomes } from "./tool-outcomes";
import { errorMessage } from "@/lib/utils/error";
import type { CitationVerdict, SourceManifestEntry } from "@/lib/agents/citation-checker";

export interface CollectedRun {
  assistantContent: string;
  usedTools: string[];
  toolEvents: PersistedToolEvent[];
  terminal: "done" | "error";
  errorMessage?: string;
  // Terminal `error` fields for the `run_error` marker row (ADR-0069).
  errorCode?: string;
  errorCredentialId?: string;
  errorProvider?: string;
  // Cancelled rather than failed, so persistence adds a cancel footer.
  aborted?: boolean;
  // From the terminal error chunk's abort_actor/abort_reason.
  abortActor?: AbortActor;
  abortReason?: string;
  // ADR-0041 usage snapshot from `done`; undefined without a usage report.
  usage?: AssistantUsageSnapshot;
  routeDecision?: RouteDecisionMetadata | null;
  actionCheckAccepted?: boolean;
  citationAudit?: { verdict: CitationVerdict; sources: SourceManifestEntry[] };
}

export interface CollectStreamOptions {
  // Called before each chunk is interpreted (live broadcast); throwing ends with "error".
  onChunk?: (chunk: StreamChunk) => void;
}

/** Drain an async stream of `StreamChunk` into a single `CollectedRun`. */
export async function collectStream(
  stream: AsyncIterable<StreamChunk>,
  opts: CollectStreamOptions = {},
): Promise<CollectedRun> {
  const result: CollectedRun = {
    assistantContent: "",
    usedTools: [],
    toolEvents: [],
    terminal: "done",
  };

  const toolOutcomes = new ToolOutcomes();
  const finalizeUsedTools = () => {
    result.usedTools = toolOutcomes.successfulNames();
  };

  try {
    for await (const chunk of stream) {
      opts.onChunk?.(chunk);
      toolOutcomes.observe(chunk);
      switch (chunk.type) {
        case "text_delta": {
          result.assistantContent += (chunk.data.delta as string) ?? "";
          break;
        }
        case "reset_text": {
          // ADR-0037 replacement retry: only the retry's text is persisted.
          result.assistantContent = "";
          break;
        }
        case "tool_call": {
          const d = chunk.data as { id?: string; name?: string; arguments?: unknown };
          const id = d.id ?? `call-${result.toolEvents.length}`;
          result.toolEvents.push({ id, phase: "call", name: d.name ?? "", payload: d.arguments });
          break;
        }
        case "tool_result": {
          const d = chunk.data as { id?: string; name?: string; result?: unknown };
          const id = d.id ?? `result-${result.toolEvents.length}`;
          result.toolEvents.push({ id, phase: "result", name: d.name ?? "", payload: d.result });
          break;
        }
        case "error": {
          result.terminal = "error";
          const data = chunk.data as {
            message?: unknown;
            code?: unknown;
            credential_id?: unknown;
            provider?: unknown;
            abort_actor?: unknown;
            abort_reason?: unknown;
          };
          const msg = data?.message;
          if (typeof msg === "string") result.errorMessage = msg;
          if (typeof data?.code === "string") result.errorCode = data.code;
          if (typeof data?.credential_id === "string") result.errorCredentialId = data.credential_id;
          if (typeof data?.provider === "string") result.errorProvider = data.provider;
          if (data?.code === "aborted") {
            result.aborted = true;
            if (data.abort_actor === "user" || data.abort_actor === "system") {
              result.abortActor = data.abort_actor;
            }
            if (typeof data.abort_reason === "string") result.abortReason = data.abort_reason;
          }
          finalizeUsedTools();
          return result;
        }
        case "done": {
          const d = chunk.data as {
            usage?: {
              input_tokens?: number;
              output_tokens?: number;
              cache_creation_input_tokens?: number;
              cache_read_input_tokens?: number;
              thinking_tokens?: number;
              source?: string;
            };
            provider?: string;
            model_id?: string;
            model_config_name?: string | null;
            route_decision?: RouteDecisionMetadata | null;
            action_check_accepted?: boolean;
            citation_audit?: CollectedRun["citationAudit"];
          };
          if (d?.usage && d.provider && d.model_id && d.usage.source === "provider") {
            result.usage = {
              input_tokens: d.usage.input_tokens ?? 0,
              output_tokens: d.usage.output_tokens ?? 0,
              cache_creation_input_tokens: d.usage.cache_creation_input_tokens ?? 0,
              cache_read_input_tokens: d.usage.cache_read_input_tokens ?? 0,
              thinking_tokens: d.usage.thinking_tokens,
              provider: d.provider,
              model_id: d.model_id,
              model_config_name: d.model_config_name ?? null,
            };
          }
          result.routeDecision = d.route_decision ?? null;
          result.actionCheckAccepted = d.action_check_accepted === true;
          result.citationAudit = d.citation_audit;
          finalizeUsedTools();
          return result;
        }
        // thinking_delta and unknown types are pass-through (already
        // forwarded to onChunk above).
      }
    }
  } catch (err) {
    result.terminal = "error";
    const name = err instanceof Error ? err.name : "";
    const msg = errorMessage(err);
    result.errorMessage = msg;
    if (name === "AbortError" || /aborted/i.test(msg)) result.aborted = true;
  }

  finalizeUsedTools();
  return result;
}
