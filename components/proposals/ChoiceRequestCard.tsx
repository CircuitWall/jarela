"use client";

import { InlineMessage } from "@/components/ui/InlineMessage";
import { Button } from "@/components/ui/Button";
import { Check, X } from "lucide-react";
import { choiceResponseSchema, type ChoiceProposal } from "@/lib/proposals/choice";
import { ChoiceFields, type ChoiceResponse } from "./ChoiceFields";

// The shared "ask the user" answer form: the same fields and Submit/Dismiss
// controls for agent `ask_choice` proposals and UI-owned questions.
export function ChoiceRequestCard({
  proposal,
  response,
  onChange,
  busy,
  error,
  submitLabel = "Submit response",
  dismissLabel = "Dismiss",
  onSubmit,
  onDismiss,
}: {
  proposal: ChoiceProposal;
  response: ChoiceResponse;
  onChange: (response: ChoiceResponse) => void;
  busy: boolean;
  error?: string | null;
  submitLabel?: string;
  dismissLabel?: string;
  onSubmit: () => void;
  onDismiss: () => void;
}) {
  const valid = choiceResponseSchema(proposal).safeParse(response).success;
  return (
    <>
      <ChoiceFields
        proposal={proposal}
        response={response}
        onChange={onChange}
        disabled={busy}
      />
      {error && <InlineMessage tone="error">{error}</InlineMessage>}
      <div className="flex gap-1.5 justify-end">
        <Button variant="secondary" size="xs" onClick={onDismiss} disabled={busy}>
          <X size={11} /> {dismissLabel}
        </Button>
        <Button variant="success" size="xs" onClick={onSubmit} disabled={busy || !valid}>
          <Check size={11} /> {busy ? "Submitting…" : submitLabel}
        </Button>
      </div>
    </>
  );
}
