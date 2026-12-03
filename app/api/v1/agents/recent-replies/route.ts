/** @public — `GET /api/v1/agents/recent-replies`: latest assistant reply per agent. */
import { listLatestAssistantRepliesByAgent } from "@/lib/stores/threads";
import { noStoreJson } from "@/lib/api/responses";

export async function GET() {
  return noStoreJson(await listLatestAssistantRepliesByAgent());
}