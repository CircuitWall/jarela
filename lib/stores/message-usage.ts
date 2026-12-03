import { queryAll, queryOne, runSql } from "./sql";

export interface MessageUsageInput {
  message_id: string;
  thread_id: string;
  agent_id: string;
  agent_name: string;
  provider: string;
  model_id: string;
  model_config_name: string | null;
  input_tokens: number;
  output_tokens: number;
  input_rate_usd_per_mtok: number | null;
  output_rate_usd_per_mtok: number | null;
  cost_usd: number;
  tier_usage?: TierUsage | null;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  thinking_tokens?: number | null;
}

const TIER_COLUMNS = [
  "hot_tokens", "warm_tokens", "facts_tokens", "overhead_tokens",
  "hot_budget_tokens", "warm_budget_tokens", "facts_budget_tokens", "context_window_tokens",
] as const;

export type TierUsage = Record<(typeof TIER_COLUMNS)[number], number>;

export interface MessageUsageRow
  extends Omit<MessageUsageInput, "tier_usage" | "cache_creation_input_tokens" | "cache_read_input_tokens">,
    Record<keyof TierUsage, number | null> {
  created_at: string;
  cache_creation_input_tokens: number | null;
  cache_read_input_tokens: number | null;
  thinking_tokens: number | null;
}

export function recordMessageUsage(input: MessageUsageInput): void {
  const t = input.tier_usage ?? null;
  runSql(
    `INSERT OR IGNORE INTO message_usage (
       message_id, thread_id, agent_id, agent_name, provider, model_id,
       model_config_name, input_tokens, output_tokens,
       input_rate_usd_per_mtok, output_rate_usd_per_mtok, cost_usd, created_at,
       hot_tokens, warm_tokens, facts_tokens, overhead_tokens,
       hot_budget_tokens, warm_budget_tokens, facts_budget_tokens, context_window_tokens,
       cache_creation_input_tokens, cache_read_input_tokens, thinking_tokens
     ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    input.message_id, input.thread_id, input.agent_id, input.agent_name, input.provider, input.model_id,
    input.model_config_name, input.input_tokens, input.output_tokens,
    input.input_rate_usd_per_mtok, input.output_rate_usd_per_mtok, input.cost_usd, new Date().toISOString(),
    ...TIER_COLUMNS.map((column) => t?.[column] ?? null),
    input.cache_creation_input_tokens ?? null,
    input.cache_read_input_tokens ?? null,
    input.thinking_tokens ?? null,
  );
}

export function getMessageUsageByIds(messageIds: readonly string[]): Map<string, MessageUsageRow> {
  if (messageIds.length === 0) return new Map();
  const placeholders = messageIds.map(() => "?").join(",");
  const rows = queryAll<MessageUsageRow>(`SELECT * FROM message_usage WHERE message_id IN (${placeholders})`, ...messageIds);
  return new Map(rows.map((row) => [row.message_id, row]));
}

export function getLatestMessageUsageForThread(threadId: string): MessageUsageRow | null {
  return queryOne<MessageUsageRow>("SELECT * FROM message_usage WHERE thread_id=? ORDER BY created_at DESC LIMIT 1", threadId);
}
