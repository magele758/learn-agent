import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { articleBlocks, articleReferences, parseArticle } from "./web-extract.ts";
import { documentPath } from "./import-pdf.ts";
import { startReader } from "./server.ts";
import type { WebReadingDocument, WebReadingPage } from "./types.ts";

const folder = await mkdtemp(path.join(os.tmpdir(), "learn-web-reader-"));
const pages: WebReadingPage[] = [
  {
    page: 1,
    order: 4,
    path: ["Guide"],
    title: "Checks",
    url: "https://example.org/guide/checks",
    text: "Retry uses an earlier observation.",
    blocks: [{ kind: "paragraph", text: "Retry uses an earlier observation." }],
  },
  {
    page: 2,
    order: 0,
    path: [],
    title: "Guide",
    url: "https://example.org/guide/",
    text: "Guide\n\nOpen the guide.",
    blocks: [
      { kind: "heading", text: "Guide", level: 1 },
      { kind: "paragraph", text: "Open the guide." },
    ],
  },
];
const article = parseArticle(
  '<main><h1>Guide</h1><p>Open the guide.</p><p>Read the <a href="checks#previous">earlier checks</a>, then the <a href="https://reference.example/notes">reference manual</a>.</p></main>',
);
pages[1].blocks = articleBlocks(article);
pages[1].references = articleReferences(article, pages[1].url, pages[1].blocks);
pages[1].text = pages[1].blocks.map((b) => b.text).join("\n\n");
pages[0].blocks.push({ kind: "heading", level: 2, anchor: "previous", text: "Prior observations" });
pages[0].text = pages[0].blocks.map((b) => b.text).join("\n\n");
const document: WebReadingDocument = {
  kind: "web",
  id: "web-two",
  title: "Example Manual",
  sourceUrl: "https://example.org/guide/",
  importedAt: new Date().toISOString(),
  pages,
};
const file = documentPath(folder, document.id);
await mkdir(path.dirname(file), { recursive: true });
await writeFile(file, JSON.stringify(document));
const lessonPrompts = new Map<string, Record<string, unknown>>();

async function complete(prompt: string): Promise<string> {
  if (!prompt.startsWith("TASK ")) return "This explanation uses the chapter's observation.";
  const newline = prompt.indexOf("\n");
  const task = prompt.slice("TASK ".length, newline);
  lessonPrompts.set(task, JSON.parse(prompt.slice(newline + 1)) as Record<string, unknown>);
  if (task === "probe-question")
    return JSON.stringify({ prompt: "When would you need a prior observation?" });
  if (task === "judge-probe")
    return JSON.stringify({ verdict: "gap", reason: "No previous observation identified." });
  if (task === "make-plan") {
    return JSON.stringify({
      changeReason: "Start by identifying the previous observation.",
      goalNodeId: "draft-reference",
      nodes: [
        {
          id: "draft-reference",
          label: "Previous observation",
          text: "A retry can refer to prior observations.",
          prerequisiteIds: [],
        },
      ],
    });
  }
  throw new Error("Unexpected task " + task);
}
const reader = await startReader({
  port: 0,
  dir: folder,
  complete,
});
try {
  const first = await (await fetch(reader.url + "?doc=web-two")).text();
  assert.match(first, /<h1 id="chapter-title">Guide<\/h1>/);
  assert.match(first, /Read the <a href="\/\?doc=web-two&amp;page=1#section-1">earlier checks<\/a>/);
  assert.match(
    first,
    /<a href="https:\/\/reference.example\/notes" target="_blank" rel="noopener noreferrer">reference manual<\/a>/,
  );
  const picked = await (await fetch(reader.url + "?doc=web-two&page=1&session=test-session")).text();
  assert.match(picked, /data-chapter-page="1"[^>]+aria-current="page"/);
  assert.match(picked, /href="\/\?doc=web-two&amp;page=2&amp;session=test-session"/);
  assert.match(picked, /href="\/learn\?session=test-session"/);
  assert.match(picked, /href="\/learn\?doc=web-two&amp;page=1&amp;chapter=Checks"/);
  assert.match(picked, /<h2 id="section-1">Prior observations<\/h2>/);
  assert.match(picked, /href="https:\/\/example.org\/guide\/checks"/);
  assert.ok(!picked.includes("/vendor/build") && !picked.includes('src="/viewer.js"'));
  const result = await fetch(reader.url + "api/highlights?doc=web-two", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      page: 1,
      quote: "earlier observation",
      note: "Test chapter note",
      question: "Why earlier?",
    }),
  });
  assert.equal(result.status, 200);
  const { annotation, error } = await result.json();
  assert.equal(error, null);
  assert.equal(annotation.turns.length, 1);
  const promoted = await fetch(reader.url + "api/sidechats/" + annotation.id + "/proposition", {
    method: "POST",
  });
  assert.equal(promoted.status, 200);
  const source = (await promoted.json()).proposition.sources[0];
  assert.equal(source.documentId, "web-two");
  assert.equal(source.page, 1);
  assert.equal(source.chapterTitle, "Checks");
  assert.equal(source.annotationId, annotation.id);
  assert.equal(source.quote, "earlier observation");
  const returned = await (await fetch(reader.url + "?doc=web-two&at=" + annotation.id)).text();
  assert.match(
    returned,
    /data-open-page="1" data-explicit-page="true" data-open-quote="earlier observation"/,
  );
  const origin = { documentId: document.id, page: 1 };
  const readingOrigin = { ...origin, chapterTitle: "Checks" };
  const creation = await fetch(reader.url + "api/learn/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "lesson", goal: "Help me understand this chapter.", origin }),
  });
  assert.equal(creation.status, 201);
  const probe = await creation.json();
  assert.equal(probe.kind, "probe");
  assert.deepEqual(probe.readingOrigin, readingOrigin);

  const sessionUrl = reader.url + "api/learn/sessions/" + encodeURIComponent(probe.id);
  const reopened = await (await fetch(sessionUrl)).json();
  assert.equal(reopened.promptId, probe.promptId);
  assert.deepEqual(reopened.readingOrigin, readingOrigin);
  const submitted = await fetch(sessionUrl + "/actions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "answer",
      revision: reopened.revision,
      requestId: "req-source-probe",
      promptId: reopened.promptId,
      answer: "I don't know yet.",
    }),
  });
  assert.equal(submitted.status, 200);
  const plan = await submitted.json();
  assert.equal(plan.kind, "plan");
  assert.deepEqual(plan.readingOrigin, readingOrigin);
  const resumedPlan = await (await fetch(sessionUrl)).json();
  assert.deepEqual(resumedPlan.readingOrigin, readingOrigin);

  // The learner's goal deliberately contains no subject clue. All source text must come from the selected chapter.
  for (const task of ["probe-question", "judge-probe", "make-plan"]) {
    const prompt = lessonPrompts.get(task);
    assert.ok(prompt, `Missing ${task} request`);
    assert.deepEqual(prompt.chapter, { title: "Checks", book: document.title, excerpt: pages[0].text });
    assert.ok(!JSON.stringify(prompt).includes("Open the guide."), `${task} included a sibling chapter`);
  }
  const backUrl = new URL(reader.url);
  backUrl.search = new URLSearchParams({
    doc: resumedPlan.readingOrigin.documentId,
    page: String(resumedPlan.readingOrigin.page),
    session: resumedPlan.id,
  }).toString();
  const fromLesson = await (await fetch(backUrl)).text();
  assert.match(fromLesson, /<h1 id="chapter-title">Checks<\/h1>/);
  assert.ok(fromLesson.includes('href="/learn?session=' + probe.id + '"'));
  console.log("ok");
} finally {
  await reader.close();
  await rm(folder, { recursive: true, force: true });
}
