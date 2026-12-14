import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { StudySession, ViewHead } from "../session/lesson-types.ts";
import type { BatchImportDeps, BatchImportResult, BatchPreviewResult } from "./batch-import.ts";
import type { LearningTopic } from "./learning-topics.ts";
import type { libraryDocuments } from "./library.ts";
import { startReader } from "./server.ts";

function makePdf(text: string): Buffer {
  const stream = `BT\n/F1 12 Tf\n72 720 Td\n(${text}) Tj\nET\n`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let file = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(file);
    file += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const startXref = Buffer.byteLength(file);
  const size = objects.length + 1;
  const entries = offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  file += `xref\n0 ${size}\n0000000000 65535 f \n${entries}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${startXref}\n%%EOF\n`;
  return Buffer.from(file);
}

const papers = [
  { arxivId: "2401.01234", title: "Buoy Calibration", pageText: "Calibrate the buoy against a fixed baseline." },
  { arxivId: "2402.02345", title: "Current Observations", pageText: "Compare current velocity across two stations." },
  { arxivId: "2403.03456", title: "Maintenance Notes", pageText: "Log the battery replacement before deployment." },
].map((paper) => ({
  ...paper,
  authors: ["Test Researcher"],
  published: "2024-03-01",
  summary: `Restricted fixture abstract for ${paper.title}.`,
  pdfUrl: `https://arxiv.org/pdf/${paper.arxivId}.pdf`,
  htmlUrl: `https://arxiv.org/html/${paper.arxivId}`,
  absUrl: `https://arxiv.org/abs/${paper.arxivId}`,
}));
const metadataRequests: string[][] = [];
const pdfRequests: string[] = [];
const modelPrompts: string[] = [];

const batchImport: BatchImportDeps = {
  async fetchArxivMetadata(ids) {
    metadataRequests.push([...ids]);
    return new Map(papers.map((paper) => [paper.arxivId, paper]));
  },
  async fetchPdfBytes(url) {
    pdfRequests.push(url);
    const paper = papers.find(({ pdfUrl }) => pdfUrl === url);
    assert.ok(paper, `Unexpected PDF URL ${url}`);
    return { url, bytes: makePdf(paper.pageText) };
  },
  async previewWeb(url) {
    assert.fail(`Unexpected web preview ${url}`);
  },
  async importWeb(_dir, url) {
    assert.fail(`Unexpected web import ${url}`);
  },
};

async function readJson<T>(response: Response, status: number): Promise<T> {
  const body = await response.text();
  assert.equal(response.status, status, `${response.url} returned ${response.status}: ${body}`);
  assert.match(response.headers.get("content-type") ?? "", /^application\/json\b/);
  return JSON.parse(body) as T;
}

async function readPrivateJson<T>(response: Response, status: number): Promise<T> {
  const body = await readJson<T>(response, status);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  return body;
}

async function checkWorkflow(base: string): Promise<void> {
  const origin = new URL(base).origin;
  const request = (pathname: string, method = "GET", body?: unknown, headers?: Record<string, string>) =>
    fetch(new URL(pathname, base), {
      method,
      headers: { origin, ...(body === undefined ? {} : { "content-type": "application/json; charset=utf-8" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  const page = await fetch(new URL("/learn", base));
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<link rel="stylesheet" href="\/topic-studio\.css">/);
  assert.match(html, /<script src="\/topic-studio\.js"><\/script>[\s\S]*<script src="\/workspace\.js"><\/script>/);
  for (const [pathname, contentType] of [
    ["/topic-studio.js", "text/javascript; charset=utf-8"],
    ["/topic-studio.css", "text/css; charset=utf-8"],
  ]) {
    const asset = await fetch(new URL(pathname, base));
    assert.equal(asset.status, 200, pathname);
    assert.equal(asset.headers.get("content-type"), contentType, pathname);
    assert.deepEqual(Buffer.from(await asset.arrayBuffer()), await readFile(new URL("." + pathname, import.meta.url)));
  }

  const topicsPath = "/api/learn/topics";
  const previewPath = "/api/learn/library/batch/preview";
  const importPath = "/api/learn/library/batch/import";
  const sessionsPath = "/api/learn/sessions";
  const listTopics = async () =>
    (await readPrivateJson<{ topics: LearningTopic[] }>(await request(topicsPath), 200)).topics;
  const initialTopic = {
    title: "Ocean observation methods",
    goal: "Explain how to collect observations.",
    terms: ["baseline", "current velocity"],
    documentIds: [],
    stages: [],
    connections: [],
  };
  const paste = { text: `${papers[0].arxivId}\narXiv:${papers[1].arxivId}\n${papers[2].absUrl}` };
  const mutations = [
    { method: "POST", pathname: topicsPath, body: initialTopic },
    { method: "PATCH", pathname: `${topicsPath}/x`, body: { goal: "Rejected update" } },
    { method: "DELETE", pathname: `${topicsPath}/x` },
    { method: "POST", pathname: previewPath, body: paste },
    { method: "POST", pathname: importPath, body: { items: [{ kind: "arxiv-pdf", url: papers[0].pdfUrl }] } },
  ];
  for (const { method, pathname, body } of mutations) {
    const denied = await request(pathname, method, body, { origin: "https://external.example" });
    assert.equal(denied.status, 403, `${method} ${pathname}`);
    assert.equal(denied.headers.get("cache-control"), "private, no-store");
    assert.equal(denied.headers.get("access-control-allow-origin"), null);
    await denied.text();
    if (body !== undefined) {
      const nonJson = await request(pathname, method, body, { "content-type": "text/plain" });
      assert.equal(nonJson.status, 415, `${method} ${pathname}`);
      await nonJson.text();
    }
  }
  const wrongScheme = await request(topicsPath, "POST", initialTopic, { origin: origin.replace(/^http:/, "https:") });
  assert.equal(wrongScheme.status, 403);
  await wrongScheme.text();
  assert.deepEqual(await listTopics(), []);
  assert.equal(metadataRequests.length, 0);
  assert.equal(pdfRequests.length, 0);

  const { topic } = await readPrivateJson<{ topic: LearningTopic }>(await request(topicsPath, "POST", initialTopic), 201);
  assert.match(topic.id, /^[\w-]+$/);
  assert.deepEqual({ title: topic.title, goal: topic.goal, terms: topic.terms }, {
    title: initialTopic.title, goal: initialTopic.goal, terms: initialTopic.terms,
  });
  assert.deepEqual(await listTopics(), [topic]);
  const topicPath = `${topicsPath}/${topic.id}`;

  const empty = await readPrivateJson<{ error: string }>(await request(previewPath, "POST", { text: "" }), 400);
  assert.ok(empty.error.trim());
  const oversized = await request(previewPath, "POST", { text: "a".repeat(65537) });
  assert.equal(oversized.status, 400);
  await oversized.text();
  const malformed = await request(importPath, "POST", { items: [{ kind: "arxiv-pdf", url: 24 }] });
  assert.equal(malformed.status, 400);
  await malformed.text();

  const preview = await readPrivateJson<BatchPreviewResult>(await request(previewPath, "POST", paste), 200);
  assert.deepEqual(metadataRequests, [papers.map(({ arxivId }) => arxivId)]);
  assert.deepEqual(preview.invalid, []);
  assert.equal(preview.items.length, papers.length);
  for (const [index, item] of preview.items.entries()) {
    const paper = papers[index];
    assert.equal(item.kind, "arxiv-pdf");
    assert.equal(item.arxivId, paper.arxivId);
    assert.equal(item.title, paper.title);
    assert.deepEqual(item.authors, paper.authors);
    assert.equal(item.summary, paper.summary);
    assert.equal(item.pdfUrl, paper.pdfUrl);
    assert.equal(item.absUrl, paper.absUrl);
  }

  const items = preview.items.map(({ pdfUrl, kind, arxivId, title, summary, absUrl }) =>
    ({ url: pdfUrl, kind, arxivId, title, summary, sourceUrl: absUrl }));
  const stageTitle = "Survey the source papers";
  const imported = await readPrivateJson<BatchImportResult>(
    await request(importPath, "POST", { items, topicId: topic.id, stageTitle }), 200,
  );
  assert.deepEqual([...pdfRequests].sort(), papers.map(({ pdfUrl }) => pdfUrl).sort());
  assert.equal(imported.succeededCount, papers.length);
  assert.equal(imported.failedCount, 0);
  assert.equal(imported.results.length, papers.length);
  const documentIds = imported.results.map((result, index) => {
    assert.equal(result.ok, true, result.error);
    assert.equal(result.document?.kind, "pdf");
    assert.equal(result.document.title, papers[index].title);
    assert.equal(result.document.sourceUrl, papers[index].absUrl);
    return result.document.id;
  });
  assert.deepEqual(imported.importedDocumentIds, documentIds);
  const library = await readJson<{ documents: Awaited<ReturnType<typeof libraryDocuments>> }>(
    await request("/api/learn/library"), 200,
  );
  for (const [index, id] of documentIds.entries()) {
    const document = library.documents.find((entry) => entry.id === id);
    assert.ok(document && "sourceUrl" in document, `Missing library document or source URL for ${id}`);
    assert.equal(document.sourceUrl, papers[index].absUrl);
    assert.equal(document.pageCount, 1);
  }
  const [attachedTopic] = await listTopics();
  assert.equal(attachedTopic?.id, topic.id);
  assert.deepEqual(attachedTopic.documentIds, documentIds);
  assert.deepEqual(attachedTopic.stages, [{ title: stageTitle, documentIds }]);

  const removeDocumentIds = documentIds.slice(2);
  const retained = documentIds.slice(0, 2);
  const revisedGoal = "Explain how calibration changes the velocity estimate.";
  const revisedStage = { title: "Compare the measurement methods", documentIds: retained };
  const connection = {
    fromDocumentId: retained[0],
    toDocumentId: retained[1],
    label: "Cross-check",
    reason: "Compare the two methods using their calibration data.",
    quote: "",
    url: "",
  };
  const { topic: updated } = await readPrivateJson<{ topic: LearningTopic }>(
    await request(topicPath, "PATCH", {
      goal: revisedGoal, stages: [revisedStage], connections: [connection], removeDocumentIds,
    }), 200,
  );
  assert.equal(updated.goal, revisedGoal);
  assert.deepEqual(updated.documentIds, retained);
  assert.deepEqual(updated.stages, [revisedStage]);
  assert.deepEqual(updated.connections, [connection]);
  assert.deepEqual(await listTopics(), [updated]);

  const lesson = { mode: "lesson", goal: "Check the measurements", topicId: topic.id };
  const deniedLesson = await request(sessionsPath, "POST", lesson, { origin: "https://external.example" });
  assert.equal(deniedLesson.status, 403);
  assert.equal(deniedLesson.headers.get("cache-control"), "private, no-store");
  await deniedLesson.text();
  for (const topicId of ["", "../x"]) {
    const rejected = await request(sessionsPath, "POST", { ...lesson, topicId });
    assert.equal(rejected.status, 400);
    await rejected.text();
  }
  assert.equal(modelPrompts.length, 0);
  const session = await readPrivateJson<ViewHead & { topicId: string }>(
    await request(sessionsPath, "POST", lesson), 201,
  );
  assert.equal(session.kind, "probe");
  assert.equal(session.topicId, topic.id);
  assert.equal(modelPrompts.length, 1);
  const probePrefix = "TASK probe-question\n";
  assert.ok(modelPrompts[0].startsWith(probePrefix));
  const { chapter } = JSON.parse(modelPrompts[0].slice(probePrefix.length)) as Pick<StudySession, "chapter">;
  assert.equal(chapter?.title, topic.title);
  assert.ok(chapter);
  for (const text of [
    revisedGoal, revisedStage.title, ...initialTopic.terms, connection.reason,
    ...papers.slice(0, 2).flatMap(({ title, summary, pageText, absUrl }) => [title, summary, pageText, absUrl]),
  ]) assert.ok(chapter.excerpt.includes(text), `Lesson context is missing ${text}`);
  assert.ok(!chapter.excerpt.includes(papers[2].title), "Removed document appeared in the lesson");
  assert.equal((await listTopics())[0]?.sessionId, session.id);

  assert.deepEqual(await readPrivateJson(await request(topicPath, "DELETE"), 200), { deleted: true, id: topic.id });
  assert.deepEqual(await listTopics(), []);
  const missing = await readPrivateJson<{ error: string }>(await request(topicPath, "DELETE"), 404);
  assert.ok(missing.error.trim());
}

const dir = await mkdtemp(path.join(os.tmpdir(), "topic-workflow-"));
try {
  const app = await startReader({
    dir,
    port: 0,
    batchImport,
    complete: async (prompt) => {
      modelPrompts.push(prompt);
      return JSON.stringify({ prompt: "How would you check the measurements?" });
    },
  });
  try {
    await checkWorkflow(app.url);
  } finally {
    await app.close();
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
console.log("ok");
