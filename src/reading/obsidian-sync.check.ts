import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { get } from "node:http";
import os from "node:os";
import path from "node:path";
import { startReader } from "./server.ts";

const dir = await mkdtemp(path.join(os.tmpdir(), "learn-vault-sync-"));
const folder = path.join(dir, "data", "obsidian");
const token = randomBytes(32).toString("hex");
const headers = { "content-type": "application/json", authorization: "Bearer " + token };
const emptyEnv = ["LEARN_OBSIDIAN_SYNC_TOKEN", "LEARN_OBSIDIAN_ALLOWED_PEERS"] as const;
const priorEnv = emptyEnv.map((k) => process.env[k]);
for (const key of emptyEnv) delete process.env[key];
await mkdir(folder, { recursive: true });
await writeFile(path.join(folder, "sync-token"), token + "\n", { mode: 0o600 });
let reader = await startReader({ dir, port: 0 });
let url = new URL("api/learn/obsidian", reader.url);
const data = {
  vault: "Example",
  notes: [{
    path: "Engineering/Methods.md", title: "Methods", links: [], terms: ["harness"], body: "PRIVATE FULL TEXT",
    urls: ["https://docs.example.com/guide?q=private#section", "https://user:pw@docs.example.org/page"],
  }],
};
const payload = JSON.stringify(data);
async function put(body = payload, extra: Record<string, string> = {}) {
  return fetch(url, { method: "PUT", headers: { ...headers, ...extra }, body });
}
try {
  assert.deepEqual(await (await fetch(url)).json(), { vault: "", notes: [], revision: "", syncedAt: null });
  assert.equal((await fetch(url, { method: "PUT", body: payload })).status, 401);
  assert.equal((await put(payload, { authorization: "Bearer invalid" })).status, 401);
  assert.equal((await put(payload, { origin: "https://other.example" })).status, 403);
  assert.equal((await fetch(url, { headers: { "sec-fetch-site": "same-site" } })).status, 403);
  const foreignHost = await new Promise((resolve, reject) => {
    get(url, { headers: { host: "foreign.invalid" } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on("error", reject);
  });
  assert.equal(foreignHost, 403);
  assert.equal((await fetch(url, { headers: { "x-forwarded-for": "127.0.0.1" } })).status, 403);
  const saved = await put();
  assert.equal(saved.status, 200);
  const first = await saved.json();
  assert.equal((await stat(path.join(folder, "index.json"))).mode & 0o777, 0o600);
  assert.deepEqual(await (await put()).json(), first);
  const read = await fetch(url);
  assert.match(read.headers.get("cache-control")!, /must-revalidate/);
  const index = await read.json();
  assert.equal(index.vault, "Example");
  assert.equal(index.notes[0].body, undefined);
  assert.equal((await readFile(path.join(folder, "index.json"), "utf8")).includes("PRIVATE FULL TEXT"), false);
  assert.deepEqual(index.notes[0].urls, ["https://docs.example.com/guide"]);
  const tag = read.headers.get("etag")!;
  assert.equal((await fetch(url, { headers: { "if-none-match": tag } })).status, 304);
  assert.equal((await fetch(url, { method: "HEAD" })).headers.get("etag"), tag);
  assert.equal((await put('{')).status, 400);
  const bad = { ...data, notes: [{ ...data.notes[0], path: "../Private.md" }] };
  assert.equal((await put(JSON.stringify(bad))).status, 400);
  assert.equal((await put(JSON.stringify({ ...data, notes: [...data.notes, ...data.notes] }))).status, 400);
  assert.equal((await put(payload, { "content-type": "text/plain" })).status, 415);
  const replacement = { ...data.notes[0], path: "Engineering/Renamed.md" };
  const delta = { vault: data.vault, upserts: [replacement], removed: [data.notes[0].path] };
  const patch = (body: unknown, version?: string) => fetch(url, { method: "PATCH",
    headers: { ...headers, ...(version ? { "if-match": version } : {}) }, body: JSON.stringify(body) });
  assert.equal((await fetch(url, { method: "PATCH", body: JSON.stringify(delta) })).status, 401);
  assert.equal((await patch(delta)).status, 428);
  assert.equal((await patch(delta, '"stale"')).status, 412);
  assert.equal((await patch({ ...delta, removed: [replacement.path] }, tag)).status, 400);
  assert.equal((await patch({ ...delta, vault: "Wrong vault" }, tag)).status, 412);
  const applied = await patch(delta, tag);
  assert.equal(applied.status, 200);
  const newTag = applied.headers.get("etag")!;
  assert.notEqual(newTag, tag);
  assert.equal((await patch(delta, tag)).status, 412);
  const updated = await (await fetch(url)).json();
  assert.deepEqual(updated.notes.map((note: { path: string }) => note.path), [replacement.path]);
  assert.equal(updated.notes[0].body, undefined);
  assert.equal((await patch(delta, newTag)).headers.get("etag"), newTag);
  const restoring = await Promise.all([patch({ vault: data.vault, upserts: data.notes, removed: [replacement.path] }, newTag), put(payload, { "if-match": newTag })]);
  assert.deepEqual(restoring.map((r) => r.status).sort(), [200, 412]);
  assert.equal((await fetch(url, { method: "HEAD" })).headers.get("etag"), tag);
  const withMore = (suffix: string) => JSON.stringify({ ...data, notes: Array.from({ length: 100 }, (_, i) => ({
    ...data.notes[0], path: "Folder/" + i + suffix + ".md",
  })) });
  const race = await Promise.all(["A", "B"].map((s) => put(withMore(s), { "if-match": tag })));
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 412]);
  const after = await fetch(url, { headers: { "accept-encoding": "gzip" } });
  assert.equal(after.headers.get("content-encoding"), "gzip");
  assert.equal((await after.json()).notes.length, 100);
  const cached = await fetch(url, { headers: { "if-none-match": after.headers.get("etag")! } });
  assert.equal(cached.status, 304);
  await reader.close();
  reader = await startReader({ dir, port: 0 });
  url = new URL("api/learn/obsidian", reader.url);
  assert.equal((await (await fetch(url)).json()).notes.length, 100);
  assert.equal((await fetch(url, { method: "DELETE" })).status, 401);
  assert.equal((await fetch(url, { method: "DELETE", headers })).status, 200);
  assert.equal((await (await fetch(url)).json()).vault, "");

  const lan = Object.values(os.networkInterfaces()).flat().find((i) => i?.family === "IPv4" && !i.internal);
  if (lan) {
    await reader.close();
    reader = await startReader({ dir, host: lan.address, port: 0 });
    url = new URL("api/learn/obsidian", reader.url);
    assert.equal((await fetch(url)).status, 403);
    assert.equal((await put()).status, 403);
    await writeFile(path.join(folder, "allowed-peers"), lan.address + "\n");
    assert.equal((await put()).status, 200);
    assert.equal((await (await fetch(url)).json()).vault, "Example");
  }
  console.log("ok: private peers, authenticated snapshot writes, redaction, retry, concurrency, cache and persistence");
} finally {
  await reader.close();
  await rm(dir, { recursive: true, force: true });
  emptyEnv.forEach((key, index) => {
    const value = priorEnv[index];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  });
}
