import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { defaultTreeAdapter as tree, html, parse, serialize, type DefaultTreeAdapterTypes as Html } from "parse5";
import type { WebReadingDocument, WebReadingPage } from "./types.ts";
import { fetchWebPage, fetchWebStylesheet, webUrl, WebImportError, type PageFetcher } from "./web-fetch.ts";

const HTML = html.NS.HTML;
const SVG = html.NS.SVG;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const pending = new Map<string, Promise<unknown>>();
type Sheet = Awaited<ReturnType<typeof fetchWebStylesheet>>;
type FetchStyle = typeof fetchWebStylesheet;
interface OriginalSource { url: string; html: string }

function once<T>(key: string, load: () => Promise<T>): Promise<T> {
  const active = pending.get(key);
  if (active) return active as Promise<T>;
  const task = load().finally(() => pending.delete(key));
  pending.set(key, task);
  return task;
}

async function cached<T>(file: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(file, "utf8")) as T; }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
}
async function store(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + randomUUID();
  try {
    await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    await rename(temp, file);
  } finally { await rm(temp, { force: true }); }
}

function sourceFile(dir: string, id: string, url: string): string {
  if (!/^[\w-]{1,80}$/.test(id)) throw new WebImportError(400, "文档编号无效。");
  return path.join(dir, "data", "reading", "originals", id, digest(webUrl(url).href) + ".json");
}

export function cacheWebOriginal(dir: string, documentId: string, chapterUrl: string, source: string, finalUrl = chapterUrl) {
  const url = webUrl(finalUrl);
  if (url.origin !== webUrl(chapterUrl).origin) throw new WebImportError(400, "来源与章节地址不一致。");
  return store(sourceFile(dir, documentId, chapterUrl), { url: url.href, html: source });
}

const allowedHtml = new Set(("html head body title meta link style main article section header footer nav aside div span " +
  "h1 h2 h3 h4 h5 h6 p a ul ol li dl dt dd table thead tbody tfoot tr td th caption col colgroup " +
  "pre code kbd samp var sub sup small strong em mark b i u s del ins q blockquote figure figcaption " +
  "abbr address cite br hr img picture source video audio track time data details summary button label select option " +
  "bdi bdo wbr ruby rt rp fieldset legend menu hgroup meter progress input").split(" "));
const allowedSvg = new Set(("svg g path circle ellipse rect line polyline polygon defs symbol use text tspan desc title " +
  "linearGradient radialGradient stop clipPath mask pattern marker").split(" "));
const stylesExpected = new Map<string, number>([["sha256", 1], ["sha384", 2], ["sha512", 3]]);

function attr(el: Html.Element, name: string) { return el.attrs.find((a) => a.name === name)?.value || ""; }
function set(el: Html.Element, name: string, value: string) {
  const key = el.attrs.find((a) => a.name === name);
  if (key) key.value = value;
  else el.attrs.push({ name, value });
}
function element(name: string) { return tree.createElement(name, HTML, []); }
function safeUrl(value: string, base: string): URL | undefined {
  try {
    const url = new URL(value, base);
    webUrl(url.href); // Reject local addresses, credentials and special schemes.
    return url;
  } catch { return; }
}
function acceptedIntegrity(integrity: string, sheet: Sheet) {
  const declarations = integrity.trim().split(/\s+/).map((s) => s.split("?")[0])
    .filter((s) => stylesExpected.has(s.split("-")[0]));
  const rank = (entry: string) => stylesExpected.get(entry.split("-")[0])!;
  const strongest = Math.max(...declarations.map(rank));
  return !declarations.length || declarations.some((s) => rank(s) === strongest && sheet.hashes.includes(s));
}
function localChapter(id: string, page: number, fragment: string) {
  const query = new URLSearchParams({ doc: id, page: String(page), view: "original" });
  if (fragment) {
    let anchor = fragment.slice(1);
    try { anchor = decodeURIComponent(anchor); } catch { /* Preserve a malformed literal fragment. */ }
    query.set("anchor", anchor);
  }
  return "/?" + query;
}
function chapterKey(u: URL) { return u.origin + u.pathname.replace(/\/$/, "") + u.search; }

export async function webOriginalHtml(dir: string, doc: WebReadingDocument, page: WebReadingPage,
  fetchPage: PageFetcher = fetchWebPage, fetchStyle: FetchStyle = fetchWebStylesheet) {
  const file = sourceFile(dir, doc.id, page.url);
  const source = await once(file, async () => {
    const prior = await cached<OriginalSource>(file);
    if (prior) return prior;
    const result = await fetchPage(page.url, new URL(page.url).origin);
    await cacheWebOriginal(dir, doc.id, page.url, result.html, result.url);
    return { url: result.url, html: result.html };
  });
  const root = parse(source.html);
  const documentEl = root.childNodes.find((n) => "tagName" in n && n.tagName === "html") as Html.Element;
  const head = documentEl.childNodes.find((n) => "tagName" in n && n.tagName === "head") as Html.Element;
  const body = documentEl.childNodes.find((n) => "tagName" in n && n.tagName === "body") as Html.Element;
  const base = head.childNodes.find((n) => "tagName" in n && n.tagName === "base" && attr(n,"href")) as Html.Element | undefined;
  const resolvedBase = base && safeUrl(attr(base,"href"), source.url);
  const baseUrl = resolvedBase?.href || source.url;
  const chapters = new Map(doc.pages.map((p) => [chapterKey(new URL(p.url)), p.page]));
  chapters.set(chapterKey(new URL(source.url)), page.page);
  const origins = new Set<string>();
  const sheets: Html.Element[] = [];
  let sidebar: Html.Element | undefined;
  let siteMenu: Html.Element | undefined, mobileButton: Html.Element | undefined;
  const ids = new Set<string>();
  let count = 0;
  function asset(value: string, base: string): string {
    if (!value) return "";
    if (/^data:image\/(?:png|gif|jpeg|webp|avif);base64,[\w+/=]+$/i.test(value)) return value;
    if (value.startsWith("#")) return value;
    const url = safeUrl(value, base);
    if (!url || url.protocol !== "https:" || origins.size >= 128 && !origins.has(url.origin)) return "";
    origins.add(url.origin);
    return url.href;
  }
  function css(value: string, base: string) {
    const cssUrl = (v: string) => JSON.stringify(asset(v, base));
    return value.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"]*))\s*\)/gi,
      (_full, quoted, single, unquoted) => "url(" + cssUrl((quoted ?? single ?? unquoted).trim()) + ")")
      .replace(/(@import\s+)(?:"([^"]*)"|'([^']*)')/gi, (_m, start, a, b) => start + cssUrl(a ?? b))
      .replace(/</g, "\\3c "); // Raw-text style elements must never acquire an HTML end tag.
  }
  const general = /^(?:id|class|style|title|lang|dir|role|hidden|open|width|height|alt|loading|decoding|datetime|start|reversed|colspan|rowspan|span|scope|abbr|value|for|selected|disabled|checked|type|controls|loop|muted|preload|kind|label|media|sizes|charset|content|name|rel|integrity|viewBox|preserveAspectRatio|d|x|y|x1|y1|x2|y2|cx|cy|r|rx|ry|fx|fy|offset|points|fill|stroke|transform|opacity|fill-rule|clip-rule|stroke-width|stroke-linecap|stroke-linejoin|stop-color|stop-opacity|gradientUnits|gradientTransform|maskUnits|text-anchor)$/;
  function clean(parent: Html.ParentNode, depth: number) {
    if (depth > 128 || count > 70_000) { parent.childNodes = []; return; }
    parent.childNodes = parent.childNodes.filter((el) => {
      if (!("tagName" in el)) return el.nodeName === "#text" || el.nodeName === "#documentType";
      count++;
      const tag = el.tagName;
      if (el.namespaceURI === HTML ? !allowedHtml.has(tag) : el.namespaceURI !== SVG || !allowedSvg.has(tag)) return false;
      if (tag === "meta" && !el.attrs.some((a) => a.name === "charset") && attr(el, "name").toLowerCase() !== "viewport") return false;
      if (tag === "input" && attr(el, "type") !== "checkbox") return false;
      if (tag === "link" && (!attr(el,"rel").toLowerCase().split(/\s+/).includes("stylesheet") || sheets.length >= 20)) return false;
      const href = attr(el, "href"), src = attr(el, "src"), poster = attr(el, "poster"), srcset = attr(el, "srcset");
      el.attrs = el.attrs.filter((a) => !a.namespace && (general.test(a.name) || /^(?:aria|data)-[\w-]+$/.test(a.name)));
      if (tag === "meta" && attr(el,"name").toLowerCase() !== "viewport") { el.attrs = []; set(el,"charset","utf-8"); }
      if (tag === "link") {
        const location = asset(href, baseUrl);
        if (!location) return false;
        set(el, "href", location); set(el, "rel", "stylesheet"); sheets.push(el);
      }
      if (tag === "a") {
        const url = href && safeUrl(href, href.startsWith("#") ? source.url : baseUrl);
        if (url) {
          const num = chapters.get(chapterKey(url));
          if (num === page.page && url.hash) { set(el, "href", url.hash); }
          else if (num !== undefined) { set(el, "href", localChapter(doc.id, num, url.hash)); set(el, "target", "_top"); }
          else { set(el, "href", url.href); set(el, "target", "_blank"); set(el, "rel", "noopener noreferrer"); }
        }
      }
      if (tag === "use" && /^#[\w:.-]+$/.test(href)) set(el,"href",href);
      if (tag === "img" || tag === "video" || tag === "audio" || tag === "source" || tag === "track") {
        const resource = asset(src, baseUrl);
        if (resource) set(el, "src", resource);
        if (poster && tag === "video") { const p = asset(poster, baseUrl); if (p) set(el,"poster",p); }
        const candidates = srcset.split(",").map((candidate) => {
          const parts = candidate.trim().split(/\s+/);
          if (parts.length > 2 || parts[1] && !/^(?:\d+w|\d*\.?\d+x)$/.test(parts[1])) return "";
          const address = asset(parts[0], baseUrl);
          return address ? [address,...parts.slice(1)].join(" ") : "";
        }).filter(Boolean);
        if (candidates.length) set(el, "srcset", candidates.join(", "));
        set(el, "referrerpolicy", "no-referrer");
      }
      if (["button","select"].includes(tag)) set(el,"disabled","");
      const id = attr(el,"id"), classes = attr(el,"class").split(/\s+/);
      if (id) ids.add(id);
      if (tag === "aside" && classes.includes("docs-sidebar") || tag === "nav" && id === "TOC") siteMenu = el;
      if (tag === "button" && (classes.includes("menu-toggle") || (attr(el,"aria-label") === "expand" && siteMenu?.tagName === "nav"))) mobileButton = el;
      if (id === "mdbook-sidebar") sidebar = el;
      if (tag === "style") {
        const raw = el.childNodes.map((n) => "value" in n ? n.value : "").join("");
        el.childNodes = []; tree.insertText(el, css(raw, baseUrl));
      } else clean(el, depth + 1);
      const inline = attr(el,"style"); if (inline) set(el,"style",css(inline,baseUrl));
      return true;
    });
  }
  clean(root, 0);
  // mdBook can leave an empty sidebar for its JS loader. Build the native ordered chapter list.
  if (sidebar && !serialize(sidebar).includes("<a ") && doc.pages.length > 1) {
    const scroll = element("div"); set(scroll,"class","sidebar-scrollbox");
    const list = element("ol"); set(list,"class","chapter"); tree.appendChild(scroll,list); tree.appendChild(sidebar,scroll);
    const groups = new Map<string, Html.Element>([["[]", list]]);
    for (const p of [...doc.pages].sort((a,b) => a.order-b.order)) {
      let into = list;
      for (let i = 0; i < p.path.length; i++) {
        const key = JSON.stringify(p.path.slice(0, i+1));
        let group = groups.get(key);
        if (!group) {
          const item = element("li"); set(item,"class","chapter-item expanded"); tree.insertText(item,p.path[i]);
          group = element("ol"); set(group,"class","section"); tree.appendChild(item,group); tree.appendChild(into,item); groups.set(key,group);
        }
        into = group;
      }
      const li=element("li"), a=element("a"); set(li,"class","chapter-item expanded");
      set(a,"href",localChapter(doc.id,p.page,"")); set(a,"target","_top"); if (p.page===page.page) set(a,"class","active");
      tree.insertText(a,p.title);tree.appendChild(li,a);tree.appendChild(into,li);
    }
  }
  // Some publishers collapse their entire directory on phones and open it with JavaScript.
  // Let their existing menu button show the same sanitized chapter directory without running JS.
  if (siteMenu && mobileButton) {
    let id = "reader-chapter-menu";
    while (ids.has(id)) id += "-";
    const menu = element("nav"); set(menu,"popover","auto"); set(menu,"id",id); set(menu,"aria-label","Chapters");
    const menuCss = "width:min(23rem,85vw);max-height:75vh;overflow:auto;padding:1rem;box-sizing:border-box;" +
      "background:var(--surface-raised,var(--color-bg,Canvas));color:var(--foreground,var(--color-fg,CanvasText));" +
      "border:1px solid currentColor;border-radius:8px;font:inherit";
    set(menu,"style",menuCss);
    function copyMenu(parent: Html.ParentNode, to: Html.Element) {
      for (const n of parent.childNodes) {
        if ("value" in n) tree.insertText(to,n.value);
        if (!("tagName" in n) || !["ul","ol","li","div","p","strong","a","span","nav"].includes(n.tagName)) continue;
        const clone = element(n.tagName);
        for (const name of ["href","target","rel","class","aria-current"]) if (attr(n,name)) set(clone,name,attr(n,name));
        if (n.tagName === "a") set(clone,"style","display:block;padding-block:.25rem");
        if (n.tagName === "ul" || n.tagName === "ol") set(clone,"style","display:block;padding-inline-start:1rem;list-style:none");
        copyMenu(n,clone);tree.appendChild(to,clone);
      }
    }
    const dismiss = element("button");
    set(dismiss,"type","button"); set(dismiss,"popovertarget",id); set(dismiss,"popovertargetaction","hide");
    set(dismiss,"aria-label","Close navigation"); set(dismiss,"style","float:right"); tree.insertText(dismiss,"×"); tree.appendChild(menu,dismiss);
    copyMenu(siteMenu,menu);
    mobileButton.attrs = mobileButton.attrs.filter(a => a.name !== "disabled" && a.name !== "aria-expanded");
    set(mobileButton,"type","button"); set(mobileButton,"popovertarget",id); tree.appendChild(body,menu);
  }
  function loadSheet(url: string) {
    const file = path.join(dir,"data","reading","originals","_styles",digest(url)+".json");
    return once(file, async () => {
      const previous = await cached<Sheet>(file);
      if (previous) return previous;
      const loaded = await fetchStyle(url);
      await store(file, loaded);
      return loaded;
    });
  }
  // Imports live in the stylesheet's own URL space. Inline common imports so their fonts have
  // both an absolute URL and the original site's font origin in the sandbox policy.
  let importCount = 0;
  async function expandSheet(sheet: Sheet, ancestors: string[]): Promise<string> {
    const normalized = css(sheet.css, sheet.url);
    const imports = /@import\s+(?:url\(\s*"([^"]+)"\s*\)|"([^"]+)")\s*([^;{}]*);/gi;
    let output = "", position = 0;
    for (const match of normalized.matchAll(imports)) {
      output += normalized.slice(position, match.index);
      position = match.index! + match[0].length;
      const url = match[1] || match[2], qualifier = match[3].trim();
      if (!url.startsWith("https://") || ancestors.includes(url)) continue;
      if (ancestors.length >= 4 || importCount >= 16 || /^(?:layer|supports)\b/i.test(qualifier)) {
        output += match[0]; continue;
      }
      importCount++;
      try {
        const child = await loadSheet(url);
        const childCss = await expandSheet(child, [...ancestors, url]);
        output += qualifier ? "@media " + qualifier + "{" + childCss + "}" : childCss;
      } catch { output += match[0]; }
    }
    return output + normalized.slice(position);
  }
  // Embed the original styles in cascade order. The stylesheet cache is shared across chapters.
  for (let start = 0; start < sheets.length; start += 4) {
    await Promise.all(sheets.slice(start,start+4).map(async (link) => {
      const url = attr(link,"href");
      try {
        const sheet = await loadSheet(url);
        if (!acceptedIntegrity(attr(link,"integrity"), sheet)) { tree.detachNode(link); return; }
        const style = element("style"); const media = attr(link,"media"); if (media) set(style,"media",media);
        tree.insertText(style, await expandSheet(sheet,[sheet.url]));
        tree.insertBefore(link.parentNode!,style,link);tree.detachNode(link);
      } catch {
        // Keep the browser's normal stylesheet request and SRI policy when server-side fetching is unavailable.
        set(link,"referrerpolicy","no-referrer"); if (attr(link,"integrity")) set(link,"crossorigin","anonymous");
      }
    }));
  }
  const hosts = [...origins].join(" ");
  // Allow same-origin access for the parent reader's selection/highlighting while keeping all scripts disabled.
  const policy = "default-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; " +
    "frame-ancestors 'self'; sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation; " +
    "style-src 'unsafe-inline' " + hosts + "; img-src data: " + hosts + "; font-src data: " + hosts + "; media-src " + (hosts || "'none'");
  return { html: serialize(root), policy };
}

const SKIP_TEXT_TAGS = new Set(["head", "script", "style", "template", "noscript", "title"]);
const BLOCK_TEXT_TAGS = new Set([
  "p", "div", "section", "article", "main", "aside", "header", "footer", "nav",
  "h1", "h2", "h3", "h4", "h5", "h6", "li", "tr", "blockquote", "pre", "figcaption", "dt", "dd", "br", "hr",
]);

function visibleTextFromHtml(sourceHtml: string): string {
  const root = parse(sourceHtml, { scriptingEnabled: false });
  const parts: string[] = [];
  function walk(node: Html.Node, depth: number) {
    if (depth > 128) return;
    if ("value" in node && node.nodeName === "#text") {
      parts.push(node.value);
      return;
    }
    if (!("tagName" in node)) {
      if ("childNodes" in node) {
        for (const child of node.childNodes) walk(child, depth + 1);
      }
      return;
    }
    if (SKIP_TEXT_TAGS.has(node.tagName)) return;
    const isBlock = BLOCK_TEXT_TAGS.has(node.tagName);
    if (isBlock) parts.push("\n");
    for (const child of node.childNodes) walk(child, depth + 1);
    if (isBlock) parts.push("\n");
  }
  walk(root, 0);
  return parts.join("").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Reads the already-cached original HTML text without performing network I/O. */
export async function readCachedWebOriginalText(
  dir: string,
  doc: WebReadingDocument,
  page: WebReadingPage,
): Promise<string | undefined> {
  try {
    const prior = await cached<OriginalSource>(sourceFile(dir, doc.id, page.url));
    if (!prior?.html) return undefined;
    return visibleTextFromHtml(prior.html);
  } catch {
    return undefined;
  }
}

/** Extracts a surrounding text window around a quote using whitespace/zero-width-insensitive matching. */
export function extractQuoteContext(fullText: string, quote: string, radius = 1400): string | undefined {
  const strip = /[\s\u00a0\u200b\u200c\u200d\ufeff\u00ad]/;
  const needle = quote.replace(/[\s\u00a0\u200b\u200c\u200d\ufeff\u00ad]+/g, "");
  if (!needle) return undefined;
  let compact = "";
  const map: number[] = [];
  for (let i = 0; i < fullText.length; i += 1) {
    if (strip.test(fullText[i]!)) continue;
    compact += fullText[i]!;
    map.push(i);
  }
  const hit = compact.indexOf(needle);
  if (hit < 0) return undefined;
  const startIdx = Math.max(0, (map[hit] ?? 0) - radius);
  const endIdx = Math.min(fullText.length, (map[hit + needle.length - 1] ?? fullText.length) + 1 + radius);
  return fullText.slice(startIdx, endIdx).trim() || undefined;
}
