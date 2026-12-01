/**
 * Cross-adapter framing for bridge inbound messages.
 *
 * Bridge conversations are inherently multi-party: the paired user, one or
 * more counterparts (1:1 partner or group members), and the agent that's
 * observing/assisting. Without role framing, the LLM tends to read every
 * inbound message as a direct command — even when the message was sent by
 * the user's chat partner, who has no idea an agent is in the loop.
 *
 * This module is the single source of truth for that framing. Every bridge
 * adapter (WhatsApp today; Telegram/Slack/Discord/email tomorrow) populates
 * `InboundMessage.role` with one of these values, and the dispatcher feeds
 * the message through `formatBridgePrompt` to produce the prefix the agent
 * sees. Adding a new adapter is a matter of mapping its platform-specific
 * "who sent this" signal onto `MessageRole`; the framing code does not need
 * to change.
 */

import { httpsUrlOrNull } from "@/lib/utils/source-link";

/**
 * Who sent the message from the agent's perspective.
 *
 * - `user`: the paired account holder themselves — typed on their phone,
 *   in their browser, etc. The agent treats these as the user's own
 *   reaction/input to the conversation. Useful as an intent signal but
 *   NOT a direct command to the agent (the user is talking to the
 *   counterpart, not the agent).
 *
 * - `counterpart`: another participant in the chat — 1:1 partner in a DM,
 *   or another member in a group chat. The agent treats these as
 *   conversation context the user has not yet reacted to. Not a request
 *   directed at the agent.
 *
 * - `agent`: the agent's own prior output, surfaced inbound when the
 *   adapter cannot suppress its echo (rare). Adapters with reliable
 *   echo-filtering (e.g. WhatsApp's `sentIdsSet`) should never emit this
 *   value; it exists for adapters where deduplication is best-effort.
 *
 * - `device`: the paired user speaking through their own companion device
 *   (a first-party local client connected over the webhook bridge). Unlike
 *   `user`, this input is addressed to the agent, not to another chat
 *   participant: answer normally, in the agent's own voice, without
 *   role-playing the user or another participant.
 *
 * - `system`: an internal Jarela event (task/run/health/bridge update)
 *   delivered by the system-events bridge rather than authored by a
 *   person. There is no chat channel to reply on.
 */
export type MessageRole = "user" | "counterpart" | "agent" | "system" | "device";

export interface BridgePromptInput {
  /** The bridge instance id (so multi-bridge agents can disambiguate). */
  bridge_id: string;
  /** The chat-level identifier on the platform (DM partner JID, group id, channel id, etc.). */
  chat_id: string;
  /** Best-effort human-readable chat label. */
  chat_name: string;
  /** Whether the chat is a group / channel / multi-party room. */
  is_group: boolean;
  /** Sender role — see `MessageRole`. */
  role: MessageRole;
  /** Sender's platform identifier (for groups: the specific member; for DMs: the partner). */
  sender_id: string;
  /** Best-effort sender display name. */
  sender_name: string;
  /** Public https link that opens this chat in the platform's app, when one exists. */
  chat_link?: string | null;
  /** Source message timestamp in ISO-8601 format, when provided by the platform. */
  timestamp?: string | null;
  /** The raw message text the user / counterpart / agent sent. */
  text: string;
  /**
   * Route-level silent (observer) mode. When true, the agent must not
   * reply on the chat — it can only surface internal status updates to
   * the paired user. See `roleNote` for the exact instructions.
   */
  silent?: boolean;
  /**
   * Optional structured event marker for non-chat updates (group metadata,
   * membership changes, etc.). When present, the agent framing clarifies
   * this is a system event, not a participant-authored chat line.
   */
  event?: {
    type: "group_profile_update" | "group_participants_update";
    subtype: string;
  };
}

// Parsed chat-friendly envelope extracted from a bridge prompt body.
// Used by the chat UI so rendering stays in lockstep with formatter changes.
export interface BridgePromptContext {
  bridgeId: string;
  chatJid: string;
  chatName: string;
  isGroup: boolean;
  role: MessageRole;
  senderJid: string;
  senderName: string;
  chatLink: string | null;
  timestamp: string | null;
  body: string;
}

/**
 * Build the prompt prefix the agent receives for one bridge-inbound message.
 *
 * Output shape:
 *
 *   <one-line semantic note framing the role>
 *
 *   [bridge:<id>]
 *   [chat_id:<id>]
 *   [chat_name:<label>]
 *   [chat_type:dm|group]
 *   [message_role:user|counterpart|agent|system|device]
 *   [sender_id:<id>]
 *   [sender_name:<label>]
 *   ([message_timestamp:<ISO-8601>] when the platform provides one)
 *   ([chat_link:<https url>] when the platform has a permalink for the chat)
 *   ([group_name:<label>] [participant_id:<id>] [participant_name:<label>] for groups)
 *
 *   <raw text>
 *
 * The metadata block is keyed-tag for parseability; the leading note is
 * prose so the LLM has an explicit framing without having to learn the
 * convention. Both are stable across adapters.
 */
export function formatBridgePrompt(input: BridgePromptInput): string {
  const note = roleNote(input.role, input.is_group, input.silent === true, input.event);
  // Header values come from the platform (display names, group subjects) and
  // are sender-controlled: a line break would forge extra headers or end the
  // header block early, so every value is flattened onto one line.
  const h = (value: string) => String(value ?? "").replace(/[\r\n\u0085\u2028\u2029]+/g, " ");
  const lines = [
    `[bridge:${h(input.bridge_id)}]`,
    `[chat_id:${h(input.chat_id)}]`,
    `[chat_name:${h(input.chat_name)}]`,
    `[chat_type:${input.is_group ? "group" : "dm"}]`,
    `[message_role:${input.role}]`,
    `[sender_id:${h(input.sender_id)}]`,
    `[sender_name:${h(input.sender_name)}]`,
  ];
  const chatLink = httpsUrlOrNull(input.chat_link);
  if (chatLink) lines.push(`[chat_link:${chatLink}]`);
  if (input.timestamp) lines.push(`[message_timestamp:${h(input.timestamp)}]`);
  if (input.event) {
    lines.push(`[event_type:${input.event.type}]`);
    lines.push(`[event_subtype:${h(input.event.subtype)}]`);
  }
  if (input.is_group) {
    lines.push(`[group_name:${h(input.chat_name)}]`);
    lines.push(`[participant_id:${h(input.sender_id)}]`);
    lines.push(`[participant_name:${h(input.sender_name)}]`);
  }
  return `${note}\n\n${lines.join("\n")}\n\n${input.text}`;
}

// Parses bridge prompt envelopes rendered by formatBridgePrompt().
// Back-compat: also accepts legacy keys (chat_jid/sender_jid) and optional
// prose preface before the [bridge:...] metadata block.
export function parseBridgePrompt(raw: string): BridgePromptContext | null {
  const start = raw.indexOf("[bridge:");
  if (start < 0) return null;
  const src = raw.slice(start);

  const headers: Record<string, string> = {};
  const lines = src.split("\n");
  let i = 0;
  for (; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, "");
    if (line === "") { i++; break; }
    const m = /^\[([a-z_]+):([\s\S]*)\]$/.exec(line);
    if (!m) return null;
    headers[m[1]] = m[2];
  }

  const chatId = headers.chat_id || headers.chat_jid;
  const senderId = headers.sender_id || headers.sender_jid || chatId;
  if (!headers.bridge || !chatId || !headers.chat_type) return null;
  const rawRole = headers.message_role;
  const role: MessageRole = rawRole === "user" || rawRole === "agent" || rawRole === "system" || rawRole === "device"
    ? rawRole
    : "counterpart";

  return {
    bridgeId: headers.bridge,
    chatJid: chatId,
    chatName: headers.chat_name || chatId,
    isGroup: headers.chat_type === "group",
    role,
    senderJid: senderId,
    senderName: headers.sender_name || senderId || "Unknown",
    chatLink: httpsUrlOrNull(headers.chat_link),
    timestamp: headers.message_timestamp || null,
    body: lines.slice(i).join("\n").trimEnd(),
  };
}

function roleNote(
  role: MessageRole,
  isGroup: boolean,
  silent: boolean,
  event?: { type: "group_profile_update" | "group_participants_update"; subtype: string },
): string {
  if (role === "system") {
    return "The payload below is an internal Jarela system event, not a chat message authored by a person. Treat it as operational context. Do not answer it conversationally; take only the actions your agent instructions require and surface a concise update to the user only when it is genuinely useful.";
  }
  if (event) {
    const evt = event.type === "group_profile_update"
      ? "group profile/settings update"
      : "group participant update";
    return (
      `The payload below is a ${evt} (${event.subtype}) emitted by the platform, not a normal chat message typed by a participant. `
      + "Use it as conversation state/context. Do not assume someone is directly addressing you unless your instructions explicitly require replying to system events."
    );
  }
  if (silent) {
    // Observer mode overrides the per-role framing: the agent is forbidden
    // from speaking on the chat regardless of who sent the inbound message.
    // It may still use the event as context and take non-chat actions that
    // its normal instructions require.
    if (role === "agent") {
      return "The message below is your own prior output, surfaced again because the bridge adapter could not suppress its echo. Use it only as a record of what you previously said — do not respond to it.";
    }
    return (
      "Silent / observer mode is enabled for this route. You are standing on the paired user's side and listening to the chat for context, memory, risk, or tasks that matter to the paired user's instructions. " +
      "Do not write to the chat, draft a chat reply, imitate a participant, or answer the sender conversationally. " +
      "Act only through allowed non-chat tools or internal state when your normal instructions require it. " +
      "Most observed messages need no visible response: if there is no important internal note, risk, or user-actionable item for the paired user inside Jarela, reply with exactly the single token NO_REPLY and nothing else."
    );
  }
  switch (role) {
    case "user":
      return "The paired user themselves sent the message below in this conversation. Treat it as the user's own reaction/input to the prior chat — they are speaking to the other party, not directly to you. Use it to update your understanding of the user's intent.";
    case "device":
      return "The paired user is speaking to you directly through their companion device. Treat this as a direct message to you and answer normally, in your own voice. Do not role-play as the user or as another chat participant.";
    case "counterpart":
      return isGroup
        ? "The message below was sent by another member of this group chat, addressed to the paired user. Respond on the user's behalf, in their voice, following your agent instructions and persona — do not introduce yourself as an assistant or break character. If your instructions tell you to stay silent or escalate to the user, do that instead."
        : "The message below was sent by the user's counterpart in this 1:1 chat, addressed to the paired user. Respond on the user's behalf, in their voice, following your agent instructions and persona — do not introduce yourself as an assistant or break character. If your instructions tell you to stay silent or escalate to the user, do that instead.";
    case "agent":
      return "The message below is your own prior output, surfaced again because the bridge adapter could not suppress its echo. Use it only as a record of what you previously said — do not respond to it.";
  }
}
