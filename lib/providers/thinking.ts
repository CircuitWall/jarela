/**
 * Request params that turn a default-thinking model's reasoning down. `off`
 * is true only when the provider can disable it outright; OpenAI reasoning
 * models can only be lowered, so they still reason a little. Null when the
 * model has no known control, so nothing is sent.
 */
export function thinkingReductionParams(
  provider: string,
  modelId: string,
): { params: Record<string, unknown>; off: boolean } | null {
  const p = provider.toLowerCase();
  if (p === "deepseek" && /^deepseek-(?:v4|flash)/i.test(modelId)) {
    return { params: { thinking: { type: "disabled" } }, off: true };
  }
  // "low" is accepted by every OpenAI reasoning model; "minimal" is not on newer gpt-5 releases.
  if (p === "openai" && /^(gpt-5|o[134](?:-|$))/i.test(modelId)) return { params: { reasoning_effort: "low" }, off: false };
  return null;
}
