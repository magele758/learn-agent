import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, open, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { IncomingMessage } from "node:http";
import { listAnnotations } from "./annotations.ts";
import { documentPath, importPdf, listDocuments, loadDocument } from "./import-pdf.ts";
import { renderMarkdownHtml } from "./markdown-api.ts";
import type { MarkdownReadingDocument } from "./types.ts";

const MAX_UPLOAD_BYTES = 32 * 1024 * 1024;
const MAX_MARKDOWN_BYTES = 8 * 1024 * 1024;
const MARKDOWN_EXT = /\.(?:md|markdown)$/i;
const MARKDOWN_TYPES = new Set(["text/markdown", "text/x-markdown", "text/plain"]);

export class LibraryError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function libraryDocuments(dir: string) {
  const [documents, annotations] = await Promise.all([listDocuments(dir), listAnnotations(dir)]);
  const counts = new Map<string, number>();
  for (const annotation of annotations) {
    counts.set(annotation.documentId, (counts.get(annotation.documentId) ?? 0) + 1);
  }
  return documents.map(({ id, title, pageCount, importedAt, kind, sourceUrl, sourceName, headingCount }) => ({
    ...(kind === "web"
      ? { kind, sourceUrl }
      : kind === "markdown"
        ? { kind, sourceName, headingCount }
        : sourceUrl
          ? { sourceUrl }
          : {}),
    id, title, pageCount, importedAt, annotationCount: counts.get(id) ?? 0,
  })).sort((a, b) => b.importedAt.localeCompare(a.importedAt) || a.id.localeCompare(b.id));
}

async function writePdf(req: IncomingMessage, file: string): Promise<void> {
  const handle = await open(file, "wx+", 0o600);
  try {
    let received = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      received += chunk.length;
      if (received > MAX_UPLOAD_BYTES) throw new LibraryError(413, "单个 PDF 最大为 32 MiB。");
      await handle.writeFile(chunk);
    }
    const header = Buffer.alloc(5);
    await handle.read(header, 0, header.length, 0);
    if (header.toString("ascii") !== "%PDF-") throw new LibraryError(400, "文件缺少有效的 PDF 文件头。");
  } finally {
    await handle.close();
  }
}

export async function uploadPdf(dir: string, name: string, req: IncomingMessage) {
  if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/pdf") {
    throw new LibraryError(415, "请选择 PDF 文件。");
  }
  if (Number(req.headers["content-length"]) > MAX_UPLOAD_BYTES) {
    throw new LibraryError(413, "单个 PDF 最大为 32 MiB。");
  }
  if (!name.toLowerCase().endsWith(".pdf") || !name.slice(0, -4).trim() ||
      /[\\/\x00-\x1f\x7f]/u.test(name) || Buffer.byteLength(name) > 255) {
    throw new LibraryError(400, "请选择具有有效文件名的 PDF。");
  }
  const uploads = path.join(dir, "data", "reading", "uploads");
  await mkdir(uploads, { recursive: true });
  const folder = await mkdtemp(path.join(uploads, "pdf-"));
  const source = path.join(folder, name);
  const staging = path.join(folder, ".import");
  let published = false;
  try {
    await writePdf(req, source);
    const imported = await importPdf(staging, source).catch(() => {
      throw new LibraryError(400, "无法读取这个 PDF，请检查文件是否损坏或有打开密码。");
    });
    const destination = documentPath(dir, imported.id);
    await mkdir(path.dirname(destination), { recursive: true });
    try {
      // Publish a fully parsed record exactly once, even across server processes.
      await link(documentPath(staging, imported.id), destination);
      published = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const document = published ? imported : await loadDocument(dir, imported.id);
    const annotations = await listAnnotations(dir, document.id);
    return {
      alreadyImported: !published,
      document: {
        id: document.id, title: document.title, importedAt: document.importedAt,
        pageCount: document.pages.length, annotationCount: annotations.length,
      },
    };
  } finally {
    // Published metadata references this PDF. Duplicates and failures own no source.
    await rm(published ? staging : folder, { recursive: true, force: true });
  }
}

async function readMarkdownBuffer(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let received = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    received += buffer.length;
    if (received > MAX_MARKDOWN_BYTES) throw new LibraryError(413, "单个 Markdown 文件最大为 8 MiB。");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

export async function uploadMarkdown(dir: string, name: string, req: IncomingMessage) {
  const contentType = req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!MARKDOWN_TYPES.has(contentType)) {
    throw new LibraryError(415, "请选择 Markdown 文件。");
  }
  if (Number(req.headers["content-length"]) > MAX_MARKDOWN_BYTES) {
    throw new LibraryError(413, "单个 Markdown 文件最大为 8 MiB。");
  }
  const stem = name.replace(MARKDOWN_EXT, "").trim();
  if (!MARKDOWN_EXT.test(name) || !stem || /[\\/\x00-\x1f\x7f]/u.test(name) || Buffer.byteLength(name) > 255) {
    throw new LibraryError(400, "请选择具有有效文件名的 Markdown 文件。");
  }
  const buffer = await readMarkdownBuffer(req);
  const raw = buffer.toString("utf8").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (!raw.trim() || raw.includes("\0")) {
    throw new LibraryError(400, "Markdown 文件内容为空或格式无效。");
  }
  const initial = renderMarkdownHtml(raw, { idPrefix: "md-h-" });
  const firstH1 = initial.headings.find((heading) => heading.level === 1)?.text;
  const title = (initial.frontmatter.title || firstH1 || stem).trim() || stem;
  const rendered = renderMarkdownHtml(raw, { idPrefix: "md-h-", skipFirstTitle: title });
  const text = (title + (rendered.plainText ? "\n\n" + rendered.plainText : "")).trim();
  const id = "md-" + createHash("sha256").update(buffer).digest("hex").slice(0, 20);
  const record: MarkdownReadingDocument = {
    kind: "markdown",
    id,
    title,
    sourceName: name,
    markdown: raw,
    headings: rendered.headings,
    importedAt: new Date().toISOString(),
    pages: [{ page: 1, text }],
  };
  const destination = documentPath(dir, id);
  await mkdir(path.dirname(destination), { recursive: true });
  const tmp = destination + "." + randomUUID() + ".tmp";
  let published = false;
  try {
    await writeFile(tmp, JSON.stringify(record) + "\n", { flag: "wx", mode: 0o600 });
    try {
      await link(tmp, destination);
      published = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  } finally {
    await unlink(tmp).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
  }
  const document = published ? record : ((await loadDocument(dir, id)) as MarkdownReadingDocument);
  const annotations = await listAnnotations(dir, document.id);
  return {
    alreadyImported: !published,
    document: {
      kind: "markdown" as const,
      sourceName: document.sourceName,
      headingCount: document.headings.length,
      id: document.id,
      title: document.title,
      importedAt: document.importedAt,
      pageCount: document.pages.length,
      annotationCount: annotations.length,
    },
  };
}

export async function uploadLibraryFile(dir: string, name: string, req: IncomingMessage) {
  if (MARKDOWN_EXT.test(name)) {
    return uploadMarkdown(dir, name, req);
  }
  return uploadPdf(dir, name, req);
}
