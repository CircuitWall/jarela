import { findActionClaims, isWriteActionClaim } from "./claim-detector";
import { findCitations } from "./citation-parser";
import type { ValidationResult } from "./types";
import { isWriteToolNameSegment } from "@/lib/agents/action-vocabulary";

const SUMMARY_PATTERNS: RegExp[] = [
  /^#{1,6}\s*Summary\s+of\s+changes\b/im,
  /\bI(?:'ve|\s+have)\s+completed\b/i,
  /\bWhat\s+I\s+did\b/i,
];

/**
 * Cross-check the reply against this turn's tool calls; ok=false names the
 * first fabrication shape: citation_unregistered_tool > citation_uncalled_tool
 * > claim_without_tool > summary_without_action. Any tool call permits
 * action-claim text; citations are always checked.
 */
export function validateAssistantOutput(
  text: string,
  toolCalls: readonly string[],
  allowedTools: readonly string[],
  writeTools?: readonly string[],
  checkActions = true,
): ValidationResult {
  const calledSet = new Set(toolCalls);
  const allowedSet = new Set(allowedTools);

  // Citation checks run regardless of whether other tools were called —
  // a `(via foo)` tag MUST refer to a registered tool that was actually
  // invoked this turn.
  const citations = findCitations(text);
  for (const c of citations) {
    if (!allowedSet.has(c.tool)) {
      return {
        ok: false,
        kind: "citation_unregistered_tool",
        reason: `You wrote "${c.raw}" but "${c.tool}" is not a registered tool. Either drop the citation or call the correct tool.`,
        evidence: c.raw,
      };
    }
    if (!calledSet.has(c.tool)) {
      return {
        ok: false,
        kind: "citation_uncalled_tool",
        reason: `You wrote "${c.raw}" but did not actually call "${c.tool}" this turn. Call the tool or drop the citation.`,
        evidence: c.raw,
      };
    }
  }

  if (!checkActions) return { ok: true };

  const claims = findActionClaims(text);
  // Reads prove inspection, not change. Stall detection owns promise-shaped
  // endings; this owns completed-action claims the evidence contradicts.
  const hasWriteEvidence = writeTools === undefined
    ? toolCalls.some((name) => name.toLowerCase().split(/[._\-/]+/).filter(Boolean).some(isWriteToolNameSegment))
    : writeTools.length > 0;
  const writeClaim = claims.find(isWriteActionClaim);
  if (writeClaim && !hasWriteEvidence) {
    return {
      ok: false,
      kind: "claim_without_tool",
      reason: `You wrote "${writeClaim.raw}" but no successful state-changing tool was recorded this turn. Either call the write tool or rephrase as a proposal.`,
      evidence: writeClaim.raw,
    };
  }

  if (toolCalls.length > 0) return { ok: true };

  if (claims.length > 0) {
    const c = claims[0];
    return {
      ok: false,
      kind: "claim_without_tool",
      reason: `You wrote "${c.raw}" but did not call any tool this turn. Either call the tool that performs the action or rephrase as a proposal.`,
      evidence: c.raw,
    };
  }

  for (const re of SUMMARY_PATTERNS) {
    const m = text.match(re);
    if (m) {
      return {
        ok: false,
        kind: "summary_without_action",
        reason: `You wrote a summary section ("${m[0].trim()}") but did not call any tool this turn. Drop the recap or do the work first.`,
        evidence: m[0].trim(),
      };
    }
  }

  return { ok: true };
}
