import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { addAnnotation } from "./annotations.ts";
import { documentPath, loadDocument } from "./import-pdf.ts";
import { previewWebsite, importWebsite, WebImportError } from "./web-import.ts";
import { webUrl, type PageFetcher } from "./web-fetch.ts";

const base = "https://manual.example/docs/";
const alpha = base + "introduction.html",
  beta = base + "lessons.html",
  deep = base + "detail.html";
const nav = `<nav role="doc-toc"><header><a href="/">marketing</a></header><ul>
  <li><a href="introduction.html#intro">Introduction</a>
    <ul><li><a href="lessons.html">Lessons</a><ul><li><a href="detail.html#start">Details</a></li></ul></li></ul></li>
  <li><a href="/outside/">Not part of this book</a></li>
  <li><a href="https://outside.example/ads">Offsite</a></li>
  <li><a href="files.pdf">PDF</a></li></ul></nav>`;
const names = new Map([
  [alpha, "Introduction"],
  [beta, "Lessons"],
  [deep, "Details"],
]);
const called: string[] = [];
let failing = false;
const fixture: PageFetcher = async (url, origin) => {
  if (origin) assert.equal(origin, "https://manual.example");
  called.push(url);
  const title = names.get(url);
  if (!title || (failing && url === deep)) throw new WebImportError(502, "remote unavailable");
  const html = `<title>${title} · Example Manual</title><main><article>
  <h1>${title}<a class="heading-anchor" href="#title">#</a></h1>
  <p>Retrieve the <a href="lessons.html#section"><em>original</em></a> sentence.</p>
  <pre><code>if ready:\n    show("&lt;ok&gt;")</code></pre>
  <table><tr><th>Sort</th><th>Key</th></tr><tr><td>Chapter</td><td>Order</td></tr></table>
  <script>BAD_CONTENT</script><button>Copy</button></article><nav>previous next</nav></main>${nav}`;
  return { url, html, bytes: Buffer.byteLength(html) };
};
const dir = await mkdtemp(path.join(tmpdir(), "learn-web-import-check-"));
try {
  for (const input of [
    "file:///tmp/test",
    "https://localhost/docs",
    "http://127.0.0.1",
    "http://[::1]",
    "http://[::ffff:127.0.0.1]",
    "http://100.64.0.1",
    "https://user:pw@example.com",
    "https://example.org:444",
  ]) {
    assert.throws(() => webUrl(input), WebImportError);
  }
  const preview = await previewWebsite(deep + "#top", fixture);
  assert.equal(preview.title, "Example Manual");
  assert.deepEqual(
    preview.chapters.map((c) => [c.url, c.path]),
    [
      [alpha, []],
      [beta, ["Introduction"]],
      [deep, ["Introduction", "Lessons"]],
    ],
  );
  const start = await importWebsite(dir, deep, [deep], fixture);
  const initial = start.document;
  assert.equal(initial.pages[0].page, 1);
  assert.equal(initial.pages[0].references?.[0].url, beta + "#section");
  assert.equal(initial.pages[0].order, 2);
  assert.equal(initial.pages[0].blocks.find((b) => b.kind === "code")?.text, 'if ready:\n    show("<ok>")');
  assert.match(
    initial.pages[0].blocks.find((b) => b.kind === "table")?.text ?? "",
    /Sort\tKey\nChapter\tOrder/,
  );
  assert(!/BAD_CONTENT|Copy|previous next|Details#/.test(initial.pages[0].text));
  const annotation = await addAnnotation(dir, {
    documentId: initial.id,
    page: 1,
    quote: "Retrieve the original sentence.",
    document: initial,
  });
  await Promise.all([
    importWebsite(dir, alpha, [alpha, beta], fixture),
    importWebsite(dir, beta, [beta], fixture),
  ]);
  const stored = await loadDocument(dir, initial.id);
  assert(stored.kind === "web");
  assert.equal(stored.pages.length, 3);
  assert.equal(new Set(stored.pages.map((p) => p.page)).size, 3);
  assert.equal(stored.pages.find((p) => p.page === annotation.page)?.url, deep);
  assert.deepEqual(
    [...stored.pages].sort((a, b) => a.order - b.order).map((p) => p.url),
    [alpha, beta, deep],
  );
  const file = documentPath(dir, initial.id);
  const before = await readFile(file, "utf8");
  called.length = 0;
  assert((await importWebsite(dir, alpha, [alpha, beta], fixture)).alreadyImported);
  assert.deepEqual(called, [alpha]);
  assert.equal(before, await readFile(file, "utf8"));
  await assert.rejects(importWebsite(dir, alpha, ["https://manual.example/docs/elsewhere"], fixture), /目录/);
  failing = true;
  const partialDir = path.join(dir, "partial");
  const partial = await importWebsite(partialDir, alpha, [alpha, deep], fixture);
  assert.deepEqual(
    partial.failures.map((f) => f.url),
    [deep],
  );
  assert.equal(partial.document.pages.length, 1);
  failing = false;
  const retry = await importWebsite(partialDir, alpha, [deep], fixture);
  assert.deepEqual(
    retry.document.pages.map((p) => p.url),
    [alpha, deep],
  );
  const grouped = await previewWebsite(beta, async (url) => {
    const html = `<title>Lessons | Classroom</title>
      <nav aria-label="Global navigation"><a href="/pricing/">Pricing</a></nav>
      <aside class="docs-sidebar"><nav aria-label="Documentation navigation">
      <div class="sidebar-group"><p class="sidebar-group-title">Foundations</p>
      <div class="sidebar-group-items"><a href="introduction.html">Start</a></div></div>
      <div class="sidebar-group"><p class="sidebar-group-title">Guides</p>
      <div class="sidebar-group-items"><a href="lessons.html">Lessons</a></div></div>
      </nav></aside><main><article><h1>Lessons</h1><p>Chapter body</p></article></main>
      <nav aria-label="Table of contents"><a href="#in-page">In this page</a></nav>`;
    return { url, html, bytes: Buffer.byteLength(html) };
  });
  assert.equal(grouped.title, "Classroom");
  assert.deepEqual(
    grouped.chapters.map((c) => [c.url, c.path]),
    [
      [alpha, ["Foundations"]],
      [beta, ["Guides"]],
    ],
  );
  const single = await previewWebsite(alpha, async (url) => ({
    url,
    html: "<title>Article</title><article><p>Example</p></article>",
    bytes: 52,
  }));
  assert.equal(single.chapters.length, 1);
  assert.equal(single.title, "Article");
  console.log("web import ok");
} finally {
  await rm(dir, { recursive: true, force: true });
}
