import { TABS, type Tab } from "./tabs";

export interface ParsedHref {
  tab?: Tab;
  item?: string;
  thread?: string;
  agent?: string;
  hash?: string;
  external: boolean;
}

export function parseHref(input: string | null | undefined): ParsedHref {
  if (!input) return { external: false };
  let href = input;

  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return { external: true };

  let hash: string | undefined;
  const hashIdx = href.indexOf("#");
  if (hashIdx >= 0) {
    hash = href.slice(hashIdx + 1) || undefined;
    href = href.slice(0, hashIdx);
  }

  const qIdx = href.indexOf("?");
  const params = new URLSearchParams(qIdx >= 0 ? href.slice(qIdx + 1) : "");
  const tabRaw = params.get("tab");
  let tab = TABS.find((candidate) => candidate === tabRaw);
  let item = params.get("item") ?? undefined;
  if (
    tab === "documents" ||
    tab === "memory" ||
    (tab === "tools" && (item === "memory" || item === "documents"))
  ) {
    tab = "memory";
    item = undefined;
  }
  const thread = params.get("thread") ?? undefined;
  const agent = params.get("agent") ?? undefined;
  return { tab, item, thread, agent, hash, external: false };
}

export function buildHref(tab: Tab, item?: string | null, hash?: string | null): string {
  const params = new URLSearchParams();
  if (tab !== "chat") params.set("tab", tab);
  if (item) params.set("item", item);
  const qs = params.toString();
  const fragment = hash ? `#${hash.replace(/^#/, "")}` : "";
  return `/${qs ? `?${qs}` : ""}${fragment}`;
}
