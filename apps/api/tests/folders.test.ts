import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { client } from "@descartes/shared";
import { memoryStore } from "../dev/demo.ts";
import { parseFolders } from "../src/folders.ts";
import { route } from "./support.ts";

test("deleting メモ removes only the filter and creating it again restores unfiled notes", async () => {
  const store = memoryStore();
  const api = client("https://app.test", {}, async (input, init) =>
    route(new Request(input, init), store),
  );
  const doc = await api.save("# 記録\n\n本文");
  const remove = { type: "delete", id: "root", previous: "メモ" } as const;
  await assert.rejects(api.changeFolder({ ...remove, previous: "other" }), { status: 409 });
  await assert.rejects(api.changeFolder({ ...remove, id: "" }), { status: 400 });
  await assert.rejects(api.changeFolder({ ...remove, type: "rename", name: "other" }), {
    status: 400,
  });
  const deleted = await api.changeFolder(remove);
  assert.equal(deleted.memoHidden, true);
  await assert.rejects(api.changeFolder(remove), { status: 409 });
  assert.deepEqual(
    (await api.search("本文")).items.map((item) => item.id),
    [doc.id],
  );
  assert.equal((await api.get(doc.id)).sha, doc.sha);
  const restored = await api.changeFolder({ type: "create", name: " メモ " });
  assert.deepEqual(restored, { folders: [], assignments: {} });
  assert.deepEqual(
    (await api.search("本文", undefined, undefined, "root")).items.map((item) => item.id),
    [doc.id],
  );
  assert.throws(() => parseFolders(JSON.stringify({ ...deleted, memoHidden: "false" })), {
    status: 502,
  });
});

test("folder routes require a write header and validate names, destinations and stored assignments", async () => {
  const store = memoryStore();
  const url = "https://app.test";
  const api = client(url, {}, async (input, init) => route(new Request(input, init), store));
  const blocked = await route(
    new Request(url + "/api/folders", { method: "PUT", body: '{"type":"create","name":"test"}' }),
    store,
  );
  assert.equal(blocked.status, 403);
  for (const name of ["", " ", "/", "すべて", "メモ", "A\\B", "a".repeat(81)])
    await assert.rejects(api.changeFolder({ type: "create", name }), { status: 400 });
  const created = await api.changeFolder({ type: "create", name: "  日記  " });
  const folder = created.folders[0]!.id;
  assert.equal(created.folders[0]!.name, "日記");
  await assert.rejects(api.changeFolder({ type: "create", name: "日記" }), { status: 409 });
  const doc = await api.save("# 記録\n\n本文", undefined, { folder });
  assert.equal((await api.folders()).assignments[doc.id], folder);
  assert.equal((await api.search("本文", undefined, undefined, folder)).items.length, 1);
  assert.equal((await api.search("本文", undefined, undefined, "root")).items.length, 0);
  await assert.rejects(api.save("# nope", undefined, { folder: "../bad" }), { status: 400 });
  await api.remove(doc);
  assert.deepEqual((await api.folders()).assignments, {});
  assert.throws(
    () => parseFolders(JSON.stringify({ folders: [], assignments: { [doc.id]: folder } })),
    { status: 502 },
  );
});
