export const CHAT_ARCHIVE_NAMESPACE = "chat_archive";

export function makeChatArchiveKey(role: string, thread_id: string, msg_id: string): string {
  return `${role}::${thread_id}::${msg_id}`;
}

export function parseChatArchiveKey(key: string): { role: string; thread_id: string; msg_id: string } | null {
  const parts = key.split("::");
  if (parts.length !== 3) return null;
  const [role, thread_id, msg_id] = parts;
  if (!role || !thread_id || !msg_id) return null;
  return { role, thread_id, msg_id };
}
