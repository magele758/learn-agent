import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ensureClipLinks, listClipLinks, reviewClipLink, type ClipLinkTopic } from "./clip-links.ts";
import { saveClip } from "./clips.ts";
import { documentPath } from "./import-pdf.ts";

const dir = await mkdtemp(path.join(os.tmpdir(), "learn-clip-links-"));
const doc = "web-fixture";
const original = "https://example.org/rdf/";
const vaultFile = path.join(dir, "data/obsidian/index.json");
const note = (name: string, headings: string[], terms: string[], urls: string[] = []) => ({
  path: name + ".md",
  title: name,
  aliases: [],
  tags: [],
  headings,
  terms,
  urls,
});
const notes = [
  note("我的本体建模", ["RDFS", "OWL"], ["domain", "range", "interface"]),
  note("学习课题索引", [], [], [original]),
  note("晚饭", ["菜谱"], ["蒸鱼"]),
  note("另一页面的索引", [], [], [original + "?edition=other"]),
];
const topic: ClipLinkTopic = {
  id: "ontology",
  title: "Ontology 学习课题",
  documentIds: [doc],
  terms: ["RDFS"],
  vault: "Notes",
  notePaths: [notes[0].path, notes[2].path],
};
async function writeSnapshot(items: typeof notes) {
  await writeFile(
    vaultFile,
    JSON.stringify({ vault: "Notes", notes: items, revision: "r", syncedAt: "now" }),
  );
}
try {
  await mkdir(path.dirname(vaultFile), { recursive: true });
  await mkdir(path.dirname(documentPath(dir, doc)), { recursive: true });
  await writeFile(
    documentPath(dir, doc),
    JSON.stringify({
      title: "RDF Schema 1.1",
      kind: "web",
      id: doc,
      sourceUrl: original,
      importedAt: new Date().toISOString(),
      pages: [
        {
          page: 1,
          title: "RDF Schema 1.1",
          text: "RDFS domain and range",
          order: 0,
          path: [],
          url: original,
          blocks: [
            { kind: "heading", text: "RDFS Properties", level: 2 },
            { kind: "heading", text: "Introduction", level: 1 },
            { kind: "heading", text: "Class-based Targets", level: 3 },
            { kind: "heading", text: "Property Shapes", level: 2 },
          ],
        },
      ],
    }),
  );
  await writeSnapshot(notes);
  const body = {
    url: original + "?utm_source=test#ch_properties",
    title: "RDF Schema 1.1",
    quote:
      "The basic facilities provided by rdfs:domain and rdfs:range do not provide any direct way to indicate property restrictions that are local to a class.",
  };
  const { clip } = await saveClip(dir, body);
  const [initial, parallel] = await Promise.all([
    ensureClipLinks(dir, clip, [topic]),
    listClipLinks(dir, [topic], clip.id),
  ]);
  assert.deepEqual(initial, parallel);
  assert(initial.every((l) => l.status === "pending" && l.evidence.length >= 2 && l.clipId === clip.id));
  const topicLink = initial.find((l) => l.targetId === topic.id)!;
  const wiki = initial.find((l) => l.targetId === notes[0].path)!;
  const citation = initial.find((l) => l.targetId === notes[1].path)!;
  assert.match(topicLink.reason, /已.*收录/);
  assert(topicLink.evidence.some((e) => e.quote === original && e.url.includes(doc)));
  assert(wiki.evidence.some((e) => e.label === "笔记小标题" && e.quote === "RDFS"));
  assert(wiki.evidence.some((e) => e.quote.includes("rdfs:domain") && e.url.includes(clip.id)));
  assert(citation.evidence.some((e) => e.quote === original && e.url.startsWith("obsidian://open?")));
  assert(!initial.some((l) => l.targetId === notes[2].path || l.targetId === notes[3].path));
  assert.deepEqual(await ensureClipLinks(dir, (await saveClip(dir, body)).clip, [topic]), initial);
  await Promise.all([
    reviewClipLink(dir, wiki.id, "confirmed"),
    reviewClipLink(dir, topicLink.id, "dismissed"),
  ]);
  assert.equal((await listClipLinks(dir, [topic])).find((l) => l.id === wiki.id)?.status, "confirmed");
  await writeSnapshot([...notes, note("额外", [], [])]);
  const edited = await listClipLinks(dir, [topic]);
  assert.equal(edited.find((l) => l.id === wiki.id)?.status, "confirmed");
  assert.equal(edited.find((l) => l.id === topicLink.id)?.status, "dismissed");
  assert.equal((await reviewClipLink(dir, topicLink.id, "pending")).status, "pending");
  await rm(vaultFile);
  assert.deepEqual(
    (await ensureClipLinks(dir, clip, [topic])).map((l) => l.targetKind),
    ["topic"],
  );
  await writeSnapshot(notes);
  assert.equal(
    (await ensureClipLinks(dir, clip, [topic])).find((l) => l.id === wiki.id)?.status,
    "confirmed",
  );
  // The path itself still mentions ontology, so use an Orchard-only clip against an identically named known note.
  const orchard = note("Experiment", ["Pomology"], []);
  await writeSnapshot([orchard]);
  const { clip: fruit } = await saveClip(dir, {
    url: "https://example.org/fruit",
    title: "Pomology",
    quote: "Fruit trees alternate.",
  });
  const [fresh] = await ensureClipLinks(dir, fruit, []);
  assert.equal((await reviewClipLink(dir, fresh.id, "confirmed")).status, "confirmed");
  await writeSnapshot([{ ...orchard, headings: [] }]);
  const [preserved] = await ensureClipLinks(dir, fruit, []);
  assert.equal(preserved.status, "confirmed");
  assert.match(preserved.reason, /确认时/);
  await reviewClipLink(dir, fresh.id, "pending", []);
  assert.deepEqual(await ensureClipLinks(dir, fruit, []), []);
  await writeFile(vaultFile, JSON.stringify({ vault: "Other", notes: [orchard] }));
  await assert.rejects(reviewClipLink(dir, fresh.id, "confirmed", []), /更新/);
  const [newVault] = await ensureClipLinks(dir, fruit, []);
  assert.equal(newVault.status, "pending");
  assert.notEqual(newVault.id, preserved.id);
  await writeSnapshot(notes.slice(1));
  assert(!(await ensureClipLinks(dir, clip, [topic])).some((l) => l.id === wiki.id));
  await assert.rejects(reviewClipLink(dir, wiki.id, "confirmed"), /更新/);
  const unrelated = await saveClip(dir, {
    url: "https://unrelated.example/menu",
    title: "Document",
    quote: "An introduction to learning about this topic.",
  });
  assert.deepEqual(await listClipLinks(dir, [topic], unrelated.clip.id), []);
  const projectNote = note("浏览器工具", [], ["bombadil"]);
  await writeSnapshot([...notes.slice(1), projectNote]);
  const bombadil = await saveClip(dir, {
    url: "https://example.org/bombadil/1-introduction.html",
    title: "Introduction - The Bombadil Manual",
    quote: "Bombadil is property-based testing for user interfaces.",
  });
  const related = await listClipLinks(
    dir,
    [{ ...topic, notePaths: [...(topic.notePaths || []), projectNote.path] }],
    bombadil.clip.id,
  );
  const named = related.find((l) => l.targetId === projectNote.path)!;
  assert.deepEqual(named.topicIds, []);
  assert(named.evidence.some((e) => e.quote === "bombadil" && e.label === "笔记索引关键词"));
  assert.equal(
    related.filter((l) => l.targetKind === "topic").length,
    0,
    "A document introduction and generic fragments of an unrelated compound must not create topic membership",
  );
  await assert.rejects(reviewClipLink(dir, topicLink.id, "guess"), /状态/);
  await assert.rejects(listClipLinks(dir, [topic], "../index"), /找不到/);
  console.log(
    "Clip-to-topic and clip-to-note provenance, exact source, scope, idempotence, review persistence, vault refresh and backfill passed.",
  );
} finally {
  await rm(dir, { recursive: true, force: true });
}
