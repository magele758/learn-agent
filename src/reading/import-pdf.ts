import { chapterContext } from "./chapter-context.ts";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { PdfReadingDocument, ReadingDocument, ReadingPage } from "./types.ts";

const require = createRequire(import.meta.url);
const DOCUMENTS_DIR = path.join("data", "reading", "documents");
const UPLOADS_DIR = path.join("data", "reading", "uploads");
const MAX_PDF_BYTES = 32 * 1024 * 1024;
const MAX_PDF_STEM_BYTES = 200;

export interface PdfImportMetadata {
  title?: string;
  sourceUrl?: string;
  summary?: string;
}

export interface PdfBufferImportOptions extends PdfImportMetadata {
  filename: string;
}

type PdfSource = {
  data: Uint8Array;
  disableWorker: true;
  isEvalSupported: false;
  standardFontDataUrl: string;
};

type PdfDocument = {
  numPages: number;
  getPage: (pageNumber: number) => Promise<unknown>;
  destroy: () => Promise<unknown>;
};

const PDFJS_ENTRY = "pdfjs-dist/legacy/build/pdf.mjs";

export function documentPath(dir: string, id: string): string {
  return path.join(dir, DOCUMENTS_DIR, `${id}.json`);
}

export async function importPdf(
  dir: string,
  pdfPath: string,
  metadata?: PdfImportMetadata,
): Promise<PdfReadingDocument> {
  const sourcePath = path.resolve(pdfPath);
  const bytes = await readPdfBytes(sourcePath);
  // pdfjs detaches this buffer while opening the file. Hash first.
  const id = documentId(bytes);
  const pdf = await openPdf(bytes);
  try {
    const title = metadata?.title?.trim() || titleFromPath(sourcePath);
    const sourceUrl = metadata?.sourceUrl?.trim();
    const summary = metadata?.summary?.trim();
    const document: PdfReadingDocument = {
      id,
      title,
      sourcePath,
      ...(sourceUrl ? { sourceUrl } : {}),
      ...(summary ? { summary } : {}),
      importedAt: new Date().toISOString(),
      pages: await readPages(pdf),
    };
    await writeDocument(dir, document);
    return document;
  } finally {
    await closePdf(pdf);
  }
}

export async function importPdfBuffer(
  dir: string,
  bytes: Uint8Array,
  options: PdfBufferImportOptions,
): Promise<{ document: PdfReadingDocument; alreadyImported: boolean }> {
  if (bytes.byteLength > MAX_PDF_BYTES) {
    throw new Error("单个 PDF 最大为 32 MiB。");
  }
  if (!hasPdfHeader(bytes)) {
    throw new Error("文件缺少有效的 PDF 文件头。");
  }
  const safeFilename = sanitizePdfFilename(options.filename);
  const uploads = path.join(dir, UPLOADS_DIR);
  await mkdir(uploads, { recursive: true });
  const folder = await mkdtemp(path.join(uploads, "pdf-"));
  const source = path.join(folder, safeFilename);
  const staging = path.join(folder, ".import");
  let published = false;
  try {
    await writeFile(source, bytes, { flag: "wx", mode: 0o600 });
    const imported = await importPdf(staging, source, {
      title: options.title,
      sourceUrl: options.sourceUrl,
      summary: options.summary,
    }).catch(() => {
      throw new Error("无法读取这个 PDF，请检查文件是否损坏或有打开密码。");
    });
    const destination = documentPath(dir, imported.id);
    await mkdir(path.dirname(destination), { recursive: true });
    try {
      // Publish a fully parsed record exactly once, even across server processes.
      await link(documentPath(staging, imported.id), destination);
      published = true;
    } catch (error) {
      if (!isEexist(error)) throw error;
    }
    let document: PdfReadingDocument;
    if (published) {
      document = imported;
    } else {
      const existing = await loadDocument(dir, imported.id);
      if (existing.kind === "web" || existing.kind === "markdown") {
        throw new Error(`document ${imported.id} is not a PDF`);
      }
      document = existing;
    }
    return { document, alreadyImported: !published };
  } finally {
    // Published metadata references this PDF. Duplicates and failures own no source.
    await rm(published ? staging : folder, { recursive: true, force: true });
  }
}

export async function loadDocument(dir: string, id: string): Promise<ReadingDocument> {
  const file = documentPath(dir, id);
  try {
    return parseDocument(await readFile(file, "utf8"), file);
  } catch (error) {
    if (isEnoent(error)) throw new Error(`document not found: ${file}`);
    throw error;
  }
}

interface DocumentListing {
  id: string;
  title: string;
  sourcePath?: string;
  sourceUrl?: string;
  sourceName?: string;
  headingCount?: number;
  kind?: "web" | "markdown";
  importedAt: string;
  pageCount: number;
  chapters?: ReturnType<typeof chapterContext>[];
}

export async function listDocuments(
  dir: string, includeChapters = false,
): Promise<DocumentListing[]> {
  const folder = path.join(dir, DOCUMENTS_DIR);
  let names: string[];
  try {
    names = await readdir(folder);
  } catch (error) {
    if (isEnoent(error)) return [];
    throw error;
  }
  const listed = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(folder, name);
    const document = parseDocument(await readFile(file, "utf8"), file);
    listed.push({
      id: document.id,
      title: document.title,
      ...(document.kind === "web"
        ? { kind: "web" as const, sourceUrl: document.sourceUrl }
        : document.kind === "markdown"
          ? { kind: "markdown" as const, sourceName: document.sourceName, headingCount: document.headings.length }
          : { sourcePath: document.sourcePath, ...(document.sourceUrl ? { sourceUrl: document.sourceUrl } : {}) }),
      importedAt: document.importedAt,
      pageCount: document.pages.length,
      ...(includeChapters && document.kind === "web" ? { chapters: document.pages.map(chapterContext) } : {}),
    });
  }
  return listed;
}

function documentId(bytes: Uint8Array): string {
  return `doc-${createHash("sha256").update(bytes).digest("hex").slice(0, 12)}`;
}

function hasPdfHeader(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d;
}

function sanitizePdfFilename(filename: string): string {
  const base = path.posix.basename(filename.replace(/\\/g, "/"));
  const cleaned = base.replace(/[\\/\x00-\x1f\x7f]/g, "").trim();
  const withoutExt = cleaned.replace(/\.pdf$/i, "");
  const rawStem = withoutExt.replace(/^[.\s]+/, "").trim();
  const stem = truncateUtf8(rawStem, MAX_PDF_STEM_BYTES).trim() || "document";
  return `${stem}.pdf`;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let out = "";
  let used = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, "utf8");
    if (used + size > maxBytes) break;
    out += ch;
    used += size;
  }
  return out;
}

function titleFromPath(sourcePath: string): string {
  const base = path.basename(sourcePath);
  return base.toLowerCase().endsWith(".pdf") ? base.slice(0, -4) : base;
}

async function readPdfBytes(sourcePath: string): Promise<Uint8Array> {
  try {
    return new Uint8Array(await readFile(sourcePath));
  } catch (error) {
    if (isEnoent(error)) throw new Error(`PDF not found: ${sourcePath}`);
    throw error;
  }
}

function standardFontDataUrl(): string {
  const pkg = require.resolve("pdfjs-dist/package.json");
  const fontsDir = path.join(path.dirname(pkg), "standard_fonts") + path.sep;
  return pathToFileURL(fontsDir).href;
}

async function loadGetDocument(): Promise<(src: PdfSource) => Promise<unknown>> {
  const mod: unknown = await import(PDFJS_ENTRY);
  if (!isRecord(mod) || typeof mod.getDocument !== "function") {
    throw new Error("pdfjs-dist did not export getDocument");
  }
  const getDocument = mod.getDocument as (src: PdfSource) => unknown;
  return async (src) => {
    const task = getDocument(src);
    if (!isRecord(task) || !isPromise(task.promise)) {
      throw new Error("pdfjs getDocument returned an unexpected task");
    }
    return task.promise;
  };
}

async function openPdf(bytes: Uint8Array): Promise<PdfDocument> {
  const getDocument = await loadGetDocument();
  const loaded: unknown = await getDocument({
    data: bytes,
    // pdfjs 4.10 ignores this flag. Node already forces the fake worker.
    disableWorker: true,
    isEvalSupported: false,
    standardFontDataUrl: standardFontDataUrl(),
  });
  if (!isPdfDocument(loaded)) throw new Error("pdfjs returned an unexpected document");
  return loaded;
}

async function readPages(pdf: PdfDocument): Promise<ReadingPage[]> {
  const pages: ReadingPage[] = [];
  for (let page = 1; page <= pdf.numPages; page += 1) {
    const view: unknown = await pdf.getPage(page);
    if (!isRecord(view) || typeof view.getTextContent !== "function") {
      throw new Error(`pdfjs returned an unexpected page ${String(page)}`);
    }
    const content: unknown = await view.getTextContent();
    if (!isRecord(content) || !Array.isArray(content.items)) {
      throw new Error(`pdfjs page ${String(page)} has no text items`);
    }
    pages.push({ page, text: textFromItems(content.items) });
  }
  return pages;
}

function textFromItems(items: readonly unknown[]): string {
  let text = "";
  for (const item of items) {
    if (!isRecord(item) || typeof item.str !== "string") continue;
    text += item.str;
    if (item.hasEOL === true) text += "\n";
  }
  return text.trim();
}

async function closePdf(pdf: PdfDocument): Promise<void> {
  try {
    await pdf.destroy();
  } catch {
    // Teardown must not replace an import result the caller can already use.
  }
}

async function writeDocument(dir: string, document: ReadingDocument): Promise<void> {
  const file = documentPath(dir, document.id);
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(document, null, 2)}\n`, "utf8");
    await rename(tmp, file);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

function parseDocument(raw: string, file: string): ReadingDocument {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`invalid document JSON at ${file}: ${message}`);
  }
  if (!isReadingDocument(value)) throw new Error(`invalid document JSON at ${file}`);
  return value;
}

function isReadingDocument(value: unknown): value is ReadingDocument {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.title !== "string" ||
      typeof value.importedAt !== "string" || !Array.isArray(value.pages) || !value.pages.every(isReadingPage)) return false;
  if (value.kind === "markdown") {
    return typeof value.sourceName === "string" && typeof value.markdown === "string" &&
      value.pages.length > 0 && Array.isArray(value.headings) && value.headings.every((heading: unknown) =>
        isRecord(heading) && typeof heading.level === "number" && typeof heading.text === "string" && typeof heading.id === "string"
      );
  }
  if (value.kind !== "web") {
    return (value.kind === undefined || value.kind === "pdf") &&
      typeof value.sourcePath === "string" &&
      (value.sourceUrl === undefined || typeof value.sourceUrl === "string") &&
      (value.summary === undefined || typeof value.summary === "string");
  }
  return typeof value.sourceUrl === "string" && value.pages.length > 0 && value.pages.every((page: unknown) =>
    isRecord(page) && typeof page.title === "string" && typeof page.url === "string" &&
    Number.isInteger(page.order) && Array.isArray(page.path) && page.path.every((part) => typeof part === "string") &&
    Array.isArray(page.blocks) && page.blocks.every((block: unknown) => isRecord(block) &&
      ["heading", "paragraph", "code", "list-item", "quote", "table"].includes(String(block.kind)) && typeof block.text === "string")
  );
}

function isReadingPage(value: unknown): value is ReadingPage {
  if (!isRecord(value)) return false;
  return typeof value.page === "number" && Number.isInteger(value.page) && value.page >= 1 && typeof value.text === "string";
}

function isPdfDocument(value: unknown): value is PdfDocument {
  if (!isRecord(value)) return false;
  return typeof value.numPages === "number" && typeof value.getPage === "function" && typeof value.destroy === "function";
}

function isPromise(value: unknown): value is Promise<unknown> {
  return isRecord(value) && typeof value.then === "function";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isErrorCode(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}

function isEnoent(error: unknown): boolean {
  return isErrorCode(error, "ENOENT");
}

function isEexist(error: unknown): boolean {
  return isErrorCode(error, "EEXIST");
}
