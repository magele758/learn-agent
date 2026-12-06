import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startReader } from "./server.ts";
import { loadGraph, saveGraph, GRAPH_FILE } from "../graph/store.ts";

const dir = await mkdtemp(path.join(os.tmpdir(), "topic-privacy-"));
const index = path.join(dir, "data", "obsidian");
await mkdir(index, { recursive: true });
const note = {
  title: "Ocean course",
  path: "Ocean course.md",
  tags: ["learning-topic"],
  aliases: [],
  headings: ["Thermocline"],
  urls: [],
  terms: ["thermocline"],
  links: [],
};
await writeFile(
  path.join(index, "index.json"),
  JSON.stringify({ vault: "Fixture", revision: "abc", syncedAt: new Date().toISOString(), notes: [note] }),
);
const key = "test-key-for-an-isolated-clip-writer-01234";
await mkdir(path.join(dir, "data", "learning-clips"), { recursive: true });
await writeFile(path.join(dir, "data", "learning-clips", "write-token"), key);
let modelCalls = 0;
const app = await startReader({
  dir,
  port: 0,
  complete: async () => {
    modelCalls++;
    throw new Error("unexpected model call");
  },
});
const url = (name: string) => new URL("api/learn/" + name, app.url);
try {
  for (const pathname of ["topics", "clip-links", "obsidian", "sessions", "library", "graph"]) {
    assert.equal(
      (await fetch(url(pathname), { headers: { origin: "https://external.example" } })).status,
      403,
    );
  }
  for (const pathname of ["", "learn", "learn/source", "document.pdf", "api/highlights"]) {
    assert.equal(
      (await fetch(new URL(pathname, app.url), { headers: { "sec-fetch-site": "cross-site" } })).status,
      403,
    );
  }
  const topics = await (await fetch(url("topics"))).json();
  assert.equal(topics.topics.length, 1);
  assert.deepEqual(topics.topics[0].notePaths, ["Ocean course.md"]);
  const clip = await fetch(url("clips"), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + key },
    body: JSON.stringify({
      url: "https://manual.example/thermocline",
      title: "Thermocline",
      quote: "The thermocline marks a distinct vertical temperature gradient.",
    }),
  });
  assert.equal(clip.status, 201);
  const receipt = await clip.json();
  assert.equal(receipt.matchingStatus, "ready");
  assert(Number.isInteger(receipt.pendingCount));
  assert(!JSON.stringify(receipt).includes("Ocean course.md"));
  assert(!("links" in receipt));
  assert.equal(modelCalls, 0);

  const original = JSON.stringify(await loadGraph(dir, "old-demo"));
  const legacy = path.join(dir, "data", "graph.json");
  await writeFile(legacy, original);
  const previous = await loadGraph(dir);
  assert.equal(previous.topic, "old-demo");
  await saveGraph(dir, { ...previous, topic: "my private topic" });
  assert.equal(await readFile(legacy, "utf8"), original);
  assert.equal(JSON.parse(await readFile(path.join(dir, GRAPH_FILE), "utf8")).topic, "my private topic");
  console.log(
    "Verified topic lookup, device/origin isolation, private graph migration and metadata-only clip matching.",
  );
} finally {
  await app.close();
  await rm(dir, { recursive: true, force: true });
}
