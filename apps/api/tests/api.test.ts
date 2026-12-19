import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import worker from "../src/index.ts";
import { answerGraphql, route, requestUrl, requestJson } from "./support.ts";
import { github } from "../src/github.ts";
import { memoryStore } from "../dev/demo.ts";
import { fail } from "../src/repository.ts";
const env = {
  GITHUB_REPOSITORY: "u/repo",
  GITHUB_BRANCH: "main",
  GITHUB_TOKEN: "fixture",
  ACCESS_AUD: "docs",
  ACCESS_ISSUER: "https://test.invalid",
};
const req = (
  path: string,
  method = "GET",
  body?: BodyInit,
  headers: Record<string, string> = {},
) => {
  const init: RequestInit = { method, headers: { "X-Descartes-Write": "1", ...headers } };
  if (body !== undefined) init.body = body;
  return new Request("https://app.test/api/" + path, init);
};
test("create, title list, read, rename without changing ID, and reject stale edit", async () => {
  const store = memoryStore();
  const create = await route(
    req("docs", "POST", JSON.stringify({ markdown: "# 朝\n本文" })),
    store,
  );
  assert.equal(create.status, 201);
  const doc = await create.json();
  assert.deepEqual(await (await route(req("docs"), store)).json(), {
    items: [{ id: doc.id, title: "朝" }],
    next: null,
  });
  assert.deepEqual(await (await route(req("docs/" + doc.id), store)).json(), doc);
  const update = () =>
    route(req("docs/" + doc.id, "PUT", JSON.stringify({ markdown: "# 夜", sha: doc.sha })), store);
  const saved = await (await update()).json();
  assert.notEqual(saved.sha, doc.sha);
  assert.equal(saved.id, doc.id);
  assert.equal((await update()).status, 409);
  assert.equal((await store.get(doc.id)).markdown, "# 夜");
});
test("delete requires a current version and a same-origin write to a private repository", async () => {
  const store = memoryStore();
  const id = crypto.randomUUID();
  const old = await store.save(id, "# Before");
  const doc = await store.save(id, "# Current", old.sha);
  const path = "docs/" + id;
  const remove = (sha = doc.sha, headers?: Record<string, string>) =>
    route(req(path, "DELETE", JSON.stringify({ sha }), headers), store);
  assert.equal((await remove("")).status, 400);
  assert.equal((await remove(doc.sha, { "X-Descartes-Write": "0" })).status, 403);
  assert.equal((await remove(doc.sha, { Origin: "https://other.test" })).status, 403);
  assert.equal((await remove(old.sha)).status, 409);
  assert.equal((await store.get(id)).sha, doc.sha);
  assert.deepEqual(await (await remove()).json(), { deleted: true });
  assert.equal((await remove()).status, 404);
  assert.equal((await route(req(path), store)).status, 404);
  assert.deepEqual((await store.list(0)).items, []);
  assert.deepEqual((await store.search("Current")).items, []);
});
test("pin requires a valid boolean, same-origin write, updates list ETag, and ranks pinned notes first", async () => {
  const store = memoryStore();
  const alpha = await store.save(crypto.randomUUID(), "# Alpha\nshared needle");
  const zeta = await store.save(crypto.randomUUID(), "# Zeta\nshared needle");
  const before = await route(req("docs"), store);
  const etag = before.headers.get("ETag");
  assert.ok(etag);
  assert.equal(
    (await route(req("docs/" + zeta.id + "/pin", "PUT", JSON.stringify({ pinned: "yes" })), store))
      .status,
    400,
  );
  assert.equal(
    (
      await route(
        req("docs/" + zeta.id + "/pin", "PUT", JSON.stringify({ pinned: true }), {
          "X-Descartes-Write": "0",
        }),
        store,
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await route(
        req("docs/" + zeta.id + "/pin", "PUT", JSON.stringify({ pinned: true }), {
          Origin: "https://other.test",
        }),
        store,
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await route(
        req("docs/" + crypto.randomUUID() + "/pin", "PUT", JSON.stringify({ pinned: true })),
        store,
      )
    ).status,
    404,
  );
  const pinned = await route(
    req("docs/" + zeta.id + "/pin", "PUT", JSON.stringify({ pinned: true })),
    store,
  );
  assert.equal(pinned.status, 200);
  assert.deepEqual(await pinned.json(), { id: zeta.id, pinned: true });
  // Pin changes invalidate the list ETag so other apps sync the new state on refresh.
  const after = await route(req("docs", "GET", undefined, { "If-None-Match": etag }), store);
  assert.equal(after.status, 200);
  assert.notEqual(after.headers.get("ETag"), etag);
  const listed = await after.json();
  assert.deepEqual(listed.items, [
    { id: alpha.id, title: "Alpha" },
    { id: zeta.id, title: "Zeta", pinned: true },
  ]);
  assert.equal((await (await route(req("docs/" + zeta.id), store)).json()).pinned, true);
  assert.equal((await (await route(req("docs/" + alpha.id), store)).json()).pinned, undefined);
  const searched = await (await route(req("search?q=shared"), store)).json();
  assert.deepEqual(
    searched.items.map((item: { id: string; pinned?: boolean }) => [item.id, Boolean(item.pinned)]),
    [
      [zeta.id, true],
      [alpha.id, false],
    ],
  );
  const unpinned = await route(
    req("docs/" + zeta.id + "/pin", "PUT", JSON.stringify({ pinned: false })),
    store,
  );
  assert.deepEqual(await unpinned.json(), { id: zeta.id, pinned: false });
  const afterUnpin = await (await route(req("search?q=shared"), store)).json();
  assert.deepEqual(
    afterUnpin.items.map((item: { id: string }) => item.id),
    [alpha.id, zeta.id],
  );
});
test("private screenshot round trip and input boundaries", async () => {
  const store = memoryStore();
  // A one-pixel PNG, independent of the web app's artwork.
  const png = new Uint8Array(
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    ),
  );
  const uploaded = await (await route(req("assets", "POST", png), store)).json();
  const image = await route(req(uploaded.path.slice(3)), store);
  assert.equal(image.headers.get("Content-Type"), "image/png");
  assert.equal(image.headers.get("Cache-Control"), "private, max-age=31536000, immutable");
  assert.equal(image.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(image.headers.get("Content-Security-Policy"), "default-src 'none'");
  const missing = await route(req("assets/" + crypto.randomUUID() + ".png"), store);
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get("Cache-Control"), "private, no-store");
  const invalid = await route(req("assets/x.svg"), store);
  assert.equal(invalid.status, 404);
  assert.equal(invalid.headers.get("Cache-Control"), "private, no-store");
  const publicRepo = await route(req(uploaded.path.slice(3)), {
    ...store,
    privateOnly: async () => fail(403, "Repository is not private."),
  });
  assert.equal(publicRepo.status, 403);
  assert.equal(publicRepo.headers.get("Cache-Control"), "private, no-store");
  assert.deepEqual(new Uint8Array(await image.arrayBuffer()), png);
  assert.equal((await route(req("assets", "POST", "<svg/>"), store)).status, 415);
  assert.equal(
    (await route(req("assets", "POST", new Uint8Array(4 * 1024 * 1024 + 1)), store)).status,
    413,
  );
  assert.equal((await route(req("docs", "POST", '{"markdown":"text"}'), store)).status, 400);
  assert.equal(
    (await route(req("docs", "POST", "{}", { Origin: "https://other.test" }), store)).status,
    403,
  );
});
test("GitHub adapter writes UTF-8 to the specified branch and forwards the read blob SHA", async () => {
  const id = crypto.randomUUID(),
    sha = "1".repeat(40),
    markdown = "# 文書\n";
  const store = github(env, async (url, init) => {
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer fixture");
    const path = new URL(requestUrl(url)).pathname;
    if (path.endsWith("/repo")) return Response.json({ private: true });
    if (path.includes("/git/trees/"))
      return Response.json({ tree: [{ path: id + ".md", sha, type: "blob" }] });
    if (path === "/graphql") {
      assert.equal(init?.method, "POST");
      return answerGraphql(init, (oid) => (oid === sha ? markdown : null));
    }
    assert.ok(path.endsWith("/contents/docs/" + id + ".md"));
    if (init?.method === "PUT") {
      const body = requestJson(init);
      assert.equal(body.branch, "main");
      assert.equal(body.sha, sha);
      assert.equal(Buffer.from(body.content, "base64").toString(), markdown);
      return new Response(null, { status: 409 });
    }
    return Response.json({
      encoding: "base64",
      sha,
      content: Buffer.from(markdown).toString("base64"),
    });
  });
  await store.privateOnly();
  assert.deepEqual(await store.list(0), { items: [{ id, title: "文書" }], next: null });
  assert.equal((await store.get(id)).markdown, markdown);
  await assert.rejects(store.save(id, markdown, sha), { status: 409 });
  await assert.rejects(github(env, async () => Response.json({ private: false })).privateOnly(), {
    status: 403,
  });
});
test("GitHub deletion serializes with saves and invalidates the cached tree", async () => {
  const id = crypto.randomUUID();
  const sha = "1".repeat(40);
  let finishSave!: () => void;
  const saving = new Promise<void>((resolve) => (finishSave = resolve));
  let deleted = false;
  let treeReads = 0;
  const contents = "/repos/u/repo/contents/docs/" + id + ".md";
  const store = github({ ...env, GITHUB_BRANCH: "branch" }, async (url, init) => {
    const path = new URL(requestUrl(url)).pathname;
    if (path.includes("/git/trees/")) {
      treeReads++;
      return Response.json({ tree: deleted ? [] : [{ path: id + ".md", sha, type: "blob" }] });
    }
    if (path === "/graphql") return answerGraphql(init, () => "# Hello");
    assert.equal(path, contents);
    const data = requestJson(init);
    if (init?.method === "PUT") {
      await saving;
      return Response.json({ content: { sha } });
    }
    assert.equal(init?.method, "DELETE");
    assert.equal(data.branch, "branch");
    if (data.sha !== sha) return new Response(null, { status: 422 });
    deleted = true;
    return Response.json({ content: null });
  });
  const save = store.save(id, "# Hello", sha);
  const stale = store.remove(id, "2".repeat(40));
  assert.equal((await store.list(0)).items.length, 1);
  assert.equal(deleted, false);
  finishSave();
  await save;
  await assert.rejects(stale, { status: 409 });
  assert.equal((await store.list(0)).items.length, 1);
  await store.remove(id, sha);
  assert.equal(deleted, true);
  assert.deepEqual((await store.list(0)).items, []);
  assert.equal(treeReads, 3);
});
test("Access requires a valid signature, audience and expiration before repository access", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "test", alg: "RS256" };
  const server = createServer((_req, res) => res.end(JSON.stringify({ keys: [jwk] })));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const issuer = "http://127.0.0.1:" + addr.port;
    const scoped = { ...env, ACCESS_ISSUER: issuer, GITHUB_TOKEN: "" };
    const exp = Date.now() / 1000 + 60;
    function token(aud: string, end: number) {
      const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
      const body = enc({ kid: "test", alg: "RS256" }) + "." + enc({ iss: issuer, aud, exp: end });
      return body + "." + sign("sha256", Buffer.from(body), privateKey).toString("base64url");
    }
    const status = async (t: string) =>
      (await worker.fetch(req("docs", "GET", undefined, { "Cf-Access-Jwt-Assertion": t }), scoped))
        .status;
    for (const t of ["", token("other", exp), token("docs", 0), token("docs", exp) + "x"])
      assert.equal(await status(t), 401);
    assert.equal(await status(token("docs", exp)), 503);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
