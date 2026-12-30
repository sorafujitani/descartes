import { Hono, type Context } from "hono";
import { defineHandler, type DefineHandler } from "hono/handler";
import { titleOf, uuid } from "@descartes/shared";
import type { ApiEnv } from "./api-middleware.ts";
import { folderChange, folderScope } from "./folders.ts";
import { jsonBody, privateHeaders } from "./http.ts";
import { fail } from "./repository.ts";

const validId = new RegExp("^" + uuid + "$");
const validSha = /^[a-f0-9]{40}$/;
const defineDocumentHandler: DefineHandler<ApiEnv, string> = defineHandler;
const documentPath = "/docs/:id";
export const documents = new Hono<ApiEnv>();

function cursorOf(raw = "0") {
  if (!/^\d+$/.test(raw)) fail(400, "Invalid cursor.");
  const cursor = Number(raw);
  if (!Number.isSafeInteger(cursor)) fail(400, "Invalid cursor.");
  return cursor;
}

function documentId(id: string) {
  if (!validId.test(id)) fail(404, "Not found.");
  return id;
}

function versionOf(data: unknown) {
  if (
    !data ||
    typeof data !== "object" ||
    !("sha" in data) ||
    typeof data.sha !== "string" ||
    !validSha.test(data.sha)
  )
    fail(400, "Missing version.");
  return data.sha;
}

async function save(c: Context<ApiEnv>, id?: string) {
  return c.get("metrics").measure("save", async () => {
    if (id) documentId(id);
    const data = await jsonBody(c.req.raw, 768 * 1024);
    if (
      !data ||
      typeof data !== "object" ||
      !("markdown" in data) ||
      typeof data.markdown !== "string" ||
      !titleOf(data.markdown)
    )
      fail(400, "1行目に「# タイトル」を入力してください。");

    const sha = id ? versionOf(data) : undefined;
    const folder = "folder" in data ? folderScope(data.folder) : undefined;
    if (id && folder) fail(400, "Use the move operation to change folders.");
    const doc = await c.get("store").save(id ?? crypto.randomUUID(), data.markdown, sha, folder);
    return c.json(doc, id ? 200 : 201);
  });
}

documents.get(
  "/folders",
  defineDocumentHandler((c: Context<ApiEnv>) =>
    c.get("metrics").measure("folders", () => c.get("store").folders()),
  ),
);
documents.put(
  "/folders",
  defineDocumentHandler(async (c: Context<ApiEnv>) => {
    const change = folderChange(await jsonBody(c.req.raw, 2048));
    return c.get("metrics").measure("folders", () => c.get("store").changeFolder(change));
  }),
);

documents.get("/docs", async (c) => {
  const cursor = cursorOf(c.req.query("cursor"));
  const page = await c.get("metrics").measure("list", () => c.get("store").list(cursor));
  if (cursor !== 0 || page.next !== null) return c.json(page);

  // Hash the exact bytes sent for a complete list so unchanged responses can omit the body.
  const text = JSON.stringify(page);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const etag =
    '"' +
    Array.from(new Uint8Array(digest).subarray(0, 16), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("") +
    '"';
  const headers = { ...privateHeaders, ETag: etag };
  // Cloudflare weakens the ETag (W/"…") when it compresses the response, so compare weakly.
  const matches = (c.req.header("If-None-Match") ?? "")
    .split(",")
    .some((tag) => tag.trim().replace(/^W\//, "") === etag);
  if (matches) return new Response(null, { status: 304, headers });
  return new Response(text, { headers: { ...headers, "Content-Type": "application/json" } });
});

documents.get(
  "/search",
  defineDocumentHandler(async (c: Context<ApiEnv>) => {
    const query = (c.req.query("q") ?? "").trim();
    if (query.length > 200) fail(400, "Search query is too long.");
    const cursor = cursorOf(c.req.query("cursor"));
    const folder = folderScope(c.req.query("folder"));
    return query
      ? c.get("metrics").measure("search", () => c.get("store").search(query, cursor, folder))
      : { items: [], next: null };
  }),
);

documents.get(
  documentPath,
  defineDocumentHandler(async (c: Context<ApiEnv, typeof documentPath>) => {
    const id = documentId(c.req.param("id"));
    return c.get("metrics").measure("read", () => c.get("store").get(id));
  }),
);
documents.post("/docs", (c) => save(c));
documents.put(documentPath, (c) => save(c, c.req.param("id")));

const pinPath = "/docs/:id/pin";
documents.put(
  pinPath,
  defineDocumentHandler(async (c: Context<ApiEnv, typeof pinPath>) => {
    const id = documentId(c.req.param("id"));
    const data = await jsonBody(c.req.raw, 256);
    if (
      !data ||
      typeof data !== "object" ||
      !("pinned" in data) ||
      typeof data.pinned !== "boolean"
    )
      fail(400, "Invalid pin state.");
    const { pinned } = data;
    return c.get("metrics").measure("pin", () => c.get("store").pin(id, pinned));
  }),
);
documents.delete(
  documentPath,
  defineDocumentHandler(async (c: Context<ApiEnv, typeof documentPath>) => {
    const id = documentId(c.req.param("id"));
    const sha = versionOf(await jsonBody(c.req.raw, 256));
    await c.get("metrics").measure("delete", () => c.get("store").remove(id, sha));
    return c.json({ deleted: true });
  }),
);
