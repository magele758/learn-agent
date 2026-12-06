import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { WebReadingDocument, WebReadingPage } from "./types.ts";
import { documentPath } from "./import-pdf.ts";
import {
  parseArticle,
  discoverCatalog,
  articleBlocks,
  articleReferences,
  type ChapterLink,
} from "./web-extract.ts";
import { fetchWebPage, webUrl, WebImportError, type PageFetcher } from "./web-fetch.ts";
import { cacheWebOriginal } from "./web-original.ts";
export { WebImportError } from "./web-fetch.ts";

const MAX_SELECTION = 64;
const MAX_BATCH_BYTES = 140 * 1024 * 1024;
const MAX_ACTIVE_IMPORTS = 3;
const writes = new Map<string, Promise<unknown>>();
let activeImports = 0;

async function readCatalog(url: string, fetchPage: PageFetcher) {
  const entry = await fetchPage(webUrl(url).href);
  const article = parseArticle(entry.html);
  const preview = discoverCatalog(article, entry.url);
  return { entry, article, preview: { ...preview, maxSelection: MAX_SELECTION } };
}

export async function previewWebsite(url: string, fetchPage = fetchWebPage) {
  return (await readCatalog(url, fetchPage)).preview;
}

async function readExisting(file: string, id: string): Promise<WebReadingDocument | undefined> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const record = JSON.parse(raw) as WebReadingDocument;
  if (record.kind !== "web" || record.id !== id || !Array.isArray(record.pages)) {
    throw new Error("网页资料记录格式无效。");
  }
  return record;
}

async function publish(file: string, document: WebReadingDocument) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, JSON.stringify(document) + "\n", { flag: "wx", mode: 0o600 });
    await rename(tmp, file);
  } finally {
    await unlink(tmp).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

type ChapterContent = Omit<WebReadingPage, "page">;
type FailedChapter = { title: string; url: string; reason: string };

async function importSelected(dir: string, url: string, selectedUrls: string[], fetchPage: PageFetcher) {
  if (!Array.isArray(selectedUrls) || !selectedUrls.length || selectedUrls.length > MAX_SELECTION) {
    throw new WebImportError(400, `每次请选择 1 至 ${MAX_SELECTION} 个章节。`);
  }
  const selected = new Set(selectedUrls.map((link) => webUrl(link).href));
  const { entry, article, preview } = await readCatalog(url, fetchPage);
  const order = new Map(preview.chapters.map((item, i) => [item.url, i]));
  if ([...selected].some((link) => !order.has(link)))
    throw new WebImportError(400, "选择中含有未列入这个目录的章节，请重新预览。");

  // Deep links to different chapters of the same directory share one book.
  const anchor = preview.chapters[0].url;
  const id = "web-" + createHash("sha256").update(anchor).digest("hex").slice(0, 20);
  const file = path.resolve(documentPath(dir, id));
  const original = await readExisting(file, id);
  const existing = new Set(original?.pages.map((page) => page.url));
  const pending = preview.chapters.filter(
    (chapter) => selected.has(chapter.url) && !existing.has(chapter.url),
  );
  const contents: ChapterContent[] = [],
    failures: FailedChapter[] = [];
  let next = 0,
    bytes = entry.bytes;
  const deadline = Date.now() + 150000;
  const origin = new URL(entry.url).origin;
  async function collect(chapter: ChapterLink) {
    if (Date.now() > deadline || bytes > MAX_BATCH_BYTES)
      throw new WebImportError(413, "本次读取已达到上限，可稍后单独重试这一章。");
    let fetched = entry;
    if (chapter.url !== entry.url) {
      fetched = await fetchPage(chapter.url, origin);
      bytes += fetched.bytes;
      if (bytes > MAX_BATCH_BYTES) throw new WebImportError(413, "本次读取内容过大，可分批导入。");
    }
    const source = fetched === entry ? article : parseArticle(fetched.html);
    const blocks = articleBlocks(source);
    const references = articleReferences(source, fetched.url, blocks);
    // Use the exact response used for this chapter's text and highlights.
    await cacheWebOriginal(dir, id, chapter.url, fetched.html, fetched.url);
    contents.push({
      ...chapter,
      order: order.get(chapter.url)!,
      blocks,
      references,
      text: blocks.map((b) => b.text).join("\n\n"),
    });
  }
  async function worker() {
    while (next < pending.length) {
      const chapter = pending[next++];
      try {
        await collect(chapter);
      } catch (error) {
        failures.push({
          url: chapter.url,
          title: chapter.title,
          reason: error instanceof WebImportError ? error.message : "该章暂时无法读取。",
        });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, pending.length) }, worker));
  contents.sort((a, b) => a.order - b.order);
  failures.sort((a, b) => order.get(a.url)! - order.get(b.url)!);

  const merge = async () => {
    // Re-read under the per-book writer queue. Overlapping requests keep prior chapter numbers and original quotes.
    const latest = await readExisting(file, id);
    const oldPages = latest?.pages ?? [];
    const urls = new Set(oldPages.map((p) => p.url));
    const fresh = contents.filter((c) => !urls.has(c.url));
    if (!fresh.length) {
      if (latest) return { document: latest, alreadyImported: true, failures };
      throw new WebImportError(
        422,
        failures.length ? `未能导入章节：${failures[0].title} · ${failures[0].reason}` : "没有可导入的章节。",
      );
    }
    let lastPage = oldPages.reduce((highest, p) => Math.max(highest, p.page), 0);
    const document: WebReadingDocument = {
      id,
      kind: "web",
      title: preview.title,
      sourceUrl: latest?.sourceUrl ?? preview.url,
      importedAt: latest?.importedAt ?? new Date().toISOString(),
      pages: [
        ...oldPages.map((page) => ({ ...page, order: order.get(page.url) ?? page.order })),
        ...fresh.map((chapter) => ({ ...chapter, page: ++lastPage })),
      ],
    };
    await publish(file, document);
    return { document, alreadyImported: false, failures };
  };
  const previous = writes.get(file) ?? Promise.resolve();
  const job = previous.then(merge, merge);
  writes.set(file, job);
  try {
    return await job;
  } finally {
    if (writes.get(file) === job) writes.delete(file);
  }
}

export async function importWebsite(
  dir: string,
  url: string,
  selectedUrls: string[],
  fetchPage = fetchWebPage,
) {
  if (activeImports >= MAX_ACTIVE_IMPORTS) throw new WebImportError(429, "已有资料在导入，请稍后重试。");
  activeImports++;
  try {
    return await importSelected(dir, url, selectedUrls, fetchPage);
  } finally {
    activeImports--;
  }
}
