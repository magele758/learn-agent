import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startReader } from "../src/reading/server.ts";
import { sync } from "./sync-obsidian.mjs";

const folder = await fs.mkdtemp(path.join(os.tmpdir(), "scope-integration-"));
const serverDir = path.join(folder, "reader");
const data = path.join(serverDir, "data");
const vault = path.join(folder, "Temporary Vault");
const config = path.join(folder, "mac-config.json");
const vaultName = path.basename(vault);
const syncKey = "isolated-obsidian-fixture-write-token-only";
const clipKey = "isolated-clip-fixture-write-token-only";
const hidden = [
  { file: "Logs/Amber.md", term: "Thermocline", status: "confirmed" },
  { file: "Logs/Brass.md", term: "Halocline", status: "dismissed" },
  { file: "Logs/Copper.md", term: "Pycnocline", status: "pending" },
];
const other = "Logs-archive/Blue.md";
const index = "Guide.md";
const book = "doc-fixture-ocean-atlas";
const course = {
  id: "ocean",
  title: "Ocean sampling",
  documentIds: [book],
  stages: [{ title: "Read the atlas", documentIds: [book] }],
};
let app;

async function createApp() {
  app = await startReader({
    dir: serverDir,
    port: 0,
    complete: () => {
      throw Error("unexpected model call");
    },
  });
  await fs.writeFile(
    config,
    JSON.stringify({
      endpoint: new URL("api/learn/obsidian", app.url),
      vaultPath: vault,
      vault: vaultName,
      tokenFile: path.join(folder, "mac-key"),
    }),
  );
}
async function request(route, method = "GET", body, headers = {}) {
  const resp = await fetch(new URL("api/learn/" + route, app.url), {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body && JSON.stringify(body),
  });
  assert(resp.ok, `${method} ${route} returned ${resp.status}: ${await resp.clone().text()}`);
  return resp.json();
}
async function saveScope(rules) {
  const scope = await request("obsidian/scope");
  return request(
    "obsidian/scope",
    "POST",
    {
      vault: scope.vault,
      revision: scope.revision,
      defaultIncluded: true,
      rootIncluded: true,
      rules,
    },
    { origin: new URL(app.url).origin },
  );
}
async function readOriginals() {
  return Promise.all(
    [index, other, ...hidden.map((n) => n.file)].map(async (name) => {
      const file = path.join(vault, name);
      return [await fs.readFile(file, "utf8"), (await fs.stat(file, { bigint: true })).mtimeNs];
    }),
  );
}
async function jsonFiles() {
  const files = (await fs.readdir(data, { recursive: true })).filter((f) => f.endsWith(".json"));
  return Promise.all(files.map(async (f) => [f, await fs.readFile(path.join(data, f), "utf8")]));
}
try {
  for (const dir of [
    path.join(vault, ".obsidian"),
    path.join(vault, "Logs"),
    path.join(vault, "Logs-archive"),
    ...["obsidian", "learning-clips", "learning-topics", "reading/documents"].map((n) => path.join(data, n)),
  ]) {
    await fs.mkdir(dir, { recursive: true });
  }
  await fs.writeFile(path.join(folder, "mac-key"), syncKey);
  await fs.writeFile(path.join(data, "obsidian", "sync-token"), syncKey);
  await fs.writeFile(path.join(data, "learning-clips", "write-token"), clipKey);
  for (const n of hidden) {
    await fs.writeFile(path.join(vault, n.file), `# ${n.term}\n\nPrivate original ${n.file}.\n`);
  }
  await fs.writeFile(
    path.join(vault, index),
    "# Reading guide\n\n" +
      [...hidden.map((n) => n.file), other].map((f) => "[[" + f.slice(0, -3) + "]]").join(" "),
  );
  await fs.writeFile(path.join(vault, other), "# Thermocline\n\nRetain this measurement.");
  await fs.writeFile(
    path.join(data, "reading/documents", book + ".json"),
    JSON.stringify({
      id: book,
      title: "Ocean atlas",
      kind: "pdf",
      sourcePath: "fixture.pdf",
      importedAt: "2025-01-01T00:00:00.000Z",
      pages: [{ page: 1, text: "A measurement atlas." }],
    }),
  );
  await fs.writeFile(
    path.join(data, "learning-topics", "ocean.json"),
    JSON.stringify({
      ...course,
      vault: vaultName,
      hubPath: hidden[0].file,
    }),
  );
  const originals = await readOriginals();
  await createApp();
  await sync(config);
  const previous = await request("obsidian");
  const scope = await request("obsidian/scope");
  assert(scope.directories.includes("Logs") && scope.directories.includes("Logs-archive"));
  assert.equal(previous.notes.length, 5);
  assert.equal(previous.notes.find((n) => n.path === index).links.length, 4);
  assert((await request("topics")).topics[0].notePaths.includes(hidden[0].file));

  const privateIds = [];
  let retainedId;
  for (const note of hidden) {
    await request(
      "clips",
      "POST",
      {
        title: note.term,
        url: "https://example.org/" + note.term,
        quote: note.term + " describes an ocean boundary.",
      },
      { authorization: "Bearer " + clipKey },
    );
    const views = (await request("clip-links")).links;
    const link = views.find((r) => r.targetId === note.file && r.targetKind === "note");
    assert.equal(link?.status, "pending", "missing initial candidate " + note.file);
    privateIds.push(link.id);
    if (note.status !== "pending") await request("clip-links/" + link.id, "POST", { status: note.status });
    const keep = views.find((r) => r.targetId === other);
    if (keep && !retainedId) {
      retainedId = keep.id;
      await request("clip-links/" + keep.id, "POST", { status: "confirmed" });
    }
  }
  assert(retainedId);
  const before = await jsonFiles();
  assert(before.some(([file]) => file.endsWith(privateIds[0] + ".json")));
  assert(before.some(([file]) => file.endsWith(privateIds[1] + ".json")));
  const updated = await saveScope([{ path: "Logs", included: false }]);

  // Inspect the files before a worker or a graph read could rebuild them on demand.
  const cleaned = await jsonFiles();
  for (const [name, bytes] of cleaned) {
    for (const n of hidden) {
      for (const needle of [n.file, encodeURIComponent(n.file)])
        assert(!bytes.includes(needle), name + " kept a hidden target");
    }
    for (const id of privateIds)
      assert(!name.includes(id) && !bytes.includes(id), name + " kept a decision or link");
  }
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(data, "learning-topics", "ocean.json"))), course);
  const saved = await request("obsidian");
  assert.deepEqual(saved.notes.map((n) => n.path).sort(), [index, other].sort());
  assert.deepEqual(saved.notes.find((n) => n.path === index).links, [other]);
  assert(!JSON.stringify(await request("topics")).includes(hidden[0].file));
  const stale = await fetch(new URL("api/learn/obsidian", app.url), {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      authorization: "Bearer " + syncKey,
      "X-Obsidian-Scope": scope.revision,
      "If-Match": '"' + saved.revision + '"',
    },
    body: JSON.stringify({ vault: vaultName, notes: previous.notes }),
  });
  assert.equal(stale.status, 412);
  const allowed = (await request("clip-links")).links;
  assert.equal(allowed.find((l) => l.id === retainedId)?.status, "confirmed");
  assert(allowed.every((l) => !privateIds.includes(l.id)));
  assert.equal((await sync(config)).count, 2);
  assert.deepEqual(await readOriginals(), originals);
  await app.close();
  app = undefined;
  await createApp();
  assert.equal((await request("obsidian/scope")).revision, updated.revision);
  assert.equal((await request("obsidian")).notes.length, 2);

  await saveScope([]);
  await sync(config);
  const restored = (await request("clip-links")).links;
  for (const id of privateIds) assert.equal(restored.find((l) => l.id === id)?.status, "pending");
  assert.equal(restored.find((l) => l.id === retainedId)?.status, "confirmed");
  assert.deepEqual(await readOriginals(), originals);
  console.log(
    "Worker, API, persisted directory exclusions, deletion of all review states, stale writer refusal, opt-in and unchanged original files verified.",
  );
} finally {
  await app?.close();
  await fs.rm(folder, { recursive: true, force: true });
}
