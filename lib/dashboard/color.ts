// Pure color helpers for dashboard chart rendering.

export function parseHexColor(value: string): [number, number, number] | null {
  if (typeof value !== "string") return null;
  const hex = value.trim();
  if (!/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(hex)) return null;
  const raw = hex.length === 4 ? [...hex.slice(1)].map((c) => c + c).join("") : hex.slice(1);
  return [0, 2, 4].map((i) => Number.parseInt(raw.slice(i, i + 2), 16)) as [number, number, number];
}

export function withAlpha(value: string, alpha: number): string {
  const rgb = parseHexColor(value);
  const a = Math.max(0, Math.min(1, alpha));
  if (!rgb) return `rgba(34, 197, 94, ${a})`;
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${a})`;
}
