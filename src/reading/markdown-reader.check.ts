import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import os from "node:os";
import path from "node:path";
import { startReader } from "./server.ts";

const sampleMarkdown = `---
title: "2026-11-21 日读"
date: 2026-11-21
tags: [AI, Harness]
---

# 2026-11-21 日读

## 今日主题判断

**AI 竞争重心正从单次模型智力转向工程外骨骼（Harness）。**

## 行动项

- [ ] 探索 \`HKUDS/CLI-Anything\` 组织方式
- [x] 验证 \`seen_tweet_ids.json\` 去重链路

### 经验映射

| 新概念 | 旧经验 | 关键差异 |
| :--- | :--- | :--- |
| **Looped Transformer** | CPU 微码循环 | 权重不变 |

> 关键结论：安全审计必须前移到 \`tool_call\` 参数。
`;

async function complete(prompt: string): Promise<string> {
  if (!prompt.startsWith("TASK ")) return "结合原文，**工具参数审计**能直接拦截越权动作。";
  const newline = prompt.indexOf("\n");
  const task = prompt.slice("TASK ".length, newline);
  if (task === "probe-question") return JSON.stringify({ prompt: "为什么不能只读文字 CoT？" });
  throw new Error("unexpected task " + task);
}

const dir = await mkdtemp(path.join(os.tmpdir(), "learn-md-reader-"));
const server = await startReader({ dir, port: 0, complete });

try {
  function upload(name: string, body: string | Buffer, contentType = "text/markdown; charset=utf-8") {
    return fetch(server.url + "api/learn/library?name=" + encodeURIComponent(name), {
      method: "POST",
      headers: { "content-type": contentType },
      body: typeof body === "string" ? body : new Uint8Array(body),
    });
  }

  // Concurrent idempotent upload
  const [first, second] = await Promise.all([
    upload("2026-11-21-review.md", sampleMarkdown),
    upload("2026-11-21-review.md", sampleMarkdown),
  ]);
  assert.equal([first.status, second.status].sort().join(","), "200,201");
  const firstPayload = await first.json();
  const secondPayload = await second.json();
  const doc = firstPayload.document;
  assert.equal(doc.id, secondPayload.document.id);
  assert.equal(doc.kind, "markdown");
  assert.equal(doc.title, "2026-11-21 日读");
  assert.equal(doc.sourceName, "2026-11-21-review.md");
  assert.equal(doc.headingCount, 3);
  assert.equal(doc.pageCount, 1);

  // Library listing exposes markdown metadata
  const listing = await (await fetch(server.url + "api/learn/library")).json();
  assert.equal(listing.documents.length, 1);
  assert.equal(listing.documents[0].kind, "markdown");
  assert.equal(listing.documents[0].sourceName, "2026-11-21-review.md");

  // Validation rejections
  assert.equal((await upload("../escape.md", "# Bad")).status, 400);
  assert.equal((await upload("wrong-type.md", "# Bad", "application/pdf")).status, 415);
  assert.equal((await upload("empty.md", "   \n  ")).status, 400);
  assert.equal((await upload("nul.md", "hello\0world")).status, 400);
  const tooLargeStatus = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(
      server.url + "api/learn/library?name=huge.md",
      {
        method: "POST",
        headers: { "content-type": "text/markdown", "content-length": 8 * 1024 * 1024 + 1, connection: "close" },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on("error", reject);
    req.end();
  });
  assert.equal(tooLargeStatus, 413);

  // Static assets served properly
  for (const asset of ["markdown.js", "markdown.css", "markdown-reader.js"]) {
    const res = await fetch(server.url + asset);
    assert.equal(res.status, 200, `missing asset ${asset}`);
    assert.ok((await res.text()).length > 200);
  }
  const learnPage = await (await fetch(server.url + "learn")).text();
  assert.ok(learnPage.includes('href="/markdown.css"') && learnPage.includes('src="/markdown.js"'));

  // Markdown reader HTML page
  const readerHtml = await (await fetch(server.url + "?doc=" + encodeURIComponent(doc.id))).text();
  assert.match(readerHtml, /<h1 id="chapter-title">2026-11-21 日读<\/h1>/);
  assert.match(readerHtml, /id="chapter-copy" class="md-body"/);
  assert.match(readerHtml, /href="#md-h-1"[^>]*>今日主题判断<\/a>/);
  assert.match(readerHtml, /<table><thead>/);
  assert.match(readerHtml, /class="md-task-list"/);
  assert.match(readerHtml, /class="md-frontmatter"/);
  assert.ok(readerHtml.includes('src="/markdown.js"') && readerHtml.includes('src="/markdown-reader.js"'));
  assert.equal((await fetch(server.url + "document.pdf?doc=" + encodeURIComponent(doc.id))).status, 404);

  // Highlighting visible text across bold/inline-code & asking AI + promoting to proposition
  const hlRes = await fetch(server.url + "api/highlights?doc=" + encodeURIComponent(doc.id), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      page: 1,
      quote: "安全审计必须前移到 tool_call 参数。",
      note: "重要原则",
      question: "为什么？",
    }),
  });
  assert.equal(hlRes.status, 200);
  const hlPayload = await hlRes.json();
  assert.equal(hlPayload.error, null);
  assert.equal(hlPayload.annotation.turns.length, 1);

  const promoteRes = await fetch(
    server.url + "api/sidechats/" + encodeURIComponent(hlPayload.annotation.id) + "/proposition",
    { method: "POST" },
  );
  assert.equal(promoteRes.status, 200);
  const promoted = await promoteRes.json();
  assert.equal(promoted.proposition.sources[0].chapterTitle, "2026-11-21 日读");

  // Starting a lesson from Markdown document origin
  const lessonRes = await fetch(server.url + "api/learn/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      mode: "lesson",
      goal: "理解本文核心观点",
      origin: { documentId: doc.id, page: 1 },
    }),
  });
  assert.equal(lessonRes.status, 201);
  const lesson = await lessonRes.json();
  assert.deepEqual(lesson.readingOrigin, {
    documentId: doc.id,
    page: 1,
    chapterTitle: "2026-11-21 日读",
  });

  console.log("markdown reader ok");
} finally {
  await server.close();
  await rm(dir, { recursive: true, force: true });
}
