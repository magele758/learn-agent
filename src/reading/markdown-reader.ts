import { renderMarkdownHtml } from "./markdown-api.ts";
import { readerNotesHtml } from "./web-reader.ts";
import type { MarkdownHeading, MarkdownReadingDocument } from "./types.ts";

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (letter) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[letter]!,
  );
}

interface OpenedMarkdownReader {
  document: MarkdownReadingDocument;
  page: number | null;
  quote: string;
  sessionId: string;
}

function renderHeadingToc(headings: MarkdownHeading[]): string {
  if (!headings.length) {
    return `<p class="md-toc-empty">本文暂无目录标题</p>`;
  }
  const minLevel = Math.min(...headings.map((h) => h.level));
  const items = headings
    .map((h) => {
      const depth = Math.min(4, Math.max(0, h.level - minLevel));
      return `<li class="md-toc-item md-toc-depth-${depth}"><a href="#${escapeHtml(h.id)}" data-heading-id="${escapeHtml(h.id)}">${escapeHtml(h.text)}</a></li>`;
    })
    .join("");
  return `<ul class="toc-tree md-toc-list">${items}</ul>`;
}

function renderFrontmatterBar(tags: string[], meta: Array<{ key: string; value: string }>): string {
  if (!tags.length && !meta.length) return "";
  const parts: string[] = [];
  for (const item of meta.slice(0, 8)) {
    parts.push(
      `<span class="md-frontmatter-meta"><strong>${escapeHtml(item.key)}</strong><span>${escapeHtml(item.value)}</span></span>`,
    );
  }
  for (const tag of tags.slice(0, 12)) {
    parts.push(`<span class="md-frontmatter-tag">#${escapeHtml(tag)}</span>`);
  }
  return `<div class="md-frontmatter" aria-label="文档属性">${parts.join("")}</div>`;
}

export function markdownReaderHtml(
  opened: OpenedMarkdownReader,
  readerCss: string,
  readerScript: string,
): string {
  const { document, sessionId } = opened;
  const rendered = renderMarkdownHtml(document.markdown, {
    idPrefix: "md-h-",
    skipFirstTitle: document.title,
  });
  const title = escapeHtml(document.title);
  const sourceName = escapeHtml(document.sourceName);
  const learnHref =
    "/learn?" +
    escapeHtml(
      new URLSearchParams({
        doc: document.id,
        page: "1",
        chapter: document.title,
      }).toString(),
    );
  const graphHref =
    "/learn?" +
    escapeHtml(
      new URLSearchParams({
        tab: "knowledge",
        doc: document.id,
        page: "1",
      }).toString(),
    );
  const matchContext = escapeHtml(
    JSON.stringify({
      page: 1,
      title: document.title,
      path: [],
      order: 0,
      url: "",
      headings: rendered.headings.slice(0, 18).map((h) => h.text.slice(0, 140)),
      excerpt: rendered.plainText.slice(0, 2200),
    }),
  );
  const frontmatterHtml = renderFrontmatterBar(rendered.frontmatter.tags, rendered.frontmatter.meta);
  const tocCountLabel = rendered.headings.length ? `${rendered.headings.length} 节` : "无标题";
  const tocOpenAttr = rendered.headings.length ? " open" : "";

  return `<!DOCTYPE html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Markdown · Learn Agent</title>
<link rel="icon" href="/brand.svg" type="image/svg+xml">
<style>${readerCss}</style><link rel="stylesheet" href="/web-reader.css"><link rel="stylesheet" href="/markdown.css"><link rel="stylesheet" href="/agent-home-bot.css">
<style>
.md-toc-list .md-toc-depth-1 a { padding-left: 1.2rem; }
.md-toc-list .md-toc-depth-2 a { padding-left: 1.85rem; font-size: 0.81rem; }
.md-toc-list .md-toc-depth-3 a,
.md-toc-list .md-toc-depth-4 a { padding-left: 2.4rem; font-size: 0.79rem; }
.md-toc-list a[aria-current="location"] { color: #833e2b; background: #f1e5dc; box-shadow: inset 2px 0 var(--forest); font-weight: 650; }
.md-toc-empty { margin: 0.6rem 0.45rem; color: var(--muted); font-size: 0.8rem; }
.md-doc-source { display: inline-flex; align-items: center; gap: 0.45rem; color: var(--muted); font-size: 0.8rem; min-width: 0; overflow: hidden; }
.md-doc-badge { flex: none; padding: 0.1rem 0.45rem; border-radius: 4px; background: #eee9dd; color: #5b4b38; font: 600 0.7rem/1.4 "IBM Plex Mono", ui-monospace, monospace; }
.md-doc-filename { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
</head>
<body class="web-reader md-reader" data-open-page="1" data-open-quote="${escapeHtml(opened.quote)}" data-session="${escapeHtml(sessionId)}" data-doc-title="${title}">
<a href="#chapter-title" class="skip-copy">跳到文档正文</a>
<div class="layout"><div class="pages">
<header class="reader-header">
  <div class="document-heading"><a href="/learn" class="reader-mark" aria-label="学习工作台"><img src="/brand.svg" alt="" width="42" height="42"></a>
    <div class="document-identity"><nav aria-label="面包屑"><a href="/learn">学习工作台</a><span>/</span><a href="/learn?tab=library">阅读资料</a></nav><p class="book-title">${title}</p></div>
  </div>
  <div class="reader-links">${sessionId ? `<a class="back-session" href="/learn?session=${encodeURIComponent(sessionId)}">回到会话</a>` : ""}
    <button type="button" id="notes-toggle" aria-expanded="false" aria-controls="notes-panel">批注 <span id="notes-count">…</span></button>
  </div>
</header>
<div class="chapter-layout">
  <details class="web-toc md-toc" id="web-toc"${tocOpenAttr}><summary>文档目录 <span>${tocCountLabel}</span></summary>
    <nav aria-label="文档目录">${renderHeadingToc(rendered.headings)}</nav>
  </details>
  <div class="chapter-stage">
    <div id="tab-rail" role="group" aria-label="本文批注"></div>
    <main id="web-scroll" tabindex="-1">
      <article class="chapter-paper" aria-labelledby="chapter-title">
        <header class="chapter-meta"><div>Markdown 文档<span aria-hidden="true"> · </span>${sourceName}</div><div>${tocCountLabel}</div></header>
        ${frontmatterHtml}
        <div id="chapter-copy" class="md-body">
          <h1 id="chapter-title">${title}</h1>
          ${rendered.html}
        </div>
      </article>
    </main>
    <div id="reader-message" role="status"></div>
  </div>
  <div class="chapter-tools">
    <div class="chapter-tool-start">
      <div class="md-doc-source"><span class="md-doc-badge">MD</span><span class="md-doc-filename" title="${sourceName}">${sourceName}</span></div>
      <p class="selection-tip"><span aria-hidden="true">✎</span> 选中原文即可写批注或提问</p>
    </div>
    <div class="chapter-tool-actions">
      <details class="chapter-notes" id="chapter-notes" data-context="${matchContext}">
        <summary>相关笔记<span id="related-count"></span></summary>
        <div class="chapter-note-panel"><strong>相关笔记</strong><div id="related-notes" role="status">正在读取笔记索引…</div>
        <a class="chapter-map" href="${graphHref}">在图谱中查看 →</a></div>
      </details>
      <a class="study-chapter" href="${learnHref}">学这篇文档 <span aria-hidden="true">→</span></a>
    </div>
  </div>
</div>
</div>
${readerNotesHtml(document.id)}
</div>
<script src="/markdown.js"></script><script src="/agent-home-bot.js"></script><script src="/obsidian-metadata.js"></script><script src="/obsidian.js"></script><script src="/chapter-notes.js"></script><script src="/reader-highlights.js"></script><script src="/markdown-reader.js"></script><script>${readerScript}</script>
</body></html>`;
}
