import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { importPdf, documentPath } from "./import-pdf.ts";
import { startReader } from "./server.ts";
import { cacheWebOriginal } from "./web-original.ts";
import type { WebReadingDocument } from "./types.ts";

function buildPdf(text: string): Buffer {
  const content = `BT\n/F1 12 Tf\n72 720 Td\n(${text}) Tj\nET\n`;
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}endstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];
  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n")];
  const offsets = [0];
  let cursor = chunks[0].length;
  for (const object of objects) {
    offsets.push(cursor);
    const chunk = Buffer.from(object);
    chunks.push(chunk);
    cursor += chunk.length;
  }
  let xref = "xref\n0 6\n0000000000 65535 f \n";
  for (let i = 1; i <= 5; i += 1) xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  xref += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${cursor}\n%%EOF\n`;
  chunks.push(Buffer.from(xref));
  return Buffer.concat(chunks);
}

const dir = await mkdtemp(path.join(os.tmpdir(), "learn-all-docs-hl-"));
const token = randomBytes(32).toString("hex");
const savedClipToken = process.env.LEARN_CLIP_WRITE_TOKEN;
delete process.env.LEARN_CLIP_WRITE_TOKEN;
await mkdir(path.join(dir, "data", "learning-clips"), { recursive: true });
await writeFile(path.join(dir, "data", "learning-clips", "write-token"), token, { mode: 0o600 });

const promptsSeen: string[] = [];
async function complete(prompt: string): Promise<string> {
  promptsSeen.push(prompt);
  if (prompt.startsWith("TASK ")) {
    const newline = prompt.indexOf("\n");
    const task = prompt.slice("TASK ".length, newline);
    const payload = JSON.parse(prompt.slice(newline + 1)) as Record<string, unknown>;
    if (task === "probe-question") return JSON.stringify({ prompt: "请用一句话复述核心机制。" });
    if (task === "practice-problem") {
      return JSON.stringify({
        propositionId: payload.propositionId,
        prompt: "请举例说明这个约束。",
        solution: "固定参考答案",
        rubric: "能说明约束",
        hint: "看看原文里的关键句",
      });
    }
    if (task === "grade-practice") {
      return JSON.stringify({ passed: true, feedback: "回答准确。", reason: "matched" });
    }
    throw new Error("unexpected task " + task);
  }
  if (prompt.includes("只输出一句中文")) return "所有文档类型的划线都能直接进入旁注与图谱。";
  return "结合原文上下文，这段话说明了系统约束。";
}

// 1. Seed PDF document
const pdfFile = path.join(dir, "guide.pdf");
await writeFile(pdfFile, buildPdf("PDF highlight sentence works smoothly."));
const pdfDoc = await importPdf(dir, pdfFile);

// 2. Seed Web document with cached original HTML containing extra figcaption/aside content not in blocks
const webDoc: WebReadingDocument = {
  kind: "web",
  id: "web-allhl",
  title: "Systems Guide",
  sourceUrl: "https://systems.example.org/ch1",
  importedAt: new Date().toISOString(),
  pages: [
    {
      page: 1,
      order: 0,
      path: [],
      title: "Chapter Title Only In Header",
      url: "https://systems.example.org/ch1",
      text: "Extracted paragraph explains queue backpressure.",
      blocks: [{ kind: "paragraph", text: "Extracted paragraph explains queue backpressure." }],
    },
  ],
};
const webFile = documentPath(dir, webDoc.id);
await mkdir(path.dirname(webFile), { recursive: true });
await writeFile(webFile, JSON.stringify(webDoc));
await cacheWebOriginal(
  dir,
  webDoc.id,
  webDoc.pages[0].url,
  '<!doctype html><html><head><title>Systems</title></head><body><main><h1>Chapter Title Only In Header</h1><p>Extracted paragraph explains queue backpressure.</p><figure><figcaption>Caption only visible in original webpage view about tail latency.</figcaption></figure><aside class="callout">Sidebar callout explains bounded buffers.</aside></main></body></html>',
);

const server = await startReader({ dir, port: 0, complete });

try {
  // Static asset check
  const hlScript = await fetch(server.url + "reader-highlights.js");
  assert.equal(hlScript.status, 200);
  assert.ok((await hlScript.text()).includes("window.LearnHighlights"));

  // 3. Upload Markdown document
  const mdRes = await fetch(server.url + "api/learn/library?name=notes.md", {
    method: "POST",
    headers: { "content-type": "text/markdown; charset=utf-8" },
    body: "# 架构笔记\n\n**背压机制** 可以通过 `bounded_channel` 传递到上游。\n",
  });
  assert.equal(mdRes.status, 201);
  const mdDoc = (await mdRes.json()).document;

  // 4. Save Web Clip
  const clipRes = await fetch(server.url + "api/learn/clips", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify({
      url: "https://blog.example.org/harness",
      title: "Harness Engineering",
      quote: "Evaluation harness catches regressions early.",
      note: "可以迁移到我们的测试闭环",
      content: "# Harness Engineering\n\nDeterministic **sandboxes** keep `agent_eval` reproducible across runs.\n",
    }),
  });
  assert.equal(clipRes.status, 201);
  const clip = (await clipRes.json()).clip;

  // Verify reader HTML pages include shared highlight script and iframe same-origin sandbox (no scripts)
  const webHtml = await (await fetch(server.url + "?doc=" + webDoc.id)).text();
  assert.ok(webHtml.includes('src="/reader-highlights.js"'));
  assert.match(webHtml, /sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation"/);
  assert.doesNotMatch(webHtml, /allow-scripts/);
  const mdHtml = await (await fetch(server.url + "?doc=" + mdDoc.id)).text();
  assert.ok(mdHtml.includes('src="/reader-highlights.js"'));
  const learnHtml = await (await fetch(server.url + "learn")).text();
  assert.ok(learnHtml.includes('src="/reader-highlights.js"'));

  async function verifyFullHighlightFlow(docId: string, quote: string, expectedChapterTitle?: string) {
    const res = await fetch(server.url + "api/highlights?doc=" + encodeURIComponent(docId), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ page: 1, quote, note: "测试笔记", question: "为什么这样设计？" }),
    });
    assert.equal(res.status, 200, `highlight failed for ${docId}`);
    const payload = await res.json();
    assert.equal(payload.error, null, `highlight error for ${docId}: ${payload.error}`);
    assert.equal(payload.annotation.turns.length, 1);

    const skillRes = await fetch(
      server.url + "api/sidechats/" + encodeURIComponent(payload.annotation.id) + "/skill",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ skill: "analogy" }),
      },
    );
    assert.equal(skillRes.status, 200);
    const skillPayload = await skillRes.json();
    assert.equal(skillPayload.error, null);
    assert.equal(skillPayload.annotation.turns.length, 2);

    const distillRes = await fetch(
      server.url + "api/sidechats/" + encodeURIComponent(payload.annotation.id) + "/skill",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ skill: "distill" }),
      },
    );
    assert.equal(distillRes.status, 200);
    const distilled = await distillRes.json();
    assert.equal(distilled.annotation.status, "distilled");

    const promoteRes = await fetch(
      server.url + "api/sidechats/" + encodeURIComponent(payload.annotation.id) + "/proposition",
      { method: "POST" },
    );
    assert.equal(promoteRes.status, 200);
    const promoted = (await promoteRes.json()).proposition;
    const source = promoted.sources.find((s: { annotationId: string }) => s.annotationId === payload.annotation.id);
    assert.ok(source, `promoted source missing for ${docId}`);
    if (expectedChapterTitle) assert.equal(source.chapterTitle, expectedChapterTitle);
    return { annotation: payload.annotation, proposition: promoted };
  }

  // Test all 4 document types + web original-only & title highlights!
  await verifyFullHighlightFlow(pdfDoc.id, "PDF highlight sentence");
  await verifyFullHighlightFlow(webDoc.id, "queue backpressure", "Chapter Title Only In Header");
  await verifyFullHighlightFlow(webDoc.id, "Chapter Title Only In Header", "Chapter Title Only In Header");
  const webOrig = await verifyFullHighlightFlow(
    webDoc.id,
    "Caption only visible in original webpage view about tail latency.",
    "Chapter Title Only In Header",
  );
  assert.ok(
    promptsSeen.some((p) => p.includes("tail latency") && p.includes("bounded buffers")),
    "original webpage context was not included in LLM prompt",
  );
  assert.ok(webOrig.annotation.id.startsWith("ann-"));

  await verifyFullHighlightFlow(mdDoc.id, "背压机制 可以通过 bounded_channel 传递到上游。", "架构笔记");
  const clipFlow = await verifyFullHighlightFlow(
    clip.id,
    "Deterministic sandboxes keep agent_eval reproducible across runs.",
    "Harness Engineering",
  );
  // Also highlight text inside clip's quote section
  await verifyFullHighlightFlow(clip.id, "Evaluation harness catches regressions early.", "Harness Engineering");

  // Clip list includes annotationCount while single clip endpoint stays clean
  const clipList = await (await fetch(server.url + "api/learn/clips")).json();
  assert.equal(clipList.clips[0].annotationCount, 2);
  const clipSingle = await (await fetch(server.url + "api/learn/clips/" + clip.id)).json();
  assert.deepEqual(clipSingle.clip, clip);

  // Opening /?doc=clip-...&at=... redirects cleanly to /learn?tab=library&clip=...&at=...
  const clipRedirect = await fetch(
    server.url + "?doc=" + clip.id + "&page=1&at=" + clipFlow.annotation.id + "&session=sess-test",
    { redirect: "manual" },
  );
  assert.equal(clipRedirect.status, 303);
  assert.equal(
    clipRedirect.headers.get("location"),
    `/learn?tab=library&clip=${clip.id}&at=${clipFlow.annotation.id}&session=sess-test`,
  );

  // Starting a lesson from a clip origin works
  const clipLessonRes = await fetch(server.url + "api/learn/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      mode: "lesson",
      goal: "理解这篇剪藏",
      origin: { documentId: clip.id, page: 1 },
    }),
  });
  assert.equal(clipLessonRes.status, 201);
  const clipLesson = await clipLessonRes.json();
  assert.deepEqual(clipLesson.readingOrigin, {
    documentId: clip.id,
    page: 1,
    chapterTitle: "Harness Engineering",
  });

  // Practicing a proposition promoted from a clip resolves source as openable and redirects /learn/source to clip
  const practiceRes = await fetch(server.url + "api/learn/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode: "practice", propositionIds: [clipFlow.proposition.id] }),
  });
  assert.equal(practiceRes.status, 201);
  const problem = await practiceRes.json();
  const answerRes = await fetch(server.url + "api/learn/sessions/" + problem.id + "/actions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      requestId: "req-clip-practice",
      revision: problem.revision,
      type: "answer",
      promptId: problem.promptId,
      answer: "固定参考答案",
    }),
  });
  assert.equal(answerRes.status, 200);
  const settled = await answerRes.json();
  const clipSource = settled.sources.find((s: { documentId: string }) => s.documentId === clip.id);
  assert.ok(clipSource && clipSource.openable === true && clipSource.title === "Harness Engineering");
  const sourceRedirect = await fetch(
    server.url +
      `learn/source?session=${encodeURIComponent(problem.id)}&problem=${encodeURIComponent(settled.promptId)}&annotation=${encodeURIComponent(clipFlow.annotation.id)}`,
    { redirect: "manual" },
  );
  assert.equal(sourceRedirect.status, 303);
  assert.equal(
    sourceRedirect.headers.get("location"),
    `/learn?tab=library&clip=${clip.id}&at=${clipFlow.annotation.id}&session=${problem.id}`,
  );

  console.log("all document types highlight check ok");
} finally {
  if (savedClipToken !== undefined) process.env.LEARN_CLIP_WRITE_TOKEN = savedClipToken;
  await server.close();
  await rm(dir, { recursive: true, force: true });
}
