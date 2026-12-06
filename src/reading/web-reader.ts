import { chapterContext } from "./chapter-context.ts";
import type { WebReadingDocument, WebReadingPage, WebReference } from "./types.ts";

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (letter) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[letter]!,
  );
}

/** Shared by the PDF reader and the chapter reader, with the same annotation API. */
export function readerNotesHtml(documentId: string): string {
  return `  <div id="selection-toolbar" role="group" aria-label="选中文本操作" hidden>
    <button type="button" data-skill="note">写批注</button>
    <button type="button" data-skill="ask">旁注追问</button>
    <button type="button" data-skill="analogy">通俗类比</button>
    <button type="button" data-skill="example">举个例子</button>
    <button type="button" data-skill="principle">深挖原理</button>
  </div>
  <aside id="notes-panel" hidden data-document-id="${escapeHtml(documentId)}" aria-label="阅读批注">
    <div class="panel-head"><h2 id="panel-title">阅读批注</h2><button type="button" id="tab-close" aria-label="收起批注" title="收起批注">×</button></div>
    <div id="notes-index" hidden></div>
    <div id="composer">
      <p id="picked"></p>
      <label for="note">我的笔记</label>
      <textarea id="note" rows="3" placeholder="写下这句话让你想到什么"></textarea>
      <label for="question">问题</label>
      <textarea id="question" rows="2" placeholder="想问老师什么？"></textarea>
      <div class="actions">
        <button type="button" id="save">保存批注</button>
        <button type="button" id="ask">保存并提问</button>
      </div>
    </div>
    <p id="status" role="status"></p>
    <section id="detail" hidden>
      <p id="detail-badge"></p>
      <p id="detail-quote"></p>
      <p id="detail-note" hidden></p>
      <p id="detail-pin" hidden></p>
      <div id="detail-turns"></div>
      <div class="actions">
        <button type="button" data-skill="analogy">通俗类比</button>
        <button type="button" data-skill="example">举个例子</button>
        <button type="button" data-skill="principle">深挖原理</button>
        <button type="button" data-skill="distill">凝练一句话</button>
      </div>
      <label for="follow-up">继续问</label>
      <textarea id="follow-up" rows="2"></textarea>
      <div class="actions">
        <button type="button" id="follow-ask">追问</button>
        <button type="button" id="mark-mastered">标记已掌握</button>
        <button type="button" id="locate">定位原文</button>
        <button type="button" id="promote">收成命题</button>
        <button type="button" id="delete-annotation" class="danger-action">删除批注</button>
      </div>
      <div id="also"></div>
    </section>
  </aside>`;
}

interface OpenedWebReader {
  document: WebReadingDocument;
  page: number | null;
  quote: string;
  sessionId: string;
}

interface TocNode {
  title: string;
  chapter?: WebReadingPage;
  children: TocNode[];
}

function tocTree(chapters: WebReadingPage[]): TocNode[] {
  const roots: TocNode[] = [];
  for (const chapter of chapters) {
    let siblings = roots;
    for (const group of chapter.path) {
      let parent = siblings.find((node) => node.title === group);
      if (!parent) {
        parent = { title: group, children: [] };
        siblings.push(parent);
      }
      siblings = parent.children;
    }
    const parentWithContent = siblings.find((node) => node.title === chapter.title && !node.chapter);
    if (parentWithContent) parentWithContent.chapter = chapter;
    else siblings.push({ title: chapter.title, chapter, children: [] });
  }
  return roots;
}

function chapterUrl(doc: string, page: number, session: string): string {
  const query = new URLSearchParams({ doc, page: String(page) });
  if (session) query.set("session", session);
  return "/?" + escapeHtml(query.toString());
}

function renderToc(chapters: WebReadingPage[], opened: OpenedWebReader, active: number): string {
  let groupId = 0;
  function renderNodes(nodes: TocNode[]): string {
    return nodes
      .map(({ title, chapter, children }) => {
        const escaped = escapeHtml(title);
        const chapterLink = chapter
          ? `<a data-chapter-page="${chapter.page}" data-chapter-title="${escaped}" ${chapter.page === active ? 'aria-current="page"' : ""} href="${chapterUrl(opened.document.id, chapter.page, opened.sessionId)}">${escaped}</a>`
          : "";
        if (!children.length) return `<li>${chapterLink}</li>`;
        const id = "toc-group-" + ++groupId;
        const label = chapterLink ? `aria-label="展开或收起 ${escaped}"` : "";
        const toggle = `<button class="branch-toggle" type="button" aria-expanded="true" aria-controls="${id}" ${label}>${chapterLink ? "" : escaped}<span aria-hidden="true">⌄</span></button>`;
        return `<li><div class="toc-line">${chapterLink}${toggle}</div><ul id="${id}">${renderNodes(children)}</ul></li>`;
      })
      .join("");
  }
  return `<ul class="toc-tree">${renderNodes(tocTree(chapters))}</ul>`;
}

function tableBlock(text: string): string {
  const rows = text.split("\n").map(
    (row) =>
      `<tr>${row
        .split("\t")
        .map((cell) => `<td>${escapeHtml(cell)}</td>`)
        .join("")}</tr>`,
  );
  return `<div class="table-scroll"><table><tbody>${rows.join("")}</tbody></table></div>`;
}

type ReaderReference = WebReference & { link: string; fallback?: string };

function articleLinks(chapter: WebReadingPage, opened: OpenedWebReader): ReaderReference[] {
  const chapters = new Map(opened.document.pages.map((item) => [item.url, item]));
  const links: ReaderReference[] = [];
  if (!Array.isArray(chapter.references)) return links;
  for (const ref of chapter.references) {
    if (!ref || typeof ref.label !== "string") continue;
    const parsed = externalUrl(ref.url);
    if (!parsed) continue;
    const external = escapeHtml(parsed.href);
    const hash = parsed.hash.slice(1);
    parsed.hash = "";
    const dest = chapters.get(parsed.href);
    const externalAttrs = `href="${external}" target="_blank" rel="noopener noreferrer"`;
    const label = escapeHtml(ref.label);
    if (!dest) {
      links.push({ ...ref, link: `<a ${externalAttrs}>${label}</a>` });
      continue;
    }
    let local = chapterUrl(opened.document.id, dest.page, opened.sessionId);
    let fallback: string | undefined;
    if (hash) {
      let anchor = hash;
      try {
        anchor = decodeURIComponent(hash);
      } catch {}
      const target = dest.blocks.findIndex((block) => block.kind === "heading" && block.anchor === anchor);
      if (target >= 0) {
        const title = target === 0 && (dest.blocks[0].level === 1 || dest.blocks[0].text === dest.title);
        local += title ? "#chapter-title" : "#section-" + String(target);
      } else {
        fallback = `<a ${externalAttrs}>${label} · 网站原段落 ↗</a>`;
      }
    }
    links.push({ ...ref, link: `<a href="${local}">${label}</a>`, fallback });
  }
  return links;
}

function chapterCopy(chapter: WebReadingPage, opened: OpenedWebReader): string {
  const references = articleLinks(chapter, opened);
  const displayed = new Set<ReaderReference>();
  function linkText(text: string, index: number): string {
    let html = "";
    let cursor = 0;
    const matching = references
      .filter((ref) => ref.blockIndex === index && Number.isInteger(ref.start))
      .sort((a, b) => a.start! - b.start!);
    for (const ref of matching) {
      const start = ref.start!;
      if (start < cursor || !text.startsWith(ref.label, start)) continue;
      html += escapeHtml(text.slice(cursor, start)) + ref.link;
      cursor = start + ref.label.length;
      displayed.add(ref);
    }
    return html + escapeHtml(text.slice(cursor));
  }
  const first = chapter.blocks[0];
  const containsTitle =
    first?.kind === "heading" && (first.level === 1 || first.text.trim() === chapter.title.trim());
  const title = containsTitle ? first.text : chapter.title;
  let inList = false;
  const parts: string[] = [];
  for (const [index, block] of chapter.blocks.entries()) {
    if (index === 0 && containsTitle) continue;
    const text = ["paragraph", "list-item", "quote"].includes(block.kind)
      ? linkText(block.text, index)
      : escapeHtml(block.text);
    if (block.kind === "list-item") {
      if (!inList) parts.push("<ul>");
      parts.push(`<li>${text}</li>`);
      inList = true;
      continue;
    }
    if (inList) parts.push("</ul>");
    inList = false;
    if (block.kind === "heading") {
      const level = Math.min(6, Math.max(2, Number(block.level) || 2));
      parts.push(`<h${level} id="section-${index}">${text}</h${level}>`);
    } else if (block.kind === "code") parts.push(`<pre><code>${text}</code></pre>`);
    else if (block.kind === "quote") parts.push(`<blockquote>${text}</blockquote>`);
    else if (block.kind === "table") parts.push(tableBlock(block.text));
    else parts.push(`<p>${text}</p>`);
  }
  if (inList) parts.push("</ul>");
  const heading = `<h1 id="chapter-title">${escapeHtml(title)}</h1>`;
  const copy = `<div id="chapter-copy">${heading}${parts.join("\n")}</div>`;
  const remaining = new Set<string>();
  for (const ref of references) {
    if (!displayed.has(ref)) remaining.add(ref.link);
    if (ref.fallback) remaining.add(ref.fallback);
  }
  if (!remaining.size) return copy;
  return (
    copy +
    `<section class="body-references"><h2>本章引用</h2><ul>${[...remaining].map((link) => `<li>${link}</li>`).join("")}</ul></section>`
  );
}

function neighborLink(chapter: WebReadingPage | undefined, label: string, opened: OpenedWebReader): string {
  if (!chapter) return "";
  return `<a href="${chapterUrl(opened.document.id, chapter.page, opened.sessionId)}"><small>${label}</small><strong>${escapeHtml(chapter.title)}</strong></a>`;
}

function externalUrl(url: string): URL | undefined {
  try {
    const parsed = new URL(url);
    if ((parsed.protocol === "https:" || parsed.protocol === "http:") && !parsed.username && !parsed.password)
      return parsed;
  } catch {}
  return undefined;
}

export function webReaderHtml(opened: OpenedWebReader, readerCss: string, readerScript: string): string {
  const { document, sessionId } = opened;
  const chapters = [...document.pages].sort((a, b) => a.order - b.order);
  const index = opened.page === null ? 0 : chapters.findIndex((chapter) => chapter.page === opened.page);
  const chapter = chapters[index];
  if (!chapter) throw new Error("资料中没有这个章节");
  const title = escapeHtml(document.title);
  const location = chapter.path.length ? chapter.path.map(escapeHtml).join(" / ") : "";
  const external = externalUrl(chapter.url);
  const source = external
    ? `<a href="${escapeHtml(external.href)}" rel="noopener noreferrer" target="_blank" class="original">网站原文 <span aria-hidden="true">↗</span></a>`
    : "";
  const learn =
    "/learn?" +
    escapeHtml(
      new URLSearchParams({
        doc: document.id,
        page: String(chapter.page),
        chapter: chapter.title,
      }).toString(),
    );
  const graphHref = "/learn?" + escapeHtml(new URLSearchParams({ tab: "knowledge", doc: document.id, page: String(chapter.page) }).toString());
  const matchingContext = escapeHtml(JSON.stringify(chapterContext(chapter)));
  const snapshotUrl = "/api/learn/library/web/original?" + escapeHtml(new URLSearchParams({ doc: document.id, page: String(chapter.page) }).toString());
  const switchChapter = (dest: WebReadingPage | undefined, label: string) => dest
    ? `<a href="${chapterUrl(document.id, dest.page, sessionId)}" title="${escapeHtml(dest.title)}">${label}</a>`
    : `<span class="unavailable" aria-disabled="true">${label}</span>`;
  const previous = neighborLink(chapters[index - 1], "← 上一章", opened);
  const next = neighborLink(chapters[index + 1], "下一章 →", opened);
  return `<!DOCTYPE html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(chapter.title)} · ${title} · Learn Agent</title>
<link rel="icon" href="/brand.svg" type="image/svg+xml">
<style>${readerCss}</style><link rel="stylesheet" href="/web-reader.css"><link rel="stylesheet" href="/markdown.css"><link rel="stylesheet" href="/agent-home-bot.css">
</head>
<body class="web-reader" data-open-page="${chapter.page}" data-explicit-page="${opened.page !== null}" data-open-quote="${escapeHtml(opened.quote)}" data-session="${escapeHtml(sessionId)}" data-doc-title="${title}">
<a href="#chapter-title" class="skip-copy">跳到章节正文</a>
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
  <details class="web-toc" id="web-toc" open><summary>章节目录 <span>${chapters.length} 章</span></summary>
    <nav aria-label="章节目录">${renderToc(chapters, opened, chapter.page)}</nav>
  </details>
  <div class="chapter-stage">
    <div id="tab-rail" role="group" aria-label="本章批注"></div>
    <main id="web-scroll" tabindex="-1">
      <article class="chapter-paper" aria-labelledby="chapter-title">
        <header class="chapter-meta"><div>第 ${index + 1} / ${chapters.length} 章${location ? `<span aria-hidden="true"> · </span>${location}` : ""}</div>${source}</header>
        ${chapterCopy(chapter, opened)}
        <nav class="chapter-neighbors" aria-label="章节翻页">${previous}${next}</nav>
      </article>
    </main>
    <section id="web-original" aria-label="网站原版排版" hidden>
      <iframe title="${escapeHtml(chapter.title)} · 网站原版" data-src="${snapshotUrl}" referrerpolicy="no-referrer"
        sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation"></iframe>
      <nav class="original-chapter-nav" aria-label="原版章节翻页">
        ${switchChapter(chapters[index - 1], "← 上一章")}<span>第 ${index + 1} / ${chapters.length} 章</span>${switchChapter(chapters[index + 1], "下一章 →")}${source}
      </nav>
    </section>
    <div id="reader-message" role="status"></div>
  </div>
  <div class="chapter-tools"><div class="chapter-tool-start"><div class="reader-modes" role="group" aria-label="阅读排版">
    <button type="button" data-reader-mode="original" title="保留网站的排版与目录，选中文字可批注或提问">网站原版</button>
    <button type="button" data-reader-mode="study" title="阅读提取的章节正文，选中文字可批注或提问">学习排版</button>
  </div><p class="selection-tip"><span aria-hidden="true">✎</span> 选中原文即可写批注或提问</p></div><div class="chapter-tool-actions">
    <details class="chapter-notes" id="chapter-notes" data-context="${matchingContext}">
      <summary>相关笔记<span id="related-count"></span></summary>
      <div class="chapter-note-panel"><strong>本章相关笔记</strong><div id="related-notes" role="status">正在读取笔记索引…</div>
      <a class="chapter-map" href="${graphHref}">在图谱中查看本章 →</a></div>
    </details><a class="study-chapter" href="${learn}">学这一章 <span aria-hidden="true">→</span></a></div></div>
</div>
</div>
${readerNotesHtml(document.id)}
</div>
<script src="/markdown.js"></script><script src="/agent-home-bot.js"></script><script src="/obsidian-metadata.js"></script><script src="/obsidian.js"></script><script src="/chapter-notes.js"></script><script src="/reader-highlights.js"></script><script src="/web-reader.js"></script><script>${readerScript}</script>
</body></html>`;
}
