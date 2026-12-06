import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { documentPath } from "./import-pdf.ts";
import { startReader } from "./server.ts";
import { cacheWebOriginal, webOriginalHtml } from "./web-original.ts";
import type { WebReadingDocument, WebReadingPage } from "./types.ts";

const dir = await mkdtemp(path.join(os.tmpdir(), "learn-original-"));
const page: WebReadingPage = { page: 3, title: "Introduction", text: "hello", path: ["Guide"], order: 0,
  url: "https://docs.example.org/books/intro/", blocks: [] };
const other: WebReadingPage = { ...page, page: 5, title: "Checks", url: "https://docs.example.org/books/checks/", order: 1 };
const doc: WebReadingDocument = { kind: "web", id: "web-fixture", title: "Manual", sourceUrl: page.url,
  importedAt: new Date().toISOString(), pages: [page] };
const style = '@import "../type.css" screen; .article {color: navy}';
const sri = "sha384-" + createHash("sha384").update(style).digest("base64");
const cssUrl = "https://docs.example.org/main/theme.css";
const body = '<!doctype html><html lang="en"><head><link rel="stylesheet" href="/main/theme.css" integrity="' + sri +
  '"><link rel="stylesheet" href="/main/other.css" integrity="sha384-ignored"><meta http-equiv="refresh" content="300"></head>' +
  '<body class="reader"><nav id="mdbook-sidebar"></nav><article class="article" id="intro"><h1>Introduction</h1>' +
  '<a href="../checks/#example">Checks</a> <a href="#intro">Up</a> <a href="https://other.example/">Further reading</a>' +
  '<picture><source srcset="/small.png 320w, /big.png 1280w"><img alt="Diagram" src="figure.png"></picture>' +
  '<script type="application/json">{"build":"fixture"}</script><form><input></form></article></body></html>';
const unreachable = async (): Promise<never> => { throw Error("offline"); };
try {
  await cacheWebOriginal(dir, doc.id, page.url, body);
  const styles = async (url: string) => {
    if (url === cssUrl) return { url, css: style, hashes: [sri] };
    if (url.endsWith("type.css")) return { url, css: '@font-face {src:url("https://font.example.org/mono.woff2")}', hashes: [] };
    return { url, css: ".unexpected{color: purple}", hashes: [] };
  };
  const first = await webOriginalHtml(dir, doc, page, unreachable, styles);
  assert.match(first.html, /class="reader"/);
  assert.match(first.html, /class="article" id="intro"/);
  assert.match(first.html, /href="https:\/\/docs.example.org\/books\/checks\/#example" target="_blank"/);
  assert.match(first.html, /href="#intro"/);
  assert.match(first.html, /https:\/\/docs.example.org\/books\/intro\/figure.png/);
  assert.match(first.html, /https:\/\/docs.example.org\/small.png 320w, https:\/\/docs.example.org\/big.png 1280w/);
  assert.match(first.html, /@media screen/);
  assert.match(first.html, /color: navy/);
  assert.match(first.policy, /https:\/\/font.example.org/);
  assert.doesNotMatch(first.html, /<script|<form|http-equiv|unexpected/);
  doc.pages.push(other);
  const offline = await webOriginalHtml(dir, doc, page, unreachable, unreachable);
  assert.match(offline.html, /href="\/\?doc=web-fixture&amp;page=5&amp;view=original&amp;anchor=example" target="_top"/);
  assert.match(offline.html, /class="sidebar-scrollbox"/);
  assert.match(offline.html, /color: navy/);
  assert.match(offline.policy, /script-src 'none'/);
  assert.match(offline.policy, /form-action 'none'/);
  assert.match(offline.policy, /allow-same-origin/);
  assert.doesNotMatch(offline.policy, /allow-scripts/);
  const file = documentPath(dir, doc.id);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(doc));
  const server = await startReader({ dir, port: 0 });
  try {
    const url = server.url + "api/learn/library/web/original?doc=web-fixture&page=";
    const response = await fetch(url + "3");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.match(response.headers.get("content-security-policy")!, /frame-ancestors 'self'/);
    assert.match(await response.text(), /class="article"/);
    assert.equal((await fetch(url + "8")).status, 404);
  } finally { await server.close(); }
  console.log("Original layout, source integrity, nested styles, sandbox, late chapter links and offline reads passed");
} finally { await rm(dir, { recursive: true, force: true }); }
