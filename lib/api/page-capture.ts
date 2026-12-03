import { z } from "zod";
import { isLoopbackRequest } from "@/lib/auth/access";
import {
  listThreadsByAgent,
  createThread,
  addMessage,
  type ThreadRow,
} from "@/lib/stores/threads";
import {
  getDefaultAgentConfig,
  listAgentConfigs,
  type AgentConfigRow,
} from "@/lib/stores/agent-configs";
import { publish } from "@/lib/notifications/bus";
import { runAgentTurn } from "@/lib/agents/agent-turn";
import type { ContentPart } from "@/lib/tools/runtime/types";
import { spillImagePart } from "@/lib/attachments/spill";
import { errorMessage } from "@/lib/utils/error";
import { validateBody } from "./responses";

// 100KB UTF-8 cap on captured text. The LLM context window is the real
// constraint; this cap exists to keep a runaway "<body>" pick from
// trashing the conversation. See ADR-0018.
export const MAX_TEXT_BYTES = 100_000;

// Hard cap on the inline element screenshot (base64 chars). 4 MB of
// base64 ≈ 3 MB decoded — generous for a single cropped element while
// still bounding the SQLite row and the LLM vision payload.
export const MAX_SCREENSHOT_B64 = 4_000_000;

// Preamble for the silent observer run: the capture is already persisted,
// so the agent observes without replying (bridge silent/observer semantics).
const SILENT_CAPTURE_PREAMBLE =
  "[Silent page capture — observer mode] " +
  "A web page was just captured to your context by the user's browser extension. " +
  "Silently review it. You must NOT reply with content now — the user will ask questions later. " +
  "If nothing requires immediate attention, reply with exactly the single token NO_REPLY.";

const Body = z.object({
  url: z.string().url(),
  title: z.string().max(500).optional(),
  selector: z.string().max(2000).optional(),
  tagName: z.string().max(64).optional(),
  text: z.string(),
  capturedAt: z.string().datetime(),
  // Optional "send to" agent picked in the extension popup.
  agent_id: z.string().min(1).max(200).optional(),
  // Optional base64 PNG of the picked element (no data: URL prefix), cropped
  // by the content script; attached to the user message as an image part.
  screenshot: z.string().regex(/^[A-Za-z0-9+/=]+$/).max(MAX_SCREENSHOT_B64).optional(),
  screenshotMediaType: z.string().regex(/^image\/[a-z0-9.+-]+$/).max(64).optional(),
});

function truncateUtf8(s: string, maxBytes: number): { text: string; truncated: boolean; originalBytes: number } {
  const original = Buffer.byteLength(s, "utf8");
  if (original <= maxBytes) {
    return { text: s, truncated: false, originalBytes: original };
  }
  // Trim to byte boundary by encoding then slicing then decoding without
  // splitting a multibyte sequence. Buffer.toString("utf8") replaces an
  // incomplete trailing sequence with U+FFFD, which is acceptable here.
  const buf = Buffer.from(s, "utf8").subarray(0, maxBytes);
  return { text: buf.toString("utf8"), truncated: true, originalBytes: original };
}

// Routing: the capture lands in the most recent thread of the explicit or
// *default* agent (else the first configured agent), opening a fresh thread
// when it has none; zero agents → 503. Scoping to one agent rather than "most
// recent thread of any agent" keeps a stray reply on agent B from silently
// retargeting future captures.
interface PickResult {
  thread_id: string;
  agent_id: string;
  agent_name: string;
  thread_title: string | null;
  created: boolean;
}

function pickThread(explicitAgentId?: string): PickResult | { error: "no-agent" } {
  const requested = typeof explicitAgentId === "string" ? explicitAgentId.trim() : "";
  const explicit: AgentConfigRow | null = requested
    ? listAgentConfigs().find((a) => a.id === requested) ?? null
    : null;
  const def: AgentConfigRow | null = getDefaultAgentConfig();
  const agent: AgentConfigRow | null = explicit ?? def ?? listAgentConfigs()[0] ?? null;
  if (!agent) return { error: "no-agent" };

  const recent: ThreadRow | undefined = listThreadsByAgent(agent.id, 1)[0];
  const thread = recent ?? createThread(agent.id, "Browser captures");
  return {
    thread_id: thread.thread_id,
    agent_id: agent.id,
    agent_name: agent.name,
    thread_title: thread.title,
    created: !recent,
  };
}

function composeBody(args: {
  url: string;
  title?: string;
  selector?: string;
  text: string;
  truncated: boolean;
  originalBytes: number;
  hasScreenshot?: boolean;
}): string {
  const heading = args.title
    ? `📎 Captured from [${args.title}](${args.url})`
    : `📎 Captured from <${args.url}>`;
  const lines = [heading];
  if (args.selector) lines.push(`Element: \`${args.selector}\``);
  if (args.hasScreenshot) lines.push("Screenshot attached.");
  if (args.truncated) {
    lines.push(`> ⚠ Truncated to ${MAX_TEXT_BYTES.toLocaleString()} bytes (original was ${args.originalBytes.toLocaleString()} bytes)`);
  }
  lines.push("", "---", "", args.text);
  return lines.join("\n");
}

export async function handlePageCapture(req: Request): Promise<Response> {
  if (!isLoopbackRequest(req)) return Response.json({ error: "loopback only" }, { status: 403 });

  const input = await validateBody(req, Body);
  if (input instanceof Response) return input;

  const picked = pickThread(input.agent_id);
  if ("error" in picked) return Response.json({ error: "no agent configured" }, { status: 503 });
  const { thread_id, agent_id, agent_name, thread_title, created } = picked;

  const { text, truncated, originalBytes } = truncateUtf8(input.text, MAX_TEXT_BYTES);
  const messageBody = composeBody({
    url: input.url,
    title: input.title,
    selector: input.selector,
    text,
    truncated,
    originalBytes,
    hasScreenshot: Boolean(input.screenshot),
  });

  // With a screenshot, persist the turn as ContentPart[] (text + image_ref),
  // the shape the chat UI and agent runner expect for images. The base64 is
  // spilled to `<dataDir>/files/` and the row stores only the ref (ADR-0065).
  // Without one, keep the legacy string body.
  const screenshotPart: ContentPart | null = input.screenshot
    ? await spillImagePart({
        type: "image",
        media_type: input.screenshotMediaType ?? "image/png",
        data: input.screenshot,
      })
    : null;
  const storedContent: string = screenshotPart
    ? JSON.stringify([{ type: "text", text: messageBody }, screenshotPart] satisfies ContentPart[])
    : messageBody;

  const msg = addMessage(thread_id, "user", storedContent, undefined, "page_capture");

  // Fire-and-forget silent observer run; skip_persist_user_message avoids
  // duplicating the message persisted above.
  void runAgentTurn({
    thread_id,
    queue_source: "extension",
    message: `${SILENT_CAPTURE_PREAMBLE}\n\n${messageBody}`,
    attachments: screenshotPart ? [screenshotPart] : undefined,
    user_category: "page_capture",
    assistant_category: "page_capture",
    silent: true,
    skip_persist_user_message: true,
  }).catch((err: unknown) => {
    console.warn("[page-capture] silent observer run failed:", errorMessage(err));
  });

  publish({
    type: "thread_message_added",
    thread_id,
    agent_id,
    source: "page_capture",
    ts: Date.now(),
  });

  return new Response(
    JSON.stringify({
      thread_id,
      msg_id: msg.msg_id,
      agent_id,
      agent_name,
      thread_title,
      created_thread: created,
      truncated,
      originalBytes,
    }),
    {
      status: 200,
      headers: {
        "content-type": "application/json",
        // Echo back so the extension's preflight succeeds. The actual
        // origin gate for this route is the loopback Host check above.
        "access-control-allow-origin": req.headers.get("origin") ?? "*",
        "access-control-allow-credentials": "false",
        "vary": "origin",
      },
    },
  );
}

export function handlePageCaptureOptions(req: Request): Response {
  return new Response(null, {
    status: 204,
    headers: {
      "access-control-allow-origin": req.headers.get("origin") ?? "*",
      "access-control-allow-methods": "POST, OPTIONS",
      "access-control-allow-headers": "content-type",
      "access-control-max-age": "600",
      "vary": "origin",
    },
  });
}
