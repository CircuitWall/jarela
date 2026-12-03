export const SECRET_MASKS = ["***", "********"] as const;

export function isMaskedSecret(v: unknown): boolean {
  return typeof v === "string" && (SECRET_MASKS as readonly string[]).includes(v);
}
