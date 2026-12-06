import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import http from "node:http";
import path from "node:path";
import { tmpdir } from "node:os";
import { sync } from "./sync-obsidian.mjs";

// A whole-index write must preserve domain links, remove renamed paths, and recover after data loss.
const folder = await fs.mkdtemp(path.join(tmpdir(), "vault-sync-test-"));
const vault = path.join(folder, "Fixture");
const token = "a-valid-fixture-token-used-only-for-local-tests";
const chapter = "https://docs.example.org/guide/loops";
let rejectWrites = false;
let catalog = null;
let lastWrite;
let revision = 0;
let scope = {vault:"Fixture", defaultIncluded:true, rootIncluded:true, revision:"0", rules:[]};
let scopeError = 0;
let changeAtHead = false;
const server = http.createServer(async (req, res) => {
  if (req.url === "/api/learn/library/map") {
    res.end(JSON.stringify({ documents: [{ title: "Bombadil Handbook", chapters: [{ url: chapter + "/" }] }] }));
    return;
  }
  assert.equal(req.headers.authorization, "Bearer " + token);
  if (req.url === "/api/learn/obsidian/scope") {
    assert.equal(req.method, "GET");
    res.writeHead(scopeError || 200).end(JSON.stringify(scope));
    return;
  }
  assert.equal(req.url, "/api/learn/obsidian");
  if (req.method === "HEAD" && changeAtHead) {
    scope = { ...scope, revision: "changed", defaultIncluded:false, rootIncluded:false, rules:[] };
    changeAtHead = false;
  }
  if (req.method === "PUT" || req.method === "PATCH") {
    assert.equal(req.headers["if-match"], '"' + revision + '"');
    assert.equal(req.headers["x-obsidian-scope"], scope.revision);
    if (rejectWrites) { req.resume(); res.writeHead(503).end(); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const data = JSON.parse(bytes);
    if (req.method === "PATCH") {
      const docs = new Map(catalog.notes.map(n => [n.path, n]));
      data.removed.forEach(key => docs.delete(key));
      data.upserts.forEach(n => docs.set(n.path, n));
      catalog.notes = [...docs.values()];
    } else catalog = data;
    lastWrite = { bytes: bytes.length, method: req.method, data };
    revision++;
  }
  const etag = '"' + revision + '"';
  res.writeHead(req.headers["if-none-match"] === etag ? 304 : 200, { etag, "x-obsidian-scope": scope.revision }).end();
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
try {
  await fs.mkdir(path.join(vault, "Examples"), { recursive: true });
  await fs.mkdir(path.join(vault, ".trash"));
  await fs.mkdir(path.join(vault, ".obsidian"));
  await fs.writeFile(path.join(vault, ".trash", "Ignored.md"), "# Ignore");
  await fs.writeFile(path.join(vault, "Index.md"), "[[Example Alias]] [[Other vault only]]\n\nprivate prose stays in the vault. Property testing examples explore counterexamples. #testing\n" + chapter + "/?key=private#anchor https://secret.example.org/docs/elsewhere\n");
  await fs.writeFile(path.join(vault, "Examples", "Example.md"), "---\naliases: [Example Alias]\ntags:\n  - static-analysis\n---\n# Main loop\n## Search space\n");
  await fs.writeFile(path.join(folder, "token"), token, { mode: 0o600 });
  // The low-frequency project name occurs only as a URL slug and must survive keyword truncation.
  await fs.appendFile(path.join(vault, "Index.md"), "https://example.org/repos/bombadil\n");
  const config = path.join(folder, "config.json");
  await fs.writeFile(config, JSON.stringify({ endpoint: "http://127.0.0.1:" + server.address().port + "/api/learn/obsidian", vaultPath: vault, vault: "Fixture", tokenFile: path.join(folder, "token") }));
  const first = await sync(config);
  assert.equal(first.count, 2);
  assert.equal(first.parsed, 2);
  assert.equal(lastWrite.method, "PUT");
  assert.equal(first.bytes, lastWrite.bytes);
  const index = catalog.notes.find((note) => note.path === "Index.md");
  assert.deepEqual(index.links, ["Examples/Example.md"]);
  assert.deepEqual(index.urls, [chapter]);
  assert.ok(index.terms.includes("counterexamples"));
  assert.ok(index.terms.includes("bombadil"));
  assert.equal(index.candidates, undefined);
  assert.ok(index.tags.includes("testing"));
  assert.deepEqual(catalog.notes[0].headings, ["Main loop", "Search space"]);
  assert.ok(!JSON.stringify(catalog).includes("private prose stays in the vault"));
  assert.ok(!JSON.stringify(catalog).includes("key=private"));
  assert.ok(!JSON.stringify(catalog).includes("secret.example.org"));
  const unchanged = await sync(config);
  assert.equal(unchanged.changed, false);
  assert.equal(unchanged.parsed, 0);
  assert.equal(unchanged.bytes, 0);
  // Also cover upgrading from the previous full-snapshot helper with an unacknowledged new edit.
  await fs.unlink(path.join(folder, "acknowledged.json"));
  await fs.appendFile(path.join(vault, "Index.md"), "\n## One-note change");
  const single = await sync(config);
  assert.equal(lastWrite.method, "PATCH");
  assert.deepEqual(lastWrite.data.upserts.map(n => n.path), ["Index.md"]);
  assert.deepEqual(lastWrite.data.removed, []);
  assert.equal(single.bytes, lastWrite.bytes);
  assert.ok(single.bytes < first.bytes);
  console.log("Fixture initial metadata bytes", first.bytes, "single-note patch bytes", single.bytes);
  await fs.rename(path.join(vault, "Examples", "Example.md"), path.join(vault, "Examples", "Renamed.md"));
  await fs.appendFile(path.join(vault, "Index.md"), "\n## Updated heading");
  rejectWrites = true;
  await assert.rejects(sync(config), /503/);
  assert.ok(catalog.notes.some((note) => note.path === "Examples/Example.md"));
  rejectWrites = false;
  await sync(config);
  assert.equal(lastWrite.method, "PATCH");
  assert.deepEqual(lastWrite.data.removed, ["Examples/Example.md"]);
  assert.deepEqual(lastWrite.data.upserts.map(n => n.path).sort(), ["Examples/Renamed.md", "Index.md"]);
  assert.deepEqual(catalog.notes.find((note) => note.path === "Index.md").links, ["Examples/Renamed.md"]);
  assert.ok(catalog.notes.find((note) => note.path === "Index.md").headings.includes("Updated heading"));
  revision = 0; catalog = null;
  assert.ok((await sync(config)).changed);
  assert.equal(catalog.notes.length, 2);
  assert.equal(lastWrite.method, "PUT");
  await fs.unlink(path.join(vault, "Examples", "Renamed.md"));
  assert.equal((await sync(config)).count, 1);
  assert.deepEqual(catalog.notes[0].links, []);

  const privatePath = path.join(vault, "Examples/Diary.md");
  const privateText = "# Diary\nPrivate fixture phrase";
  const shared = "Cafe\u0301";
  await fs.mkdir(path.join(vault, "Examples", shared));
  await fs.mkdir(path.join(vault, "Examples-archive"));
  await fs.writeFile(privatePath, privateText);
  const privateMtime = (await fs.stat(privatePath, { bigint:true })).mtimeNs;
  await fs.writeFile(path.join(vault, "Examples", shared, "Public.md"), "# Public\n[[Examples/Diary]]");
  await fs.writeFile(path.join(vault, "Examples-archive/Other.md"), "# Other");
  await fs.appendFile(path.join(vault, "Index.md"), "\n[[Examples/Diary]]");
  await sync(config);
  assert.deepEqual(catalog.notes.find(n => n.path === "Index.md").links, ["Examples/Diary.md"]);
  await fs.writeFile(path.join(vault, "Examples/.Unavailable.md.icloud"), "placeholder");

  scope = {...scope, revision:"1", rules:[{path:"Examples", included:false}, {path:"Examples/Café", included:true}]};
  await sync(config);
  assert.deepEqual(catalog.notes.map(n => n.path.normalize("NFC")).sort(), ["Examples-archive/Other.md","Examples/Café/Public.md","Index.md"]);
  assert(catalog.notes.every(n => n.links.length === 0));
  assert(!JSON.stringify(lastWrite.data).includes("Diary"));
  assert(!JSON.stringify(lastWrite.data).includes("Unavailable"));
  const cache = JSON.parse(await fs.readFile(path.join(folder, "cache.json")));
  assert(!Object.hasOwn(cache.files, "Examples/Diary.md"));
  assert.equal(await fs.readFile(privatePath, "utf8"), privateText);
  assert.equal((await fs.stat(privatePath, { bigint:true })).mtimeNs, privateMtime);
  scope = {...scope, revision:"2", defaultIncluded:false, rootIncluded:true, rules:[]};
  await sync(config);
  assert.deepEqual(catalog.notes.map(n => n.path), ["Index.md"]);
  scopeError = 404;
  const lastRevision = revision;
  await assert.rejects(sync(config), /scope HTTP 404/);
  scopeError = 0;
  scope.vault = "Different vault";
  await assert.rejects(sync(config), /Invalid vault sync scope/);
  scope.vault = "Fixture";
  await fs.appendFile(path.join(vault, "Index.md"), "\n## Concurrent edit");
  changeAtHead = true;
  await assert.rejects(sync(config), /scope changed during scan/);
  assert.equal(revision, lastRevision);
  await sync(config);
  assert.deepEqual(catalog.notes, []);

  // Opt back in for a nested directory without permitting records or unknown placeholders in its parent.
  scope = {...scope, revision:"3", rules:[{path:"Examples/Café", included:true}]};
  await sync(config);
  assert.deepEqual(catalog.notes.map(n => n.path.normalize("NFC")), ["Examples/Café/Public.md"]);
  scope = {...scope, revision:"4", rules:[{path:"Examples", included:true}]};
  await assert.rejects(sync(config), /note is unavailable/);
  assert.deepEqual(catalog.notes.map(n => n.path.normalize("NFC")), ["Examples/Café/Public.md"]);
  await fs.unlink(path.join(vault, "Examples/.Unavailable.md.icloud"));
  await sync(config);
  assert.deepEqual(catalog.notes.find(n => n.path.endsWith("Public.md")).links, ["Examples/Diary.md"]);
  assert.equal(await fs.readFile(privatePath, "utf8"), privateText);
  console.log("Vault updates, scoped scans, nested overrides, stale scope rejection, unchanged originals and repair passed.");
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(folder, { recursive: true, force: true });
}
