// The prompt's user turn, assembled in exactly one place (ADR-0126): three
// assembly paths once let a run reach the model with no user content.
// Invariants:
//   1. The message list ends with a user turn carrying the current request.
//   2. A list without non-empty user text is a hard error, never a provider call.

import type { ContentPart } from "@/lib/tools/runtime/types";

export interface PromptTurn {
  role: "user" | "assistant";
  content: string | ContentPart[];
}

export class EmptyPromptError extends Error {
  readonly code = "empty_turn";
  constructor(message: string) {
    super(message);
    this.name = "EmptyPromptError";
  }
}

export interface AssemblePromptInput {
  /** History as the window resolved it; ignored when `includeHot` is false. */
  hotHistory: readonly PromptTurn[];
  /** False when the turn's profile asks for no thread history. */
  includeHot: boolean;
  /** This turn's user content (already spilled to refs when it had attachments). */
  currentContent: string | ContentPart[];
  /** Retry-only nudge: visible to the model for this attempt, never persisted. */
  extraUserContext?: string | ContentPart[];
}

export interface AssembledPrompt {
  messages: PromptTurn[];
  /** Index of the user turn carrying this request; retry nudges may follow it. */
  currentTurnIndex: number;
  /** Where the current request entered the prompt. */
  currentTurnSource: "history" | "injected" | "profile";
  /** True when history was requested but did not carry the current turn. */
  recoveredFromEmptyWindow: boolean;
}

function sameContent(a: string | ContentPart[], b: string | ContentPart[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function hasNonTextContent(content: string | ContentPart[]): boolean {
  return typeof content !== "string" && content.some((part) => part.type !== "text");
}

/** Text of a message, ignoring non-text parts (images carry no instructions). */
export function promptTurnText(content: string | ContentPart[]): string {
  if (typeof content === "string") return content;
  return content
    .filter((part): part is Extract<ContentPart, { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

export function assemblePromptMessages(input: AssemblePromptInput): AssembledPrompt {
  const history = input.includeHot ? [...input.hotHistory] : [];
  const currentText = promptTurnText(input.currentContent);
  const tail = history[history.length - 1];
  // Compare media turns by their parts too. A text-only comparison cannot see
  // an image-only turn and would inject the same current turn twice.
  const sameText = currentText.trim() !== ""
    && tail?.role === "user"
    && promptTurnText(tail.content).trim() === currentText.trim();
  const sameParts = typeof input.currentContent !== "string"
    && tail?.role === "user"
    && sameContent(tail.content, input.currentContent);
  // Text alone is enough for a text-only turn. A media turn must compare the
  // full parts, or a same-text older turn would suppress the new attachment.
  const alreadyPresent = hasNonTextContent(input.currentContent) ? sameParts : sameText;

  let currentTurnIndex: number;
  let currentTurnSource: AssembledPrompt["currentTurnSource"];
  if (alreadyPresent) {
    currentTurnIndex = history.length - 1;
    currentTurnSource = "history";
  } else {
    history.push({ role: "user", content: input.currentContent });
    currentTurnIndex = history.length - 1;
    currentTurnSource = input.includeHot ? "injected" : "profile";
  }
  if (input.extraUserContext !== undefined) {
    history.push({ role: "user", content: input.extraUserContext });
  }

  const hasUserContent = history.some(
    (message) => message.role === "user"
      && (promptTurnText(message.content).trim() !== "" || hasNonTextContent(message.content)),
  );
  if (!hasUserContent) {
    throw new EmptyPromptError(
      "This turn has no user content to answer: the request message is empty and no stored user message could be recovered.",
    );
  }

  return {
    messages: history,
    currentTurnIndex,
    currentTurnSource,
    recoveredFromEmptyWindow: input.includeHot && currentTurnSource === "injected",
  };
}
