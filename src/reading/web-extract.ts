import { parse, type DefaultTreeAdapterTypes as Html } from "parse5";
import type { WebBlock, WebReference } from "./types.ts";
import { WebImportError, webUrl } from "./web-fetch.ts";

export interface ChapterLink {
  title: string;
  url: string;
  path: string[];
}

const MAX_CATALOG = 400;
const NONCONTENT = new Set([
  "script",
  "style",
  "svg",
  "math",
  "template",
  "noscript",
  "iframe",
  "canvas",
  "object",
  "form",
  "button",
  "select",
  "footer",
  "nav",
]);
const CONTAINERS = new Set([
  "div",
  "section",
  "article",
  "main",
  "body",
  "aside",
  "figure",
  "figcaption",
  "details",
  "summary",
  "dl",
  "dt",
  "dd",
  "ul",
  "ol",
  "header",
]);
const PRIMARY_BLOCK = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "p", "pre", "blockquote", "li", "table"]);
const NON_CHAPTER =
  /\.(?:pdf|zip|tar|gz|png|svg|ico|jpe?g|webp|gif|avif|css|m?js|xml|json|txt|wasm|map|woff2?|ttf|mp[34]|webm)$/i;

function attr(el: Html.Element, name: string): string {
  return el.attrs.find((attr) => attr.name === name)?.value ?? "";
}
function classes(el: Html.Element): string[] {
  return attr(el, "class").split(/\s+/);
}
function element(n: Html.Node): n is Html.Element {
  return "tagName" in n;
}
function children(n: Html.Node): Html.Element[] {
  return "childNodes" in n ? n.childNodes.filter(element) : [];
}
function* descendants(root: Html.Node): Generator<Html.Element> {
  const stack = children(root).reverse();
  while (stack.length) {
    const node = stack.pop()!;
    yield node;
    // No useful article or navigation is embedded in graphics, scripts, styles or templates.
    if (!["svg", "math", "script", "style", "template"].includes(node.tagName)) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) {
        const child = node.childNodes[i];
        if (element(child)) stack.push(child);
      }
    }
  }
}
function ignore(el: Html.Element): boolean {
  return (
    NONCONTENT.has(el.tagName) ||
    el.attrs.some((a) => a.name === "hidden") ||
    attr(el, "aria-hidden") === "true" ||
    classes(el).some((name) =>
      [
        "heading-anchor",
        "header-anchor",
        "headerlink",
        "anchorjs-link",
        "footnote-back",
        "footnote-ref",
        "code-head",
        "sidebar",
        "breadcrumbs",
        "pager",
        "sr-only",
      ].includes(name),
    )
  );
}
function rawText(node: Html.Node, skipNested = false, depth = 0): string {
  if (depth > 100) return "";
  if ("value" in node) return node.value;
  if (!element(node) || ignore(node)) return "";
  if (node.tagName === "br") return "\n";
  if (node.tagName === "img") return attr(node, "alt");
  if (skipNested && ["ul", "ol", "pre", "table"].includes(node.tagName)) return "";
  return node.childNodes.map((child) => rawText(child, skipNested, depth + 1)).join("");
}
function clean(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}
function heading(el: Html.Element): string {
  return clean(rawText(el)).slice(0, 260);
}
function chapterUrl(anchor: Html.Element, base: URL): string | undefined {
  const href = attr(anchor, "href").trim();
  if (!href || href.startsWith("#") || anchor.attrs.some((a) => a.name === "download")) return;
  try {
    const url = webUrl(new URL(href, base).href);
    if (url.origin !== base.origin || NON_CHAPTER.test(url.pathname)) return;
    const docRoot = base.pathname.match(/^.*?\/(?:docs|documentation|handbook|manual)\//i)?.[0];
    if (docRoot && !url.pathname.startsWith(docRoot)) return;
    return url.href;
  } catch {
    return;
  }
}

function navPriority(el: Html.Element): number {
  const id = attr(el, "id").toLowerCase(),
    role = attr(el, "role").toLowerCase();
  const cls = classes(el),
    name = attr(el, "aria-label").toLowerCase();
  if (role === "doc-toc" || id === "mdbook-sidebar") return 6;
  if (
    (el.tagName === "nav" && /documentation|docs navigation|main navigation/.test(name)) ||
    cls.some((c) =>
      [
        "docs-sidebar",
        "theme-doc-sidebar-menu",
        "md-nav--primary",
        "wy-menu-vertical",
        "sidebar-tree",
        "VPSidebarNav",
        "sidebar-content",
        "book-summary",
      ].includes(c),
    )
  )
    return 5;
  if (id === "toc" || cls.includes("chapter") || /sidebar|sidenav/i.test(id + " " + cls.join(" "))) return 3;
  if (
    (el.tagName === "nav" || el.tagName === "aside") &&
    !/global|primary navigation|previous|footer|on this page|breadcrumb/i.test(name)
  )
    return 1;
  return 0;
}

function catalogFrom(root: Html.Element, base: URL) {
  const chapters: ChapterLink[] = [];
  const seen = new Set<string>();
  let truncated = false;
  function add(anchor: Html.Element, path: string[]) {
    const url = chapterUrl(anchor, base),
      title = heading(anchor);
    if (!url || !title || seen.has(url)) return;
    seen.add(url);
    if (chapters.length === MAX_CATALOG) {
      truncated = true;
      return;
    }
    chapters.push({ url, title, path });
  }
  function walk(node: Html.Element, path: string[], depth: number) {
    if (
      depth > 80 ||
      truncated ||
      ["header", "footer", "button", "select", "script", "style", "svg", "template"].includes(node.tagName)
    )
      return;
    if (node.tagName === "a") {
      add(node, path);
      return;
    }
    const kids = children(node);
    // Some sites group links under a heading without using nested lists.
    const groupLabel = kids.find(
      (el) =>
        classes(el).some((name) =>
          ["sidebar-group-title", "caption", "VPSidebarItem-title"].includes(name),
        ) ||
        /^h[2-6]$/.test(el.tagName) ||
        el.tagName === "summary",
    );
    const groupName = groupLabel && heading(groupLabel);
    if (groupName) {
      kids.filter((n) => n !== groupLabel).forEach((child) => walk(child, [...path, groupName], depth + 1));
      return;
    }
    const branch = kids.find((el) => ["ul", "ol"].includes(el.tagName));
    if (branch && node.tagName === "li") {
      const owner =
        kids.find((el) => el.tagName === "a") ??
        kids.flatMap((n) => (n !== branch ? children(n) : [])).find((el) => el.tagName === "a");
      const label = owner || kids.find((n) => ["span", "label", "p", "div"].includes(n.tagName));
      const title = label && heading(label);
      if (owner) add(owner, path);
      const nested = title ? [...path, title] : path;
      for (const child of kids)
        if (child.tagName === "ul" || child.tagName === "ol") walk(child, nested, depth + 1);
      return;
    }
    kids.forEach((child) => walk(child, path, depth + 1));
  }
  walk(root, [], 0);
  return { chapters, truncated };
}

export function parseArticle(html: string) {
  const tree = parse(html, { scriptingEnabled: false });
  const els = [...descendants(tree)];
  const main =
    els.find(
      (n) =>
        n.tagName === "article" && (classes(n).includes("markdown-body") || classes(n).includes("markdown")),
    ) ??
    els.find((n) => n.tagName === "article") ??
    els.find((n) => n.tagName === "main" || attr(n, "role") === "main") ??
    els.find((n) =>
      classes(n).some((c) => ["content", "document", "markdown-section", "rst-content", "prose"].includes(c)),
    ) ??
    // Older papers and W3C reports often put their sections directly in body.
    (els.some((n) => n.tagName === "p" && clean(rawText(n)).length >= 60)
      ? els.find((n) => n.tagName === "body") : undefined);
  const pageTitle = els.find((n) => n.tagName === "title");
  const titleText = pageTitle ? heading(pageTitle) : "";
  const h1 = main && [...descendants(main)].find((n) => n.tagName === "h1");
  const title = (h1 && heading(h1)) || titleText.split(/\s+[|·—–-]\s+/)[0] || "";
  return { main, els, title, titleText };
}

type Article = ReturnType<typeof parseArticle>;

export function discoverCatalog(article: Article, input: string) {
  const base = webUrl(input);
  const candidates = article.els
    .map((el) => ({ el, priority: navPriority(el) }))
    .filter((c) => c.priority > 0);
  // Prefer a semantic book tree with the current page in it over site navigation or per-page anchors.
  let chosen: { chapters: ChapterLink[]; truncated: boolean } | undefined;
  let best = -1;
  for (const { el, priority } of candidates) {
    if (priority * 3 + 2 < best) continue;
    const catalog = catalogFrom(el, base);
    if (!catalog.chapters.length) continue;
    const containsEntry = catalog.chapters.some((c) => c.url === base.href);
    if (priority < 3 && (!containsEntry || catalog.chapters.length < 2)) continue;
    const score = priority * 3 + (containsEntry ? 2 : 0);
    if (score > best || (score === best && catalog.chapters.length > (chosen?.chapters.length ?? 0))) {
      best = score;
      chosen = catalog;
    }
  }
  const chapters = chosen?.chapters ?? [];
  const isCatalog = chapters.length > 1;
  if (!chapters.some((c) => c.url === base.href)) {
    if (!article.main || !article.title) throw new WebImportError(422, "没有识别到可阅读的正文或章节目录。");
    if (chapters.length >= MAX_CATALOG) chapters.pop();
    chapters.push({ url: base.href, title: article.title, path: [] });
  }
  const titleParts = article.titleText.split(/\s+[|·—–-]\s+/);
  const siteName = article.els.find((n) => n.tagName === "meta" && attr(n, "property") === "og:site_name");
  const bookName = titleParts
    .filter((part) => clean(part).toLowerCase() !== article.title.toLowerCase())
    .at(-1);
  const title =
    (isCatalog ? bookName || (siteName && attr(siteName, "content")) || base.hostname : article.title) ||
    base.hostname;
  return { title, url: base.href, chapters, truncated: chosen?.truncated ?? false };
}

export function articleBlocks(article: Article): WebBlock[] {
  if (!article.main) throw new WebImportError(422, "没有找到可阅读的文章正文。");
  const blocks: WebBlock[] = [];
  let chars = 0;
  function push(kind: WebBlock["kind"], value: string, level?: number, anchor?: string) {
    const text =
      kind === "code" ? value.replace(/^\r?\n|\r?\n$/g, "") : kind === "table" ? value.trim() : clean(value);
    if (!text.trim()) return;
    chars += text.length;
    if (chars > 600000 || blocks.length >= 6000) throw new WebImportError(413, "章节正文过长。");
    blocks.push({
      kind,
      text,
      ...(level ? { level } : {}),
      ...(anchor && anchor.length <= 160 ? { anchor } : {}),
    });
  }
  function walk(node: Html.Element, depth: number) {
    if (depth > 90 || ignore(node)) return;
    const tag = node.tagName;
    if (/^h[1-6]$/.test(tag)) {
      push("heading", rawText(node), Number(tag[1]), attr(node, "id"));
      return;
    }
    if (tag === "pre" || tag === "p" || tag === "blockquote") {
      push(tag === "pre" ? "code" : tag === "p" ? "paragraph" : "quote", rawText(node));
      return;
    }
    if (tag === "table") {
      const rows = [...descendants(node)].filter((el) => el.tagName === "tr");
      const lines = rows.map((row) =>
        children(row)
          .filter((n) => n.tagName === "td" || n.tagName === "th")
          .map((n) => clean(rawText(n)))
          .join("\t"),
      );
      push("table", lines.join("\n"));
      return;
    }
    if (tag === "li") {
      push("list-item", rawText(node, true));
      for (const kid of children(node))
        if (["ul", "ol", "table", "pre"].includes(kid.tagName)) walk(kid, depth + 1);
      return;
    }
    let inline = "";
    function flush() {
      push("paragraph", inline);
      inline = "";
    }
    for (const child of node.childNodes) {
      if (element(child) && (CONTAINERS.has(child.tagName) || PRIMARY_BLOCK.has(child.tagName))) {
        flush();
        walk(child, depth + 1);
      } else {
        inline += rawText(child);
      }
    }
    flush();
  }
  walk(article.main, 0);
  if (!blocks.some((block) => block.kind !== "heading"))
    throw new WebImportError(422, "这个章节没有可提取的正文。");
  return blocks;
}

/** Keep article links as data. Navigation, footnote back-links and hidden controls are excluded like article text. */
export function articleReferences(article: Article, sourceUrl: string, blocks: WebBlock[]): WebReference[] {
  if (!article.main) return [];
  const indexByText = new Map<string, number>();
  blocks.forEach((block, i) => {
    indexByText.set(block.text, indexByText.has(block.text) ? -1 : i);
  });
  const result: WebReference[] = [];
  const observed = new Set<string>();
  function walk(node: Html.Element, index: number, depth: number) {
    if (depth > 90 || ignore(node) || result.length >= 160) return;
    if (["p", "li", "blockquote"].includes(node.tagName)) {
      index = indexByText.get(clean(rawText(node, node.tagName === "li"))) ?? -1;
    }
    if (node.tagName === "a") {
      const href = attr(node, "href").trim();
      const label = clean(rawText(node));
      if (!href || href === "#" || href.length > 4096 || !label || label.length > 300) return;
      let url: URL;
      try {
        url = new URL(href, sourceUrl);
      } catch {
        return;
      }
      if (
        !["https:", "http:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.href.length > 4096
      )
        return;
      const text = blocks[index]?.text;
      const start = text?.indexOf(label) ?? -1;
      // Only link words in-place if both the original block and the words identify a unique span.
      const inline = start >= 0 && text.lastIndexOf(label) === start;
      const key = JSON.stringify([inline ? index : -1, label, url.href]);
      if (!observed.has(key)) {
        result.push({ label, url: url.href, ...(inline ? { blockIndex: index, start } : {}) });
        observed.add(key);
      }
      return;
    }
    for (const child of children(node)) walk(child, index, depth + 1);
  }
  walk(article.main, -1, 0);
  return result;
}
