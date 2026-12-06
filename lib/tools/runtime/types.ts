import type { StructuredToolInterface } from "@langchain/core/tools";

export type ToolDef = StructuredToolInterface;

// ADR-0065
export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image"; media_type: string; data: string; detail?: "low" | "high" | "auto" }
  | {
      type: "image_ref";
      media_type: string;
      name: string;
      /** Small display-only derivative; the model reads the canonical `name`. */
      thumbnail_name?: string;
      path?: string;
      filename?: string;
      sha256?: string;
      width?: number;
      height?: number;
      size?: number;
      /** Provider hint applied by the adapter, not persisted as a user choice. */
      detail?: "low" | "high" | "auto";
    }
  | { type: "file"; name: string; media_type: string; data: string }
  | {
      type: "file_ref";
      media_type: string;
      name: string;
      filename: string;
  path?: string;
      sha256?: string;
      size?: number;
    };

export type MessageContent = string | ContentPart[];

export type ToolParamSchema = {
  type: "object";
  properties: Record<string, unknown>;
  required: string[];
  [k: string]: unknown;
};

export interface ToolContext {
  thread_id?: string;
  workspace?: { root: string; scoped: boolean };
  await_tool_settlement?: boolean;
  tool_credentials?: Readonly<Record<string, string>>;
  signal_continuation?: boolean;
  tool_result_max_bytes?: number;
  tool_permission_map?: readonly Record<string, unknown>[];
  delegation_depth?: number;
  delegation_ancestors?: readonly string[];
  signal?: AbortSignal;
}

export type OpenAITool = {
  type: "function";
  function: { name: string; description: string; parameters: ToolParamSchema };
};

export interface ToolCallRef {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  provider_meta?: Record<string, unknown>;
}

export interface InvokeMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ContentPart[];
  tool_call_id?: string;
  tool_calls?: ToolCallRef[];
  reasoning_content?: string;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  provider_meta?: Record<string, unknown>;
}

export interface InvokeResult {
  text: string | null;
  tool_calls: ToolCall[];
  stop_reason: "stop" | "tool_use" | "length";
}
