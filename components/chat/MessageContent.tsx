"use client";
import { memo, useCallback, useEffect, useId, useMemo, useState } from "react";
import type { AnchorHTMLAttributes, ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeRaw from "rehype-raw";
import rehypeHighlight from "rehype-highlight";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import { Check, Copy, Download, ExternalLink, FileText, Loader2, Paperclip } from "lucide-react";
import type { ContentPart } from "@/api/types";
import { Dialog } from "@/components/ui/Dialog";
import { parseHref } from "@/lib/ui/navigate";
import { isLikelyLocalFileHref, openLocalFile } from "@/lib/ui/local-file";
import { pushToast } from "@/lib/ui/toasts";
import { errorMessage } from "@/lib/utils/error";
import { stripVoiceDirectives } from "@/lib/voice/tone";

// TTS clips that already auto-played this session (keyed by full href), so re-renders never replay.
const playedAutoplayHrefs = new Set<string>();

function InlineAudio({ href }: { href: string }) {
  const wantsAuto = /[?&]autoplay=1\b/.test(href);
  const [auto] = useState(() => wantsAuto && !playedAutoplayHrefs.has(href));
  return (
    <audio
      controls
      preload="metadata"
      autoPlay={auto}
      src={href}
      className="my-2 w-full max-w-md"
      onPlay={() => {
        if (wantsAuto) playedAutoplayHrefs.add(href);
      }}
    />
  );
}

// GitHub default schema + the extras the agent may use; everything else (scripts,
// event handlers, javascript: URLs) is stripped.
const sanitizeSchema = {
  ...defaultSchema,
  tagNames: [
    ...(defaultSchema.tagNames ?? []),
    "details", "summary", "mark", "kbd", "sub", "sup", "abbr", "small",
    "aside", "figure", "figcaption", "dl", "dt", "dd",
    "audio", "source",
  ],
  attributes: {
    ...(defaultSchema.attributes ?? {}),
    "*": [...((defaultSchema.attributes ?? {})["*"] ?? []), "className", "title"],
    aside: ["className"],
    abbr: ["title"],
    details: ["open"],
    audio: ["src", "controls", "preload", "loop", "autoplay", "muted"],
    source: ["src", "type"],
  },
};

// Module-scope plugin arrays keep react-markdown's pipeline memoization stable.
const MD_REMARK_PLUGINS = [remarkGfm];

// Highlight after rehype-raw (raw <code> too) and before sanitize (so its classes pass the allow-list).
const MD_REHYPE_PLUGINS: import("unified").PluggableList = [
  rehypeRaw,
  [rehypeHighlight, { detect: true, ignoreMissing: true }],
  [rehypeSanitize, sanitizeSchema],
];

interface LocalFilePreview {
  path: string;
  name: string;
  size: number;
  renderable: boolean;
  snippet?: string;
  truncated?: boolean;
  error?: string;
}

function chatToast(kind: "success" | "error", title: string, body: string, threadId: string | null | undefined, ttl: number) {
  pushToast({ kind, source: "system", sourceLabel: "Chat", title, body, agent_id: null, thread_id: threadId ?? null, ttl });
}

function LocalFileLink({ href, threadId, children, className, title }: { href: string; threadId?: string | null; children: ReactNode; className?: string; title?: string }) {
  const [preview, setPreview] = useState<LocalFilePreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);

  const openDefault = useCallback(async () => {
    setOpenError(null);
    await openLocalFile(href, threadId);
    chatToast("success", "Opening file", "Sent the file to the operating system default app.", threadId, 1800);
  }, [href, threadId]);

  const activate = useCallback(async () => {
    setLoading(true);
    setOpenError(null);
    try {
      const params = new URLSearchParams({ href });
      if (threadId) params.set("thread_id", threadId);
      const res = await fetch(`/api/v1/local-file?${params.toString()}`);
      const body = await res.json().catch(() => ({} as LocalFilePreview));
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      const info = body as LocalFilePreview;
      setPreview(info);
      if (!info.renderable) await openDefault();
    } catch (err) {
      const msg = errorMessage(err);
      setOpenError(msg);
      chatToast("error", "Could not open file", msg, threadId, 5000);
    } finally {
      setLoading(false);
    }
  }, [href, openDefault, threadId]);

  return (
    <span className="inline-flex flex-col max-w-full align-baseline">
      <button
        type="button"
        className={`${className ?? ""} inline-flex items-baseline gap-1 text-left underline decoration-dotted hover:decoration-solid break-all`.trim()}
        title={title ?? href}
        onClick={activate}
        disabled={loading}
      >
        <FileText size={12} className="relative top-0.5 shrink-0" />
        <span>{children}</span>
        {loading && <Loader2 size={11} className="relative top-0.5 shrink-0 animate-spin" />}
      </button>
      {preview?.renderable && typeof preview.snippet === "string" && (
        <span className="not-prose my-2 block rounded-md border border-border/60 bg-surface-2 overflow-hidden">
          <span className="flex items-center justify-between gap-2 px-2 py-1 text-[10px] text-fg-faint bg-surface-3">
            <span className="truncate" title={preview.path}>{preview.path}</span>
            <button
              type="button"
              onClick={openDefault}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-border/60 bg-surface-2 text-fg-muted hover:text-fg shrink-0"
            >
              <ExternalLink size={10} />
              Open
            </button>
          </span>
          <code className="block max-h-72 overflow-auto whitespace-pre-wrap break-words px-3 py-2 text-xs leading-relaxed text-fg-muted bg-[#0d1117]">
            {preview.snippet}{preview.truncated ? "\n..." : ""}
          </code>
        </span>
      )}
      {openError && <span className="text-[11px] text-rose-400 mt-1">{openError}</span>}
    </span>
  );
}

function reactChildrenToText(children: ReactNode): string {
  if (children == null || typeof children === "boolean") return "";
  if (typeof children === "string" || typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.map(reactChildrenToText).join("");
  if (typeof children === "object" && "props" in (children as object)) {
    return reactChildrenToText((children as { props: { children?: ReactNode } }).props.children);
  }
  return "";
}

/** Retries a failed load once automatically, then reports failure until retried manually. */
function useRetryOnce() {
  const [retryNonce, setRetryNonce] = useState(0);
  const [failed, setFailed] = useState(false);
  return {
    retryNonce,
    failed,
    onError: () => {
      if (retryNonce === 0) setRetryNonce(1);
      else setFailed(true);
    },
    retry: () => {
      setFailed(false);
      setRetryNonce((n) => n + 1);
    },
  };
}

function InvalidBlock({ children }: { children: ReactNode }) {
  return (
    <div className="my-2 px-3 py-2 rounded border border-rose-800/60 bg-rose-950/30 text-xs text-rose-700 dark:text-rose-300">
      {children}
    </div>
  );
}

function LoadFailedNotice({ message, onRetry, href, linkLabel, linkCls }: { message: string; onRetry: () => void; href: string; linkLabel: string; linkCls: string }) {
  return (
    <div className="my-2 px-3 py-2 rounded border border-amber-700/50 bg-amber-900/20 text-xs text-amber-300">
      <div>{message}</div>
      <div className="mt-1 flex items-center gap-2">
        <button type="button" className="px-2 py-1 rounded border border-amber-500/60 hover:bg-amber-900/30" onClick={onRetry}>
          Retry
        </button>
        <a href={href} target="_blank" rel="noopener noreferrer" className={`underline decoration-dotted hover:decoration-solid${linkCls}`}>
          {linkLabel}
        </a>
      </div>
    </div>
  );
}

function ResilientMarkdownImage({ src, alt }: { src?: string | Blob; alt?: string }) {
  const { retryNonce, failed, onError, retry } = useRetryOnce();
  const [open, setOpen] = useState(false);
  const objectUrl = useMemo(() => (src instanceof Blob ? URL.createObjectURL(src) : null), [src]);

  useEffect(() => () => {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }, [objectUrl]);

  const normalizedSrc = typeof src === "string" ? src : objectUrl ?? "";
  if (!normalizedSrc) return <InvalidBlock>Invalid image URL in markdown.</InvalidBlock>;
  if (failed) {
    return <LoadFailedNotice message="Image failed to load." onRetry={retry} href={normalizedSrc} linkLabel="Open image" linkCls=" break-all" />;
  }

  return (
    <>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={`${normalizedSrc}${normalizedSrc.includes("?") ? "&" : "?"}retry=${retryNonce}`}
        alt={alt ?? "image"}
        loading="lazy"
        className="rounded-lg border border-border/50 cursor-zoom-in hover:border-fg-faint transition-colors"
        onClick={(event) => {
          // Enlarging stays in-app even when the image sits inside a markdown link.
          event.preventDefault();
          event.stopPropagation();
          setOpen(true);
        }}
        onError={onError}
      />
      <ImagePreviewDialog src={normalizedSrc} alt={alt ?? "image"} open={open} onClose={() => setOpen(false)} />
    </>
  );
}

const MAP_FIELDS = ["q", "center", "zoom", "origin", "destination", "search", "mode"] as const;

function parseMapPayload(payload: string): { params: URLSearchParams | null; error: string | null } {
  try {
    const obj = JSON.parse(payload) as Record<string, unknown>;
    const sp = new URLSearchParams();
    for (const k of MAP_FIELDS) {
      const v = obj[k];
      if (typeof v === "string" && v.length > 0) sp.set(k, v);
      else if (typeof v === "number") sp.set(k, String(v));
    }
    if ([...sp.keys()].length === 0) return { params: null, error: "no recognized fields (q / center / origin+destination / search)" };
    return { params: sp, error: null };
  } catch (e) {
    return { params: null, error: errorMessage(e) };
  }
}

// ```map fences (PRESENTATION_CTX in lib/agents/run-thread.ts) embed through the
// /api/v1/maps/embed proxy, which injects the API key server-side.
function MapEmbed({ payload }: { payload: string }) {
  const { retryNonce, failed, onError, retry } = useRetryOnce();
  const { params, error } = parseMapPayload(payload);
  if (!params) return <InvalidBlock>Invalid map block: {error}</InvalidBlock>;

  if (failed) {
    const q = params.get("q") ?? params.get("search") ?? params.get("center") ?? "";
    const direct = q ? `https://www.google.com/maps?q=${encodeURIComponent(q)}` : "https://www.google.com/maps";
    return <LoadFailedNotice message="Map failed to load." onRetry={retry} href={direct} linkLabel="Open in Google Maps" linkCls="" />;
  }

  return (
    <div className="my-2 rounded overflow-hidden border border-border bg-surface-2">
      <iframe
        src={`/api/v1/maps/embed?${params.toString()}${retryNonce > 0 ? `&retry=${retryNonce}` : ""}`}
        title="Map"
        width="100%"
        height="320"
        loading="lazy"
        referrerPolicy="no-referrer-when-downgrade"
        allowFullScreen
        style={{ border: 0, display: "block" }}
        onError={onError}
      />
    </div>
  );
}

type SourceManifest = ReadonlyMap<number, { href: string; label: string }>;

const INLINE_AUDIO_RE = /^\/api\/v1\/files\/[^?#]+\.(wav|mp3|ogg|webm|m4a)(\?|#|$)/i;
const UNVERIFIED_TITLE = "Agent did not visit this source in this conversation — the citation may be invented.";

function citationMarkerText(children: ReactNode): string | null {
  const only = Array.isArray(children) && children.length === 1 ? children[0] : children;
  return typeof only === "string" && /^\[\d+\]$/.test(only) ? only : null;
}

function MarkdownLink({ href, children, rest, onInAppLink, unverifiedLinks, sourceManifest, threadId }: {
  href?: string;
  children: ReactNode;
  rest: AnchorHTMLAttributes<HTMLAnchorElement>;
  onInAppLink?: (href: string) => void;
  unverifiedLinks?: ReadonlySet<string>;
  sourceManifest?: SourceManifest;
  threadId?: string | null;
}) {
  // A local audio file link becomes the player itself; `?autoplay=1` asks to start immediately.
  if (href && INLINE_AUDIO_RE.test(href)) return <InlineAudio href={href} />;
  const isUnverified = !!(href && unverifiedLinks?.has(href));
  const unverifiedTitle = isUnverified ? UNVERIFIED_TITLE : undefined;
  const className = `${rest.className ?? ""} ${isUnverified ? "decoration-warn decoration-wavy underline-offset-2" : ""}`.trim();
  const body = (
    <>
      {children}
      {isUnverified && <sup className="text-warn ml-0.5" aria-label="unverified citation">⚠</sup>}
    </>
  );
  if (href && isLikelyLocalFileHref(href)) {
    return <LocalFileLink href={href} threadId={threadId} title={unverifiedTitle ?? rest.title} className={className}>{body}</LocalFileLink>;
  }
  const parsed = href ? parseHref(href) : undefined;
  const inApp = !!parsed && !parsed.external && (!!parsed.tab || !!parsed.hash || (!!parsed.thread && !!parsed.agent));
  const citationText = citationMarkerText(children);
  // `[N]` markers render as superscript chips titled with the source label.
  if (citationText && href) {
    const entry = sourceManifest?.get(parseInt(citationText.slice(1, -1), 10));
    const newWindow = !href.startsWith("#") && !inApp;
    return (
      <a
        {...rest}
        href={href}
        target={newWindow ? "_blank" : undefined}
        rel={newWindow ? "noopener noreferrer" : undefined}
        title={entry?.label ?? unverifiedTitle ?? href}
        onClick={inApp && onInAppLink ? (e) => { e.preventDefault(); onInAppLink(href); } : undefined}
        className="jarela-citation"
      >
        {citationText}
      </a>
    );
  }
  if (inApp && href && onInAppLink) {
    return (
      <a {...rest} href={href} title={unverifiedTitle ?? rest.title} className={className} onClick={(e) => { e.preventDefault(); onInAppLink(href); }}>
        {body}
      </a>
    );
  }
  return (
    <a {...rest} href={href} target="_blank" rel="noopener noreferrer" title={unverifiedTitle ?? rest.title} className={className}>
      {body}
    </a>
  );
}

// Memoized: the markdown pipeline is the expensive part; only the in-flight bubble re-renders while streaming.
export const MarkdownContent = memo(function MarkdownContent({ text, streaming, onInAppLink, unverifiedLinks, sourceManifest, threadId }: { text: string; streaming?: boolean; onInAppLink?: (href: string) => void; unverifiedLinks?: ReadonlySet<string>; sourceManifest?: SourceManifest; threadId?: string | null }) {
  // Resolve in-prose `[N]` markers to links before parsing; unknown numbers stay visibly un-linked.
  const renderedText = useMemo(() => {
    // Delivery directives (`[[tone: …]]`, `<sigh>`) steer speech only and are never shown.
    const clean = stripVoiceDirectives(text);
    if (!sourceManifest || sourceManifest.size === 0) return clean;
    return clean.replace(/(?<!\])\[(\d+)\]/g, (match, raw: string) => {
      const entry = sourceManifest.get(parseInt(raw, 10));
      return entry ? `[${raw}](${entry.href})` : match;
    });
  }, [text, sourceManifest]);
  return (
    <div className="prose prose-invert prose-sm max-w-none jarela-rich min-w-0">
      <ReactMarkdown
        remarkPlugins={MD_REMARK_PLUGINS}
        rehypePlugins={MD_REHYPE_PLUGINS}
        components={{
          a({ href, children, ...rest }) {
            return <MarkdownLink href={href} rest={rest} onInAppLink={onInAppLink} unverifiedLinks={unverifiedLinks} sourceManifest={sourceManifest} threadId={threadId}>{children}</MarkdownLink>;
          },
          pre({ children }) {
            // CodeFence renders its own <pre>.
            return <>{children}</>;
          },
          code({ className, children }) {
            const language = /language-(\w+)/.exec(className ?? "")?.[1];
            if (language === "map") return <MapEmbed payload={reactChildrenToText(children).replace(/\n$/, "")} />;
            if (language === "mermaid") return <MermaidFence source={reactChildrenToText(children).replace(/\n$/, "")} />;
            return language ? (
              <CodeFence language={language} className={className ?? ""}>{children}</CodeFence>
            ) : (
              <code className="bg-surface-2 px-1 rounded text-fg-muted break-all">{children}</code>
            );
          },
          img({ src, alt }) {
            return <ResilientMarkdownImage src={src} alt={alt} />;
          },
        }}
      >
        {renderedText}
      </ReactMarkdown>
      {streaming && <span className="jarela-stream-caret" aria-hidden="true" />}
    </div>
  );
});

// `className` already carries rehype-highlight's `hljs language-X` for the github-dark theme.
function CodeFence({ language, className, children }: { language: string; className: string; children: ReactNode }) {
  const [copied, setCopied] = useState(false);
  const codeText = useMemo(() => reactChildrenToText(children).replace(/\n$/, ""), [children]);

  const copyCode = useCallback(() => {
    void navigator.clipboard.writeText(codeText).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    }).catch(console.error);
  }, [codeText]);

  return (
    <div className="relative my-2 rounded-md overflow-hidden border border-border/60">
      <div className="flex items-center justify-between px-2 py-1 text-[10px] bg-surface-3 text-fg-faint uppercase tracking-wide">
        <span>{language}</span>
        <button
          onClick={copyCode}
          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-border/60 bg-surface-2 text-fg-muted hover:text-fg transition-colors"
          title="Copy code"
          aria-label="Copy code"
        >
          {copied ? <Check size={10} /> : <Copy size={10} />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre className="m-0 p-3 text-xs leading-relaxed overflow-x-auto bg-[#0d1117]">
        <code className={className}>{children}</code>
      </pre>
    </div>
  );
}

function MermaidFence({ source }: { source: string }) {
  const renderId = `mermaid-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setSvg(null);
    setError(null);
    void (async () => {
      try {
        const [{ default: mermaid }, { default: DOMPurify }] = await Promise.all([
          import("mermaid"),
          import("dompurify"),
        ]);
        mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: "base" });
        const result = await mermaid.render(renderId, source);
        if (cancelled) return;
        setSvg(DOMPurify.sanitize(result.svg, { USE_PROFILES: { svg: true } }));
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => { cancelled = true; };
  }, [renderId, source]);

  const sourceFence = <CodeFence language="mermaid" className="language-mermaid"><>{source}</></CodeFence>;
  if (error) {
    return (
      <div className="my-2 rounded-md border border-warn/40 bg-warn/5 p-2">
        <p className="mb-1 text-[10px] uppercase tracking-wide text-warn">Mermaid preview unavailable</p>
        {sourceFence}
      </div>
    );
  }
  if (!svg) {
    return <div className="my-2 rounded-md border border-border/60 bg-surface-3/40 p-3 text-xs text-fg-faint">Rendering diagram...</div>;
  }
  return (
    <div className="my-2 max-w-full rounded-md border border-border/60 bg-surface-2">
      <div className="flex items-center justify-between rounded-t-md bg-surface-3 px-2 py-1 text-[10px] text-fg-faint">
        <span>Mermaid</span>
        <a
          href={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`}
          download="diagram.svg"
          className="inline-flex items-center gap-1 rounded border border-border/60 px-1.5 py-0.5 text-fg-muted hover:text-fg transition-colors"
          aria-label="Download diagram as SVG"
        >
          <Download size={10} />
          Download SVG
        </a>
      </div>
      <div className="max-w-full overflow-x-auto p-3" dangerouslySetInnerHTML={{ __html: svg }} role="img" aria-label="Mermaid diagram" />
      <details className="border-t border-border/60 px-2 py-1 text-xs text-fg-muted">
        <summary className="cursor-pointer">Diagram source</summary>
        {sourceFence}
      </details>
    </div>
  );
}

function filesUrl(name: string): string {
  return `/api/v1/files/${encodeURIComponent(name)}`;
}

function MediaWithName({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="mt-1 max-w-md">
      {children}
      <div className="mt-0.5 text-[10px] text-fg-faint truncate">{name}</div>
    </div>
  );
}

export function ContentPartView({ part, onInAppLink, unverifiedLinks, sourceManifest, threadId }: { part: ContentPart; isUser: boolean; onInAppLink?: (href: string) => void; unverifiedLinks?: ReadonlySet<string>; sourceManifest?: SourceManifest; threadId?: string | null }) {
  if (part.type === "text") {
    return <MarkdownContent text={part.text} onInAppLink={onInAppLink} unverifiedLinks={unverifiedLinks} sourceManifest={sourceManifest} threadId={threadId} />;
  }
  if (part.type === "image") return <ClickableImage src={`data:${part.media_type};base64,${part.data}`} />;
  // ADR-0065 — ref-based images and files are served from /api/v1/files/[name].
  if (part.type === "image_ref") return <ClickableImage src={filesUrl(part.name)} />;
  if (part.type === "file_ref") return <AttachmentLink href={filesUrl(part.name)} filename={part.filename} />;
  // Audio/video attachments (e.g. bridge voice notes) play inline; others link out.
  const dataUrl = `data:${part.media_type};base64,${part.data}`;
  if (part.media_type.startsWith("audio/")) {
    return <MediaWithName name={part.name}><audio controls className="w-full" src={dataUrl} /></MediaWithName>;
  }
  if (part.media_type.startsWith("video/")) {
    return (
      <MediaWithName name={part.name}>
        <video controls playsInline className="w-full rounded-xl border border-border/40" style={{ maxHeight: "400px" }} src={dataUrl} />
      </MediaWithName>
    );
  }
  // Text files carry plain text, not base64.
  const href = /^text\/|^application\/json$/.test(part.media_type)
    ? `data:${part.media_type};charset=utf-8,${encodeURIComponent(part.data)}`
    : dataUrl;
  return <AttachmentLink href={href} filename={part.name} />;
}

function AttachmentLink({ href, filename }: { href: string; filename: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 mt-1 rounded-lg border border-border/60 bg-surface-3/60 hover:bg-surface-3 hover:border-border text-[11px] text-fg-muted transition-colors"
      title="Open in new tab"
    >
      <Paperclip size={11} className="text-fg-faint shrink-0" />
      <span className="truncate max-w-[200px]">{filename}</span>
    </a>
  );
}

// Thumbnail in the bubble; click opens a full-screen lightbox.
function ClickableImage({ src }: { src: string }) {
  const [open, setOpen] = useState(false);
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);
  return (
    <>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={src}
        alt="attached image"
        onLoad={(e) => {
          const img = e.currentTarget;
          if (img.naturalWidth > 0 && img.naturalHeight > 0) setNaturalSize({ width: img.naturalWidth, height: img.naturalHeight });
        }}
        onClick={() => setOpen(true)}
        className="block w-full max-w-full rounded-xl mt-1 border border-border/40 cursor-zoom-in hover:border-fg-faint transition-colors"
        style={{
          width: naturalSize ? `min(100%, ${naturalSize.width}px)` : "100%",
          maxHeight: naturalSize ? `min(82dvh, ${naturalSize.height}px)` : "82dvh",
          objectFit: "contain",
        }}
      />
      <ImagePreviewDialog src={src} alt="attached image" open={open} onClose={() => setOpen(false)} />
    </>
  );
}

const PREVIEW_ACTION_CLS = "px-2.5 py-1.5 rounded-md border border-border/70 bg-surface-3 text-xs text-fg-muted hover:text-fg hover:border-border";

function ImagePreviewDialog({ src, alt, open, onClose }: { src: string; alt: string; open: boolean; onClose: () => void }) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Image preview"
      size="full"
      align="center"
      level="elevated"
      padded={false}
      fitViewport
      footer={(
        <div className="flex items-center justify-end gap-2 px-4 pb-3">
          <a href={src} target="_blank" rel="noopener noreferrer" className={PREVIEW_ACTION_CLS}>Open in new tab</a>
          <button type="button" onClick={onClose} className={PREVIEW_ACTION_CLS}>Close</button>
        </div>
      )}
    >
      <div className="h-full w-full min-w-0 bg-black/95 flex items-center justify-center">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={src} alt={alt} className="block max-h-full max-w-full h-auto w-auto object-contain" />
      </div>
    </Dialog>
  );
}
