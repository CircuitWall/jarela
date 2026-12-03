import { z } from "zod";

import { api, atlassianFetch, atlassianTool, attachmentContent, dig, enc, exit, parseJsonSafe, rows, send, uploadAttachment, type AtlassianAuth, type Rec } from "../shared";

type V2List = { results?: Rec[]; _links?: { next?: string } };

const pagePath = (pageId: string, suffix = "") => `/wiki/api/v2/pages/${enc(pageId)}${suffix}`;
const webUrl = (auth: AtlassianAuth, item: Rec) => {
  const webui = dig(item, "_links", "webui") as string | undefined;
  return webui ? `${auth.url}/wiki${webui}` : null;
};

function cursorParams(limit: number | undefined, def: number, cursor: string | undefined): URLSearchParams {
  const params = new URLSearchParams({ limit: String(Math.min(limit ?? def, 250)) });
  if (cursor) params.set("cursor", cursor);
  return params;
}

export const confluenceSearchTool = atlassianTool(
  async ({ cql, max_results, cursor }, auth) => {
    const limit = Math.min(max_results ?? 15, 50);
    const params = new URLSearchParams({ cql, limit: String(limit) });
    if (cursor) params.set("cursor", cursor);
    const data = await api<V2List & { size?: number; totalSize?: number }>(auth, `/wiki/rest/api/search?${params}`);
    return {
      total: data.totalSize ?? data.size,
      next_cursor: parseV2NextCursor(data._links?.next),
      results: rows(data.results).map((result) => {
        const page = (result.content as Rec | undefined) ?? result;
        return {
          id: page.id,
          type: page.type,
          title: page.title ?? result.title,
          url: `${auth.url}/wiki${(dig(page, "_links", "webui") as string | undefined) ?? ""}`,
        };
      }),
    };
  },
  {
    name: "confluence_search",
    description: "Search Confluence pages with CQL (Confluence Query Language). " +
      "Examples: 'type=page AND title~\"runbook\"', 'space=ENG AND lastmodified > now(\"-7d\")'.",
    schema: z.object({
      cql: z.string().describe("CQL query string"),
      max_results: z.number().optional().describe("Max results (default 15, max 50)"),
      cursor: z.string().optional().describe("Continuation cursor returned by the previous search response."),
    }),
  },
);

const storageValue = (item: Rec, format = "storage") => dig(item, "body", format, "value") as string | undefined;

export const confluenceGetPageTool = atlassianTool(
  async ({ page_id }, auth) => {
    const [storageData, viewData] = await Promise.all([
      atlassianFetch(auth, pagePath(page_id, "?body-format=storage&include-version=true")),
      atlassianFetch(auth, pagePath(page_id, "?body-format=view&include-version=true")),
    ]) as [Rec, Rec];
    if (storageData.error) return storageData;
    if (viewData.error) return viewData;
    const storageVal = storageValue(storageData);
    const viewVal = storageValue(viewData, "view");
    return {
      id: storageData.id,
      title: storageData.title,
      url: webUrl(auth, storageData),
      space_id: storageData.spaceId ?? null,
      parent_id: storageData.parentId ?? null,
      status: storageData.status,
      version: dig(storageData, "version", "number") ?? null,
      body_storage: storageVal ? storageVal.slice(0, 20_000) : null,
      body_storage_truncated: storageVal ? storageVal.length > 20_000 : false,
      body_view: viewVal ? viewVal.slice(0, 20_000) : null,
      body_view_truncated: viewVal ? viewVal.length > 20_000 : false,
    };
  },
  {
    name: "confluence_get_page",
    description: "Fetch a Confluence page by id (v2). Returns title, space_id, parent_id, version, and BOTH " +
      "body_storage (round-trippable into confluence_update_page) and body_view (rendered HTML, " +
      "easier to summarize). Each body capped at 20KB.",
    schema: z.object({
      page_id: z.string(),
    }),
  },
);

export const confluenceGetPageByTitleTool = atlassianTool(
  async ({ space_key, title, include_body }, auth) => {
    const sid = await resolveSpaceId(auth, space_key);
    const params = new URLSearchParams({ title, "space-id": sid, limit: "5" });
    if (include_body) params.set("body-format", "storage");
    const data = await atlassianFetch(auth, `/wiki/api/v2/pages?${params}`) as V2List;
    if (!Array.isArray(data?.results)) return data;
    return {
      matches: data.results.map((p) => ({
        id: p.id,
        title: p.title,
        space_id: p.spaceId,
        parent_id: p.parentId ?? null,
        status: p.status,
        url: webUrl(auth, p),
        ...(include_body ? { body_storage: (storageValue(p) ?? "").slice(0, 20_000) } : {}),
      })),
    };
  },
  {
    name: "confluence_get_page_by_title",
    description: "Find Confluence page(s) by exact title within a space. Auto-resolves `space_key` (e.g. 'ENG') " +
      "to the v2 space id. Returns up to 5 matches; pass `include_body: true` to also include storage XHTML.",
    schema: z.object({
      space_key: z.string().describe("Space key like 'ENG'"),
      title: z.string().describe("Exact page title (case-sensitive on Cloud)"),
      include_body: z.boolean().optional(),
    }),
  },
);

export const confluenceGetPageChildrenTool = atlassianTool(
  async ({ page_id, cursor, limit }, auth) => {
    const data = await api<V2List>(auth, pagePath(page_id, `/children?${cursorParams(limit, 25, cursor)}`));
    return {
      children: rows(data.results).map((p) => ({
        id: p.id,
        title: p.title,
        type: p.type,
        status: p.status,
        parent_id: p.parentId ?? null,
        position: p.position ?? null,
      })),
      next_cursor: parseV2NextCursor(data._links?.next),
    };
  },
  {
    name: "confluence_get_page_children",
    description: "List direct children of a Confluence page (cursor-paginated). Pass `cursor` from a prior call's " +
      "`next_cursor` to fetch the next page. Default limit 25 (max 250).",
    schema: z.object({
      page_id: z.string(),
      cursor: z.string().optional(),
      limit: z.number().optional(),
    }),
  },
);

export const confluenceGetPageAncestorsTool = atlassianTool(
  async ({ page_id }, auth) => {
    const data = await api<V2List>(auth, pagePath(page_id, "/ancestors"));
    return { ancestors: rows(data.results).map((a) => ({ id: a.id, title: a.title, type: a.type })) };
  },
  {
    name: "confluence_get_page_ancestors",
    description: "Return the parent chain (root → leaf) for a Confluence page. Useful for breadcrumbs and " +
      "understanding where a page lives in the tree.",
    schema: z.object({ page_id: z.string() }),
  },
);

export const confluenceListSpacesTool = atlassianTool(
  async ({ cursor, limit, type, status }, auth) => {
    const params = cursorParams(limit, 25, cursor);
    if (type) params.set("type", type);
    if (status) params.set("status", status);
    const data = await api<V2List>(auth, `/wiki/api/v2/spaces?${params}`);
    return {
      spaces: rows(data.results).map((s) => ({
        id: s.id,
        key: s.key,
        name: s.name,
        type: s.type,
        status: s.status,
        homepage_id: s.homepageId ?? null,
      })),
      next_cursor: parseV2NextCursor(data._links?.next),
    };
  },
  {
    name: "confluence_list_spaces",
    description: "List Confluence spaces (cursor-paginated). Returns id, key, name, type, status, homepage_id. " +
      "Useful for discovering space keys to pass to confluence_create_page or confluence_get_page_by_title.",
    schema: z.object({
      cursor: z.string().optional(),
      limit: z.number().optional(),
      type: z.enum(["global", "personal", "collaboration", "knowledge_base"]).optional(),
      status: z.enum(["current", "archived"]).optional(),
    }),
  },
);

function flattenComment(c: Rec) {
  const ver = c.version as Rec | undefined;
  return {
    id: c.id,
    version: ver?.number ?? null,
    author_id: c.authorId ?? ver?.authorId ?? null,
    created_at: ver?.createdAt ?? null,
    body_storage: storageValue(c) ?? null,
    parent_comment_id: c.parentCommentId ?? null,
  };
}

export const confluenceGetCommentsTool = atlassianTool(
  async ({ page_id, include_inline, footer_cursor, inline_cursor, limit }, auth) => {
    const pageLimit = Math.min(limit ?? 100, 250);
    const commentParams = (cursor: string | undefined) => {
      const params = new URLSearchParams({ "body-format": "storage", limit: String(pageLimit) });
      if (cursor) params.set("cursor", cursor);
      return params;
    };
    const footerData = await atlassianFetch(
      auth, pagePath(page_id, `/footer-comments?${commentParams(footer_cursor)}`),
    ) as V2List & { error?: string };
    let inlineData: (V2List & { error?: string }) | undefined;
    if (include_inline !== false) {
      inlineData = await atlassianFetch(
        auth, pagePath(page_id, `/inline-comments?${commentParams(inline_cursor)}`),
      ) as V2List & { error?: string };
    }
    if (footerData.error && !Array.isArray(footerData.results)) return footerData;
    return {
      footer_comments: rows(footerData.results).map(flattenComment),
      inline_comments: inlineData && Array.isArray(inlineData.results) ? inlineData.results.map(flattenComment) : [],
      footer_next_cursor: parseV2NextCursor(footerData._links?.next),
      inline_next_cursor: parseV2NextCursor(inlineData?._links?.next),
      ...(inlineData && inlineData.error ? { inline_warning: inlineData.error } : {}),
    };
  },
  {
    name: "confluence_get_comments",
    description: "List footer comments (and inline comments by default) on a Confluence page. Returns id, " +
      "version, author_id, created_at, body_storage, parent_comment_id (for threading). Tolerates " +
      "the known v2 inline-comments 404 bug — surfaces it as `inline_warning` rather than failing.",
    schema: z.object({
      page_id: z.string(),
      include_inline: z.boolean().optional().describe("Default true; pass false to skip inline-comments."),
      footer_cursor: z.string().optional().describe("Footer-comment continuation cursor from the prior result."),
      inline_cursor: z.string().optional().describe("Inline-comment continuation cursor from the prior result."),
      limit: z.number().optional().describe("Per-list page size (default 100, max 250)."),
    }),
  },
);

export const confluenceListAttachmentsTool = atlassianTool(
  async ({ page_id, cursor, limit }, auth) => {
    const data = await api<V2List>(auth, pagePath(page_id, `/attachments?${cursorParams(limit, 50, cursor)}`));
    return {
      attachments: rows(data.results).map((a) => ({
        id: a.id,
        title: a.title,
        media_type: a.mediaType,
        file_size: a.fileSize ?? null,
        created_at: dig(a, "version", "createdAt") ?? null,
        download_link: a.downloadLink ?? null,
        webui_link: dig(a, "_links", "webui") ?? null,
      })),
      next_cursor: parseV2NextCursor(data._links?.next),
    };
  },
  {
    name: "confluence_list_attachments",
    description: "List attachments on a Confluence page (cursor-paginated). Returns id, title, media_type, " +
      "file_size, download_link. Use confluence_get_attachment_content with the download_link to fetch bytes.",
    schema: z.object({
      page_id: z.string(),
      cursor: z.string().optional(),
      limit: z.number().optional(),
    }),
  },
);

export const confluenceGetLabelsTool = atlassianTool(
  async ({ page_id, cursor, limit }, auth) => {
    const data = await api<V2List>(auth, pagePath(page_id, `/labels?${cursorParams(limit, 50, cursor)}`));
    return {
      labels: rows(data.results).map((l) => ({ id: l.id, name: l.name, prefix: l.prefix })),
      next_cursor: parseV2NextCursor(data._links?.next),
    };
  },
  {
    name: "confluence_get_labels",
    description: "List labels on a Confluence page (cursor-paginated). Default limit 50 (max 250).",
    schema: z.object({
      page_id: z.string(),
      cursor: z.string().optional(),
      limit: z.number().optional(),
    }),
  },
);

export const confluenceGetAttachmentContentTool = atlassianTool(
  async ({ download_link, as_text }, auth) => {
    const attachmentPath = download_link.startsWith("http") || download_link.startsWith("/wiki")
      ? download_link
      : `/wiki${download_link.startsWith("/") ? "" : "/"}${download_link}`;
    return attachmentContent(auth, attachmentPath, as_text);
  },
  {
    name: "confluence_get_attachment_content",
    description: "Fetch an attachment's bytes by its download_link (from confluence_list_attachments). Returns " +
      "UTF-8 text (capped at 50KB) for text-like content types, or base64 for binary. Override the " +
      "auto-detection via `as_text`.",
    schema: z.object({
      download_link: z.string().describe("download_link from confluence_list_attachments"),
      as_text: z.boolean().optional().describe(
        "Force text decode (true) or binary base64 (false). Default: auto-detect by content-type.",
      ),
    }),
  },
);

export const confluenceCreatePageTool = atlassianTool(
  async ({ space_key, title, parent_id, body_text, body_storage }, auth) => {
    const sid = await resolveSpaceId(auth, space_key);
    const body = resolveBody({ body_text, body_storage });
    const payload: Rec = { spaceId: sid, status: "current", title, body };
    if (parent_id) payload.parentId = parent_id;
    const data = await api(auth, `/wiki/api/v2/pages`, send("POST", payload));
    return {
      ok: true,
      id: data.id,
      title: data.title,
      space_id: data.spaceId,
      parent_id: data.parentId ?? null,
      version: dig(data, "version", "number") ?? 1,
      url: webUrl(auth, data),
    };
  },
  {
    name: "confluence_create_page",
    description: "Create a Confluence page (v2). Pass `space_key` (e.g. 'ENG') — auto-resolved to v2 spaceId. " +
      "Pass exactly one of `body_text` (plain text → storage XHTML automatically) or `body_storage` " +
      "(raw XHTML for advanced edits). `parent_id` makes it a child page. " +
      "Disable to make the agent unable to author Confluence pages.",
    schema: z.object({
      space_key: z.string(),
      title: z.string(),
      parent_id: z.string().optional().describe("Page id of the parent; omit for top-level."),
      body_text: z.string().optional().describe("Plain text; auto-converted to storage XHTML."),
      body_storage: z.string().optional().describe("Raw Confluence storage-format XHTML."),
    }),
  },
);

const versionPayload = (number: number, message: string | undefined) => ({ number, ...(message ? { message } : {}) });

export const confluenceUpdatePageTool = atlassianTool(
  async ({ page_id, title, body_text, body_storage, version_number, version_message }, auth) => {
    const body = resolveBody({ body_text, body_storage });

    let nextVersion = version_number;
    let resolvedTitle: string | undefined = title;
    if (nextVersion === undefined || resolvedTitle === undefined) {
      const current = await api<{ title?: string; version?: { number?: number } }>(auth, pagePath(page_id));
      if (nextVersion === undefined) {
        const cur = current.version?.number;
        if (typeof cur !== "number") return { error: "could not read current version from Confluence response" };
        nextVersion = cur + 1;
      }
      if (resolvedTitle === undefined) resolvedTitle = current.title;
    }

    const payload = {
      id: page_id,
      status: "current",
      title: resolvedTitle,
      body,
      version: versionPayload(nextVersion, version_message),
    };
    const data = await api(auth, pagePath(page_id), send("PUT", payload));
    return {
      ok: true,
      id: data.id,
      title: data.title,
      version: dig(data, "version", "number") ?? nextVersion,
      url: webUrl(auth, data),
    };
  },
  {
    name: "confluence_update_page",
    description: "Update an existing Confluence page (v2). Pass exactly one of `body_text` or `body_storage`. " +
      "If `version_number` is omitted, the tool auto-fetches the current version and sends current+1 " +
      "(Confluence requires strict +1 increments; gaps cause 409). If `title` is omitted, the existing " +
      "title is preserved. Avoid back-to-back updates within ~1 second — Confluence may return 409 even " +
      "with the correct version. Disable to make the agent read-only on pages.",
    schema: z.object({
      page_id: z.string(),
      title: z.string().optional().describe("New title; omit to keep existing."),
      body_text: z.string().optional(),
      body_storage: z.string().optional(),
      version_number: z.number().optional().describe(
        "Explicit version (must equal currentVersion+1). Omit to auto-fetch and increment.",
      ),
      version_message: z.string().optional().describe("Optional change comment shown in version history."),
    }),
  },
);

export const confluenceAddCommentTool = atlassianTool(
  async ({ page_id, body_text, body_storage, parent_comment_id }, auth) => {
    const payload = {
      body: resolveBody({ body_text, body_storage }),
      ...(parent_comment_id ? { parentCommentId: parent_comment_id } : { pageId: page_id }),
    };
    const data = await api(auth, `/wiki/api/v2/footer-comments`, send("POST", payload));
    return { ok: true, comment_id: data.id, page_id, parent_comment_id: data.parentCommentId ?? null };
  },
  {
    name: "confluence_add_comment",
    description: "Add a footer comment to a Confluence page (v2). Pass exactly one of `body_text` or " +
      "`body_storage`. Pass `parent_comment_id` (from confluence_get_comments) to reply in a thread.",
    schema: z.object({
      page_id: z.string(),
      body_text: z.string().optional(),
      body_storage: z.string().optional(),
      parent_comment_id: z.string().optional().describe("To reply to an existing comment."),
    }),
  },
);

export const confluenceMovePageTool = atlassianTool(
  async ({ page_id, position, target_id }, auth) => {
    await api(auth, `/wiki/rest/api/content/${enc(page_id)}/move/${enc(position)}/${enc(target_id)}`, send("PUT"));
    return { ok: true, page_id, position, target_id };
  },
  {
    name: "confluence_move_page",
    description: "Reorder/reparent a Confluence page. `position`: 'before' or 'after' to place as a sibling " +
      "of `target_id`; 'append' to make it a child of `target_id`. Non-destructive.",
    schema: z.object({
      page_id: z.string(),
      position: z.enum(["before", "after", "append"]),
      target_id: z.string().describe("Sibling (for before/after) or new parent (for append)."),
    }),
  },
);

export const confluenceUploadAttachmentTool = atlassianTool(
  async ({ page_id, comment, minor_edit, ...file }, auth) => {
    const text = await uploadAttachment(
      auth,
      `${auth.url}/wiki/rest/api/content/${enc(page_id)}/child/attachment`,
      file,
      { comment, minorEdit: minor_edit ? "true" : undefined },
    );
    const parsed = parseJsonSafe<{
      results?: Array<{ id: string; title: string; metadata?: { mediaType?: string }; extensions?: { fileSize?: number } }>;
    }>(text, {});
    return {
      ok: true,
      page_id,
      attachments: (parsed.results ?? []).map((a) => ({
        id: a.id,
        title: a.title,
        media_type: a.metadata?.mediaType ?? null,
        file_size: a.extensions?.fileSize ?? null,
      })),
    };
  },
  {
    name: "confluence_upload_attachment",
    description: "Attach a file to a Confluence page. Pass content_base64 for binary or content_text for plain " +
      "UTF-8. Uses the v1 multipart endpoint (v2 has no attachment-create endpoint as of 2026). " +
      "Disable to make the agent unable to add attachments.",
    schema: z.object({
      page_id: z.string(),
      filename: z.string().describe("Filename shown in Confluence (include the extension)."),
      content_base64: z.string().optional().describe("Base64-encoded file contents (use for binary)."),
      content_text: z.string().optional().describe("Raw UTF-8 text contents (use for logs/CSVs/JSON)."),
      comment: z.string().optional().describe("Version comment shown in the attachment history."),
      minor_edit: z.boolean().optional().describe("If true, doesn't notify watchers."),
    }),
  },
);

export const confluenceAddLabelTool = atlassianTool(
  async ({ page_id, labels }, auth) => {
    if (!labels.length) return { error: "labels is empty" };
    const payload = labels.map((name) => ({ prefix: "global", name }));
    const data = await api<{ results?: Array<{ name?: string }> }>(
      auth, `/wiki/rest/api/content/${enc(page_id)}/label`, send("POST", payload),
    );
    return { ok: true, page_id, added: labels, total_labels: (data.results ?? []).map((r) => r.name).filter(Boolean) };
  },
  {
    name: "confluence_add_label",
    description: "Add one or more labels to a Confluence page (additive — does not replace existing labels). " +
      "Uses the v1 endpoint (v2 only reads labels as of 2026).",
    schema: z.object({
      page_id: z.string(),
      labels: z.array(z.string()).describe("Label names to add (e.g. ['runbook', 'on-call'])."),
    }),
  },
);

const COMMENT_KIND_TO_PATH: Record<string, string> = {
  footer: "footer-comments",
  inline: "inline-comments",
};

function commentPath(kind: string, commentId: string): string {
  const segment = COMMENT_KIND_TO_PATH[kind];
  if (!segment) exit({ error: `unknown kind "${kind}". Expected 'footer' or 'inline'.` });
  return `/wiki/api/v2/${segment}/${enc(commentId)}`;
}

export const confluenceDeletePageTool = atlassianTool(
  async ({ page_id, purge, confirm }, auth) => {
    if (purge && confirm !== page_id) {
      return {
        error: `Refusing to permanently delete page ${page_id}: purge=true requires confirm to equal page_id. ` +
          `A purged page cannot be restored from trash. Drop purge if you only want to soft-delete.`,
      };
    }
    await api(auth, pagePath(page_id, purge ? `?purge=true` : ""), send("DELETE"));
    return { ok: true, deleted_page_id: page_id, purged: !!purge };
  },
  {
    name: "confluence_delete_page",
    description: "Delete a Confluence page (v2). Default soft-deletes (page goes to trash, restorable). " +
      "Pass purge=true for permanent deletion, which **also requires `confirm` to equal page_id** " +
      "as a guardrail. Disable to make the agent unable to delete pages.",
    schema: z.object({
      page_id: z.string(),
      purge: z.boolean().optional().describe("If true, permanently delete (skip trash). Requires confirm=page_id."),
      confirm: z.string().optional().describe("Required when purge=true; must equal page_id."),
    }),
  },
);

export const confluenceUpdateCommentTool = atlassianTool(
  async ({ comment_id, kind, body_text, body_storage, version_number, version_message }, auth) => {
    const path = commentPath(kind, comment_id);
    const body = resolveBody({ body_text, body_storage });

    let nextVersion = version_number;
    if (nextVersion === undefined) {
      const current = await api<{ version?: { number?: number } }>(auth, path);
      const cur = current.version?.number;
      if (typeof cur !== "number") return { error: "could not read current comment version" };
      nextVersion = cur + 1;
    }

    const payload = { version: versionPayload(nextVersion, version_message), body };
    const data = await api(auth, path, send("PUT", payload));
    return { ok: true, comment_id, kind, version: dig(data, "version", "number") ?? nextVersion };
  },
  {
    name: "confluence_update_comment",
    description: "Edit an existing Confluence comment (v2). Pass `kind: 'footer' | 'inline'` to route to the " +
      "correct endpoint. Same `body_text` xor `body_storage` pattern as confluence_add_comment. If " +
      "version_number is omitted, the tool auto-fetches the current version and sends current+1 " +
      "(Confluence requires strict +1 increments).",
    schema: z.object({
      comment_id: z.string(),
      kind: z.enum(["footer", "inline"]),
      body_text: z.string().optional(),
      body_storage: z.string().optional(),
      version_number: z.number().optional().describe("Explicit version (must be current+1). Omit to auto-fetch."),
      version_message: z.string().optional(),
    }),
  },
);

export const confluenceDeleteCommentTool = atlassianTool(
  async ({ comment_id, kind }, auth) => {
    await api(auth, commentPath(kind, comment_id), send("DELETE"));
    return { ok: true, deleted_comment_id: comment_id, kind };
  },
  {
    name: "confluence_delete_comment",
    description: "Permanently delete a Confluence comment (v2). Pass `kind: 'footer' | 'inline'`. **Destructive — " +
      "no undo.** Disable to make the agent unable to delete comments.",
    schema: z.object({
      comment_id: z.string(),
      kind: z.enum(["footer", "inline"]),
    }),
  },
);

export const confluenceRemoveLabelTool = atlassianTool(
  async ({ page_id, label }, auth) => {
    await api(auth, `/wiki/rest/api/content/${enc(page_id)}/label?name=${enc(label)}`, send("DELETE"));
    return { ok: true, page_id, removed_label: label };
  },
  {
    name: "confluence_remove_label",
    description: "Remove a single label from a Confluence page. Uses the v1 endpoint (v2 Label group is still " +
      "read-only as of 2026). Counterpart to confluence_add_label.",
    schema: z.object({
      page_id: z.string(),
      label: z.string().describe("Label name to remove (no prefix; we always use 'global')"),
    }),
  },
);

export const confluenceDeleteAttachmentTool = atlassianTool(
  async ({ attachment_id, purge, confirm }, auth) => {
    if (purge && confirm !== attachment_id) {
      return {
        error:
          `Refusing to permanently delete attachment ${attachment_id}: purge=true requires confirm to equal attachment_id. ` +
          `A purged attachment cannot be restored.`,
      };
    }
    await api(auth, `/wiki/api/v2/attachments/${enc(attachment_id)}${purge ? `?purge=true` : ""}`, send("DELETE"));
    return { ok: true, deleted_attachment_id: attachment_id, purged: !!purge };
  },
  {
    name: "confluence_delete_attachment",
    description: "Delete a Confluence attachment by id (v2). Default soft-deletes (trash, restorable). Pass " +
      "purge=true for permanent deletion, which **also requires `confirm` to equal attachment_id** as a guardrail.",
    schema: z.object({
      attachment_id: z.string(),
      purge: z.boolean().optional(),
      confirm: z.string().optional().describe("Required when purge=true; must equal attachment_id."),
    }),
  },
);

export function confluenceTextToStorage(text: string): string {
  if (text.length === 0) return "<p></p>";
  const escape = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return text
    .split(/\n{2,}/)
    .map((para) => `<p>${para.split("\n").map(escape).join("<br/>")}</p>`)
    .join("");
}

export function parseV2NextCursor(linksNext: string | undefined): string | null {
  if (!linksNext) return null;
  const m = linksNext.match(/[?&]cursor=([^&]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

/** Validates the body_text xor body_storage input pair; exits the tool call when invalid. */
function resolveBody(input: { body_text?: string; body_storage?: string }): { representation: "storage"; value: string } {
  const hasText = typeof input.body_text === "string";
  const hasStorage = typeof input.body_storage === "string";
  if (hasText && hasStorage) exit({ error: "pass exactly one of body_text or body_storage, not both" });
  if (!hasText && !hasStorage) exit({ error: "pass exactly one of body_text or body_storage" });
  if (hasStorage) {
    const s = input.body_storage!;
    if (/<\s*(script|style)[\s>]/i.test(s)) {
      exit({ error: "body_storage rejected: <script>/<style> tags are not allowed by Confluence storage format" });
    }
    return { representation: "storage", value: s };
  }
  return { representation: "storage", value: confluenceTextToStorage(input.body_text!) };
}

const SPACE_ID_CACHE_TTL_MS = 60 * 60 * 1000;
const spaceIdCache = new Map<string, { id: string; loaded: number }>();

async function resolveSpaceId(auth: AtlassianAuth, spaceKey: string): Promise<string> {
  const cacheKey = `${auth.url}|${spaceKey}`;
  const cached = spaceIdCache.get(cacheKey);
  if (cached && Date.now() - cached.loaded < SPACE_ID_CACHE_TTL_MS) return cached.id;
  const data = await atlassianFetch(
    auth,
    `/wiki/api/v2/spaces?keys=${enc(spaceKey)}&limit=1`,
  ) as { results?: Array<{ id: string; key: string }>; error?: string };
  if ("error" in data && data.error) exit({ error: data.error });
  const hit = (data.results ?? []).find((s) => s.key === spaceKey) ?? data.results?.[0];
  if (!hit?.id) exit({ error: `space key "${spaceKey}" not found` });
  spaceIdCache.set(cacheKey, { id: hit.id, loaded: Date.now() });
  return hit.id;
}

export const confluenceReadTools = [
  confluenceSearchTool, confluenceGetPageTool,
  confluenceGetPageByTitleTool, confluenceGetPageChildrenTool,
  confluenceGetPageAncestorsTool, confluenceListSpacesTool,
  confluenceGetCommentsTool, confluenceListAttachmentsTool,
  confluenceGetLabelsTool, confluenceGetAttachmentContentTool,
] as const;

export const confluenceWriteTools = [
  confluenceCreatePageTool, confluenceUpdatePageTool,
  confluenceAddCommentTool, confluenceMovePageTool,
  confluenceUploadAttachmentTool, confluenceAddLabelTool,
  confluenceDeletePageTool, confluenceUpdateCommentTool, confluenceDeleteCommentTool,
  confluenceRemoveLabelTool, confluenceDeleteAttachmentTool,
] as const;

export const confluenceExecuteTools = [] as const;

export const confluenceTools = [
  ...confluenceReadTools,
  ...confluenceWriteTools,
  ...confluenceExecuteTools,
] as const;
