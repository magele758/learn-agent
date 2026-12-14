import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { promisify } from "node:util";
import ipaddr from "ipaddr.js";
import { importPdfBuffer, listDocuments } from "./import-pdf.ts";
import {
  TopicError,
  attachDocumentToLearningTopic,
  createLearningTopic,
  listLearningTopics,
  updateLearningTopic,
  type LearningTopic,
} from "./learning-topics.ts";
import { WebImportError, webUrl } from "./web-fetch.ts";
import { importWebsite, previewWebsite } from "./web-import.ts";

export type BatchItemKind = "arxiv-pdf" | "arxiv-html" | "remote-pdf" | "web-page";

export interface ParsedBatchEntry {
  raw: string;
  kind: BatchItemKind;
  url: string;
  arxivId?: string;
  canonicalKey: string;
}

export interface BatchPreviewItem {
  id: string;
  raw: string;
  kind: BatchItemKind;
  url: string;
  arxivId?: string;
  pdfUrl?: string;
  htmlUrl?: string;
  absUrl?: string;
  title: string;
  authors?: string[];
  published?: string;
  summary?: string;
  alreadyImported?: boolean;
  existingDocumentId?: string;
  warning?: string;
}

export interface BatchPreviewResult {
  items: BatchPreviewItem[];
  invalid: Array<{ raw: string; reason: string }>;
  maxItems: number;
}

export interface BatchImportRequestItem {
  url: string;
  kind: BatchItemKind;
  arxivId?: string;
  title?: string;
  summary?: string;
  sourceUrl?: string;
}

export interface BatchImportResultItem {
  url: string;
  kind: BatchItemKind;
  arxivId?: string;
  ok: boolean;
  alreadyImported?: boolean;
  document?: {
    id: string;
    title: string;
    kind?: "web" | "markdown" | "pdf";
    sourceUrl?: string;
    pageCount: number;
  };
  error?: string;
}

export interface BatchImportResult {
  results: BatchImportResultItem[];
  importedDocumentIds: string[];
  succeededCount: number;
  failedCount: number;
  topic?: LearningTopic | null;
}

export interface ArxivMetadata {
  arxivId: string;
  title: string;
  authors: string[];
  published: string;
  summary: string;
  pdfUrl: string;
  absUrl: string;
  htmlUrl: string;
}

export interface BatchImportDeps {
  fetchArxivMetadata?: (ids: readonly string[]) => Promise<Map<string, ArxivMetadata>>;
  fetchPdfBytes?: (url: string) => Promise<{ url: string; bytes: Uint8Array; filename?: string }>;
  previewWeb?: (url: string) => Promise<{ title: string; url: string; chapters: Array<{ title: string; url: string }> }>;
  importWeb?: (
    dir: string,
    url: string,
    selectedUrls: string[],
  ) => Promise<{
    document: { id: string; title: string; kind: "web"; sourceUrl: string; pages: unknown[] };
    alreadyImported: boolean;
    failures: Array<{ title: string; url: string; reason: string }>;
  }>;
}

export class BatchImportError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "BatchImportError";
    this.status = status;
  }
}

export const MAX_BATCH_ITEMS = 20;

const run = promisify(execFile);
const MAX_PDF_BYTES = 32 * 1024 * 1024;
const MAX_ATOM_BYTES = 2 * 1024 * 1024;
const MAX_CONCURRENCY = 3;
const MAX_REDIRECT_HOPS = 5;
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
const ALLOWED_PDF_MIMES = new Set([
  "",
  "application/pdf",
  "application/x-pdf",
  "application/octet-stream",
  "binary/octet-stream",
]);
const VALID_KINDS = new Set<BatchItemKind>(["arxiv-pdf", "arxiv-html", "remote-pdf", "web-page"]);

const LEGACY_ARXIV_ARCHIVES = new Set([
  "acc-phys",
  "adap-org",
  "alg-geom",
  "ao-sci",
  "astro-ph",
  "atom-ph",
  "bayes-an",
  "chao-dyn",
  "chem-ph",
  "cmp-lg",
  "comp-gas",
  "cond-mat",
  "cs",
  "dg-ga",
  "funct-an",
  "gr-qc",
  "hep-ex",
  "hep-lat",
  "hep-ph",
  "hep-th",
  "math",
  "math-ph",
  "mtrl-th",
  "nlin",
  "nucl-ex",
  "nucl-th",
  "patt-sol",
  "physics",
  "plasm-ph",
  "q-alg",
  "q-bio",
  "q-fin",
  "quant-ph",
  "solv-int",
  "stat",
  "supr-con",
]);

const LIST_PREFIX_RE = /^(?:\d+[.)]\s+|\d+、\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|[•·▪▸►]\s*|\(\d+\)\s*|\[\d+\]\s+)/;
const MARKDOWN_LINK_RE = /\[([^\]]*)\]\(([^)\s]+(?:\([^)\s]*\)[^)\s]*)*)\)/g;
const PURE_SEPARATOR_RE = /^[,，;；、。!！?？\-–—•·|]+$/;

interface RawToken {
  raw: string;
  candidate: string;
  label?: string;
}

interface InternalParsedEntry extends ParsedBatchEntry {
  label?: string;
}

function arxivPdfUrl(id: string): string {
  return `https://arxiv.org/pdf/${id}.pdf`;
}

function arxivAbsUrl(id: string): string {
  return `https://arxiv.org/abs/${id}`;
}

function arxivHtmlUrl(id: string): string {
  return `https://arxiv.org/html/${id}`;
}

function stripArxivVersion(id: string): string {
  return id.replace(/v\d+$/i, "");
}

function arxivBaseKey(id: string): string {
  return stripArxivVersion(id).toLowerCase();
}

function normalizeArxivId(input: string): string | undefined {
  const trimmed = input.trim().replace(/^arxiv:\s*/i, "");
  const modern = trimmed.match(/^(\d{4}\.\d{4,5})(v\d+)?$/i);
  if (modern) {
    return modern[1] + (modern[2] ? modern[2].toLowerCase() : "");
  }
  const legacy = trimmed.match(/^([a-z]+(?:-[a-z]+)?)(?:\.([a-z]{2}))?\/(\d{7})(v\d+)?$/i);
  if (legacy) {
    const archive = legacy[1].toLowerCase();
    if (!LEGACY_ARXIV_ARCHIVES.has(archive)) return undefined;
    const subject = legacy[2] ? `.${legacy[2]}` : "";
    const version = legacy[4] ? legacy[4].toLowerCase() : "";
    return `${archive}${subject}/${legacy[3]}${version}`;
  }
  return undefined;
}

function extractArxivFromUrl(url: URL): { arxivId: string; kind: "arxiv-pdf" | "arxiv-html" } | undefined {
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "arxiv.org" || host === "www.arxiv.org" || host === "export.arxiv.org") {
    const absMatch = url.pathname.match(/^\/abs\/(.+?)\/?$/);
    if (absMatch) {
      const arxivId = normalizeArxivId(absMatch[1]);
      if (arxivId) return { arxivId, kind: "arxiv-pdf" };
    }
    const pdfMatch = url.pathname.match(/^\/pdf\/(.+?)(?:\.pdf)?\/?$/i);
    if (pdfMatch) {
      const arxivId = normalizeArxivId(pdfMatch[1]);
      if (arxivId) return { arxivId, kind: "arxiv-pdf" };
    }
    const htmlMatch = url.pathname.match(/^\/html\/(.+?)(?:\/index\.html)?\/?$/i);
    if (htmlMatch) {
      const arxivId = normalizeArxivId(htmlMatch[1]);
      if (arxivId) return { arxivId, kind: "arxiv-html" };
    }
    return undefined;
  }
  if (host === "ar5iv.labs.arxiv.org" || host === "ar5iv.org") {
    const htmlMatch = url.pathname.match(/^\/html\/(.+?)(?:\/index\.html)?\/?$/i);
    if (htmlMatch) {
      const arxivId = normalizeArxivId(htmlMatch[1]);
      if (arxivId) return { arxivId, kind: "arxiv-html" };
    }
    const absMatch = url.pathname.match(/^\/abs\/(.+?)\/?$/i);
    if (absMatch) {
      const arxivId = normalizeArxivId(absMatch[1]);
      if (arxivId) return { arxivId, kind: "arxiv-pdf" };
    }
  }
  return undefined;
}

function extractArxivIdFromUrlString(rawUrl: string): string | undefined {
  const parsed = URL.parse(rawUrl);
  if (!parsed) return undefined;
  return extractArxivFromUrl(parsed)?.arxivId;
}

function canonicalUrl(raw: string): string {
  const parsed = URL.parse(raw);
  if (!parsed) return raw.trim();
  const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
  return `${parsed.protocol}//${parsed.hostname.toLowerCase()}${pathname}${parsed.search}`;
}

function stripListPrefixes(text: string): string {
  let current = text.trim();
  while (LIST_PREFIX_RE.test(current)) {
    current = current.replace(LIST_PREFIX_RE, "").trim();
  }
  return current;
}

function cleanPlainToken(rawToken: string): string {
  let token = rawToken.trim();
  let changed = true;
  while (changed && token.length > 0) {
    changed = false;
    const pairs: ReadonlyArray<[string, string]> = [
      ["<", ">"],
      ['"', '"'],
      ["'", "'"],
      ["`", "`"],
      ["“", "”"],
      ["‘", "’"],
      ["（", "）"],
      ["【", "】"],
      ["(", ")"],
      ["[", "]"],
    ];
    for (const [open, close] of pairs) {
      if (token.startsWith(open) && token.endsWith(close) && token.length > open.length + close.length) {
        token = token.slice(open.length, token.length - close.length).trim();
        changed = true;
      }
    }
    const strippedEnd = token.replace(/[,，;；。!！?？:：]+$/, "");
    if (strippedEnd !== token) {
      token = strippedEnd;
      changed = true;
    }
    if (token.endsWith(".") && !token.endsWith("..")) {
      token = token.slice(0, -1);
      changed = true;
    }
    if (token.endsWith(")") && !token.includes("(")) {
      token = token.slice(0, -1);
      changed = true;
    }
    if (token.startsWith("(") && !token.includes(")")) {
      token = token.slice(1);
      changed = true;
    }
  }
  return token.trim();
}

function tokenizePlainChunk(chunk: string, out: RawToken[]): void {
  const normalized = chunk.replace(/\barxiv:\s+/gi, "arXiv:");
  const segments = normalized.split(/[,，;；、]+/);
  for (const rawSegment of segments) {
    const segment = stripListPrefixes(rawSegment);
    if (!segment) continue;
    for (const piece of segment.split(/\s+/)) {
      const cleaned = cleanPlainToken(piece);
      if (!cleaned || PURE_SEPARATOR_RE.test(cleaned)) continue;
      out.push({ raw: cleaned, candidate: cleaned });
    }
  }
}

function extractRawTokens(rawText: string): RawToken[] {
  const tokens: RawToken[] = [];
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = stripListPrefixes(rawLine);
    if (!line) continue;
    let lastIndex = 0;
    MARKDOWN_LINK_RE.lastIndex = 0;
    for (const match of line.matchAll(MARKDOWN_LINK_RE)) {
      const matchIndex = match.index ?? 0;
      if (matchIndex > lastIndex) {
        tokenizePlainChunk(line.slice(lastIndex, matchIndex), tokens);
      }
      const label = match[1]?.trim() || undefined;
      const target = cleanPlainToken(match[2] ?? "");
      if (target) {
        tokens.push({ raw: match[0], candidate: target, label });
      }
      lastIndex = matchIndex + match[0].length;
    }
    if (lastIndex < line.length) {
      tokenizePlainChunk(line.slice(lastIndex), tokens);
    }
  }
  return tokens;
}

function parseBatchInputInternal(rawText: string): {
  entries: InternalParsedEntry[];
  invalid: Array<{ raw: string; reason: string }>;
} {
  if (typeof rawText !== "string" || !rawText.trim()) {
    return { entries: [], invalid: [] };
  }
  const tokens = extractRawTokens(rawText);
  const entries: InternalParsedEntry[] = [];
  const invalid: Array<{ raw: string; reason: string }> = [];
  const seen = new Set<string>();

  for (const token of tokens) {
    let parsedEntry: InternalParsedEntry | undefined;
    const bareArxivId = normalizeArxivId(token.candidate);
    if (bareArxivId) {
      parsedEntry = {
        raw: token.raw,
        kind: "arxiv-pdf",
        url: arxivPdfUrl(bareArxivId),
        arxivId: bareArxivId,
        canonicalKey: `arxiv:${arxivBaseKey(bareArxivId)}`,
        ...(token.label ? { label: token.label } : {}),
      };
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(token.candidate)) {
      let validated: URL;
      try {
        validated = webUrl(token.candidate);
      } catch (error) {
        const reason =
          error instanceof WebImportError
            ? error.message
            : "请输入有效的公开网页或 PDF 地址。";
        invalid.push({ raw: token.raw, reason });
        continue;
      }
      const arxivMatch = extractArxivFromUrl(validated);
      if (arxivMatch) {
        parsedEntry = {
          raw: token.raw,
          kind: arxivMatch.kind,
          url: arxivMatch.kind === "arxiv-html" ? arxivHtmlUrl(arxivMatch.arxivId) : arxivPdfUrl(arxivMatch.arxivId),
          arxivId: arxivMatch.arxivId,
          canonicalKey: `arxiv:${arxivBaseKey(arxivMatch.arxivId)}`,
          ...(token.label ? { label: token.label } : {}),
        };
      } else {
        const isPdf = validated.pathname.toLowerCase().endsWith(".pdf");
        parsedEntry = {
          raw: token.raw,
          kind: isPdf ? "remote-pdf" : "web-page",
          url: validated.href,
          canonicalKey: canonicalUrl(validated.href),
          ...(token.label ? { label: token.label } : {}),
        };
      }
    } else {
      const lower = token.candidate.toLowerCase();
      const reason =
        lower.startsWith("localhost") ||
        lower.startsWith("127.") ||
        lower.startsWith("10.") ||
        lower.startsWith("192.168.") ||
        lower.startsWith("[::1]")
          ? "仅支持公开网站地址。"
          : "无法识别为 arXiv 编号、PDF 链接或公开网址。";
      invalid.push({ raw: token.raw, reason });
      continue;
    }

    if (seen.has(parsedEntry.canonicalKey)) continue;
    seen.add(parsedEntry.canonicalKey);

    if (entries.length >= MAX_BATCH_ITEMS) {
      invalid.push({
        raw: parsedEntry.raw,
        reason: `单次最多导入 ${MAX_BATCH_ITEMS} 条资料，已跳过超出上限的条目。`,
      });
      continue;
    }
    entries.push(parsedEntry);
  }

  return { entries, invalid };
}

export function parseBatchInput(
  rawText: string,
): { entries: ParsedBatchEntry[]; invalid: Array<{ raw: string; reason: string }> } {
  const { entries, invalid } = parseBatchInputInternal(rawText);
  return {
    entries: entries.map(({ label: _label, ...entry }) => entry),
    invalid,
  };
}

function publicAddress(address: string): boolean {
  if (!ipaddr.isValid(address)) return false;
  const ip = ipaddr.process(address);
  return ip.range() === "unicast" && (ip.kind() === "ipv4" || (ip.toByteArray()[0] & 0xe0) === 0x20);
}

async function resolvePublicAddress(url: URL): Promise<string> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) {
    if (!publicAddress(host)) throw new BatchImportError(400, "仅支持公开网站地址。");
    return host;
  }
  let timeout: NodeJS.Timeout | undefined;
  const records = await Promise.race([
    lookup(host, { all: true }),
    new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error("DNS timeout")), 4500);
      timeout.unref();
    }),
  ])
    .catch(() => {
      throw new BatchImportError(502, "无法解析网站地址，请检查链接。");
    })
    .finally(() => clearTimeout(timeout));
  if (!records.length || records.some((item) => !publicAddress(item.address))) {
    throw new BatchImportError(400, "仅支持公开网站地址。");
  }
  return (records.find((item) => item.family === 4) ?? records[0]).address;
}

interface PublicHopOptions {
  accept: string;
  maxBytes: number;
  maxTimeSec: number;
  compressed?: boolean;
  sizeErrorMessage: string;
}

async function fetchPublicHop(url: URL, options: PublicHopOptions) {
  const address = await resolvePublicAddress(url);
  const port = url.protocol === "https:" ? 443 : 80;
  const target = isIP(address) === 6 ? `[${address}]` : address;
  // Pin the resolved public IP for both direct and proxy connections. TLS and Host still use url.hostname.
  const args = [
    "--disable",
    "--silent",
    "--show-error",
    "--globoff",
    "--proto",
    "=http,https",
    "--proxytunnel",
    "--suppress-connect-headers",
    "--connect-to",
    `${url.hostname}:${port}:${target}:${port}`,
    "--connect-timeout",
    "6",
    "--max-time",
    String(options.maxTimeSec),
    "--max-filesize",
    String(options.maxBytes),
    ...(options.compressed ? ["--compressed"] : []),
    "--dump-header",
    "-",
    "--user-agent",
    "LearnAgent-BatchImporter/1.0",
    "--header",
    `Accept: ${options.accept}`,
    "--",
    url.href,
  ];
  try {
    const { stdout } = await run("curl", args, {
      encoding: "buffer",
      maxBuffer: options.maxBytes + 65536,
      timeout: (options.maxTimeSec + 3) * 1000,
    });
    let raw = stdout;
    for (let i = 0; i < 5; i++) {
      const split = raw.indexOf("\r\n\r\n");
      if (split < 0 || split > 65536) break;
      const lines = raw.subarray(0, split).toString("latin1").split("\r\n");
      const status = Number(lines.shift()?.match(/^HTTP\/[\d.]+\s+(\d{3})/)?.[1]);
      raw = raw.subarray(split + 4);
      if (status >= 100 && status < 200 && status !== 101) continue;
      const headers = new Map<string, string>();
      for (const line of lines) {
        const colon = line.indexOf(":");
        if (colon > 0) headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
      }
      if (raw.length > options.maxBytes) throw new BatchImportError(413, options.sizeErrorMessage);
      return { status, headers, body: raw };
    }
    throw new BatchImportError(502, "目标网站返回了无法识别的响应。");
  } catch (error) {
    if (error instanceof BatchImportError) throw error;
    const err = error as NodeJS.ErrnoException & { killed?: boolean };
    const code = String(err.code ?? "");
    if (code === "63" || code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      throw new BatchImportError(413, options.sizeErrorMessage);
    }
    if (code === "28" || code === "ETIMEDOUT" || err.killed) {
      throw new BatchImportError(504, "连接目标网站超时，请稍后重试。");
    }
    throw new BatchImportError(502, "无法连接目标网站或读取失败，请稍后重试。");
  }
}

async function fetchPublicResource(input: string, options: PublicHopOptions) {
  let url: URL;
  try {
    url = webUrl(input);
  } catch (error) {
    if (error instanceof WebImportError) throw new BatchImportError(error.status, error.message);
    throw new BatchImportError(400, "请输入有效的公开网址。");
  }
  for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop++) {
    const { status, headers, body } = await fetchPublicHop(url, options);
    if (REDIRECT_CODES.has(status)) {
      const location = headers.get("location");
      if (!location) break;
      try {
        url = webUrl(new URL(location, url).href);
      } catch (error) {
        if (error instanceof WebImportError) throw new BatchImportError(error.status, error.message);
        throw new BatchImportError(422, "目标网站提供了无效的跳转地址。");
      }
      continue;
    }
    if (status < 200 || status >= 300) {
      throw new BatchImportError(502, `目标网站返回 HTTP ${status || "错误"}。`);
    }
    return { url: url.href, headers, body };
  }
  throw new BatchImportError(422, "目标网站跳转次数过多或缺少跳转地址。");
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|quot|apos|amp);/gi, (match, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower === "lt") return "<";
    if (lower === "gt") return ">";
    if (lower === "quot") return '"';
    if (lower === "apos") return "'";
    if (lower === "amp") return "&";
    if (lower.startsWith("#x")) {
      const codePoint = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : match;
    }
    if (lower.startsWith("#")) {
      const codePoint = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : match;
    }
    return match;
  });
}

function collapseWhitespace(text: string): string {
  return decodeXmlEntities(text).replace(/\s+/g, " ").trim();
}

function extractXmlTag(block: string, tag: string): string {
  const match = block.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
  return match ? match[1] : "";
}

export function parseArxivAtomXml(xml: string): ArxivMetadata[] {
  const results: ArxivMetadata[] = [];
  const entryRe = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
  for (const match of xml.matchAll(entryRe)) {
    const entryXml = match[1] ?? "";
    const rawId = collapseWhitespace(extractXmlTag(entryXml, "id"));
    if (!rawId) continue;
    const arxivId = extractArxivIdFromUrlString(rawId) ?? normalizeArxivId(rawId);
    if (!arxivId) continue;

    const title = collapseWhitespace(extractXmlTag(entryXml, "title"));
    const summary = collapseWhitespace(extractXmlTag(entryXml, "summary"));
    const published = collapseWhitespace(extractXmlTag(entryXml, "published"));
    const authors: string[] = [];
    const authorRe = /<author\b[^>]*>([\s\S]*?)<\/author>/gi;
    for (const authorMatch of entryXml.matchAll(authorRe)) {
      const name = collapseWhitespace(extractXmlTag(authorMatch[1] ?? "", "name"));
      if (name) authors.push(name);
    }

    results.push({
      arxivId,
      title: title || `arXiv:${arxivId}`,
      authors,
      published,
      summary,
      pdfUrl: arxivPdfUrl(arxivId),
      absUrl: arxivAbsUrl(arxivId),
      htmlUrl: arxivHtmlUrl(arxivId),
    });
  }
  return results;
}

async function defaultFetchArxivMetadata(ids: readonly string[]): Promise<Map<string, ArxivMetadata>> {
  const uniqueIds = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
  if (!uniqueIds.length) return new Map();
  try {
    const queryUrl = `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(uniqueIds.join(","))}&max_results=${uniqueIds.length}`;
    const { body } = await fetchPublicResource(queryUrl, {
      accept: "application/atom+xml,application/xml,text/xml;q=0.9",
      maxBytes: MAX_ATOM_BYTES,
      maxTimeSec: 12,
      compressed: true,
      sizeErrorMessage: "arXiv 元数据响应过大。",
    });
    const parsed = parseArxivAtomXml(body.toString("utf8"));
    const byBase = new Map<string, ArxivMetadata>();
    for (const item of parsed) {
      byBase.set(arxivBaseKey(item.arxivId), item);
    }
    const result = new Map<string, ArxivMetadata>();
    for (const id of uniqueIds) {
      const matched = byBase.get(arxivBaseKey(id));
      if (matched) result.set(id, matched);
    }
    for (const item of parsed) {
      if (!result.has(item.arxivId)) {
        result.set(item.arxivId, item);
      }
    }
    return result;
  } catch {
    return new Map();
  }
}

function filenameFromContentDisposition(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const starMatch = header.match(/filename\*\s*=\s*(?:utf-8''|UTF-8'')([^;\r\n]+)/i);
  if (starMatch?.[1]) {
    const raw = starMatch[1].trim().replace(/^["']|["']$/g, "");
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  const plainMatch = header.match(/filename\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\r\n]+))/i);
  const name = (plainMatch?.[1] ?? plainMatch?.[2] ?? plainMatch?.[3])?.trim();
  return name || undefined;
}

function filenameFromUrl(rawUrl: string): string | undefined {
  const parsed = URL.parse(rawUrl);
  if (!parsed) return undefined;
  const base = parsed.pathname.split("/").filter(Boolean).pop();
  if (!base) return undefined;
  try {
    return decodeURIComponent(base);
  } catch {
    return base;
  }
}

async function defaultFetchPdfBytes(
  url: string,
): Promise<{ url: string; bytes: Uint8Array; filename?: string }> {
  const { url: finalUrl, headers, body } = await fetchPublicResource(url, {
    accept: "application/pdf,application/octet-stream;q=0.9,*/*;q=0.1",
    maxBytes: MAX_PDF_BYTES,
    maxTimeSec: 45,
    compressed: false,
    sizeErrorMessage: "单个 PDF 最大为 32 MiB。",
  });
  const mime = (headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (
    !ALLOWED_PDF_MIMES.has(mime) ||
    body.length < 5 ||
    body.subarray(0, 5).toString("ascii") !== "%PDF-"
  ) {
    throw new BatchImportError(415, "该地址没有返回有效的 PDF 文件。");
  }
  const filename = filenameFromContentDisposition(headers.get("content-disposition")) ?? filenameFromUrl(finalUrl);
  return {
    url: finalUrl,
    bytes: new Uint8Array(body),
    ...(filename ? { filename } : {}),
  };
}

function lookupArxivMetadata(
  map: Map<string, ArxivMetadata>,
  arxivId: string,
): ArxivMetadata | undefined {
  const direct = map.get(arxivId) ?? map.get(arxivId.toLowerCase());
  if (direct) return direct;
  const base = stripArxivVersion(arxivId);
  const byBase = map.get(base) ?? map.get(base.toLowerCase());
  if (byBase) return byBase;
  const targetBase = arxivBaseKey(arxivId);
  for (const [key, value] of map.entries()) {
    if (arxivBaseKey(key) === targetBase || arxivBaseKey(value.arxivId) === targetBase) {
      return value;
    }
  }
  return undefined;
}

function titleFromUrl(rawUrl: string): string {
  const parsed = URL.parse(rawUrl);
  if (!parsed) return rawUrl;
  const segments = parsed.pathname.split("/").filter(Boolean);
  const last = segments[segments.length - 1];
  if (last) {
    let decoded = last;
    try {
      decoded = decodeURIComponent(last);
    } catch {
      // Keep raw segment if percent-encoding is malformed.
    }
    const stripped = decoded.replace(/\.(?:pdf|html?|mdx?)$/i, "").trim();
    if (stripped) return stripped;
  }
  return parsed.hostname;
}

function previewItemId(canonicalKey: string): string {
  return `item-${createHash("sha256").update(canonicalKey).digest("hex").slice(0, 12)}`;
}

export async function previewBatchImport(
  dir: string,
  rawText: string,
  deps?: BatchImportDeps,
): Promise<BatchPreviewResult> {
  if (typeof rawText !== "string" || !rawText.trim()) {
    throw new BatchImportError(400, "请粘贴至少一条 arXiv 编号、PDF 链接或文档网址。");
  }
  const { entries, invalid } = parseBatchInputInternal(rawText);
  const arxivIds = entries
    .map((entry) => entry.arxivId)
    .filter((id): id is string => Boolean(id));

  let metadataMap = new Map<string, ArxivMetadata>();
  let metadataFetchFailed = false;
  if (arxivIds.length > 0) {
    const fetchMeta = deps?.fetchArxivMetadata ?? defaultFetchArxivMetadata;
    try {
      metadataMap = await fetchMeta(arxivIds);
    } catch {
      metadataMap = new Map();
      metadataFetchFailed = true;
    }
  }

  const existingDocs = await listDocuments(dir, true);
  const byUrl = new Map<string, string>();
  const byArxiv = new Map<string, string>();
  for (const doc of existingDocs) {
    const urls = [doc.sourceUrl, ...(doc.chapters ?? []).map((c) => c.url)];
    for (const candidateUrl of urls) {
      if (!candidateUrl) continue;
      const canon = canonicalUrl(candidateUrl);
      if (!byUrl.has(canon)) byUrl.set(canon, doc.id);
      const docArxiv = extractArxivIdFromUrlString(candidateUrl);
      if (docArxiv) {
        const key = arxivBaseKey(docArxiv);
        if (!byArxiv.has(key)) byArxiv.set(key, doc.id);
      }
    }
  }

  const items: BatchPreviewItem[] = entries.map((entry) => {
    const arxivId = entry.arxivId;
    const meta = arxivId ? lookupArxivMetadata(metadataMap, arxivId) : undefined;
    const pdfUrl = arxivId ? meta?.pdfUrl || arxivPdfUrl(arxivId) : undefined;
    const absUrl = arxivId ? meta?.absUrl || arxivAbsUrl(arxivId) : undefined;
    const htmlUrl = arxivId ? meta?.htmlUrl || arxivHtmlUrl(arxivId) : undefined;

    let existingDocumentId: string | undefined;
    if (arxivId) {
      existingDocumentId =
        byArxiv.get(arxivBaseKey(arxivId)) ??
        (absUrl ? byUrl.get(canonicalUrl(absUrl)) : undefined) ??
        (pdfUrl ? byUrl.get(canonicalUrl(pdfUrl)) : undefined) ??
        (htmlUrl ? byUrl.get(canonicalUrl(htmlUrl)) : undefined) ??
        byUrl.get(canonicalUrl(entry.url));
    } else {
      existingDocumentId = byUrl.get(canonicalUrl(entry.url));
    }

    const title = arxivId
      ? meta?.title || entry.label || `arXiv:${arxivId}`
      : entry.label || titleFromUrl(entry.url);

    const warning =
      arxivId && !meta
        ? metadataFetchFailed
          ? "arXiv 元数据暂时无法获取，已使用编号作为临时标题。"
          : "未查到该 arXiv 条目的元数据，已使用编号作为临时标题。"
        : undefined;

    return {
      id: previewItemId(entry.canonicalKey),
      raw: entry.raw,
      kind: entry.kind,
      url: entry.url,
      ...(arxivId ? { arxivId, pdfUrl, htmlUrl, absUrl } : {}),
      title,
      ...(meta?.authors?.length ? { authors: meta.authors } : {}),
      ...(meta?.published ? { published: meta.published } : {}),
      ...(meta?.summary ? { summary: meta.summary } : {}),
      alreadyImported: Boolean(existingDocumentId),
      ...(existingDocumentId ? { existingDocumentId } : {}),
      ...(warning ? { warning } : {}),
    };
  });

  return {
    items,
    invalid,
    maxItems: MAX_BATCH_ITEMS,
  };
}

function cleanFilenameSegment(input: string): string {
  return input
    .replace(/[\x00-\x1f\x7f]/gu, "")
    .replace(/[/\\:*?"<>|]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[.\s-]+|[.\s-]+$/g, "");
}

function truncateUtf8(input: string, maxBytes: number): string {
  let out = "";
  let bytes = 0;
  for (const ch of input) {
    const len = Buffer.byteLength(ch, "utf8");
    if (bytes + len > maxBytes) break;
    out += ch;
    bytes += len;
  }
  return out;
}

function buildSafePdfFilename(options: {
  arxivId?: string;
  title?: string;
  fetchedFilename?: string;
  url: string;
}): string {
  let stem = "";
  if (options.arxivId) {
    const safeId = cleanFilenameSegment(options.arxivId);
    const trimmedTitle = options.title?.trim();
    const isFallbackTitle =
      !trimmedTitle || trimmedTitle.toLowerCase() === `arxiv:${options.arxivId.toLowerCase()}`;
    const safeTitle = isFallbackTitle ? "" : cleanFilenameSegment(trimmedTitle);
    stem = safeTitle ? `${safeId}-${safeTitle}` : safeId;
  } else {
    const fromTitle = options.title?.trim() ? cleanFilenameSegment(options.title.trim()) : "";
    const fromFetched = options.fetchedFilename
      ? cleanFilenameSegment(options.fetchedFilename.replace(/\.pdf$/i, ""))
      : "";
    const fromUrl = cleanFilenameSegment((filenameFromUrl(options.url) ?? "").replace(/\.pdf$/i, ""));
    stem = fromTitle || fromFetched || fromUrl || "document";
  }

  stem = truncateUtf8(stem, 160).replace(/[.\s-]+$/g, "");
  if (!stem) stem = "document";
  return `${stem}.pdf`;
}

async function importSingleBatchItem(
  dir: string,
  item: BatchImportRequestItem,
  deps?: BatchImportDeps,
): Promise<BatchImportResultItem> {
  if (!item || typeof item.url !== "string" || !item.url.trim()) {
    throw new BatchImportError(400, "资料链接不能为空。");
  }
  if (!VALID_KINDS.has(item.kind)) {
    throw new BatchImportError(400, `不支持的导入类型：${String(item.kind)}。`);
  }

  const normalizedItemArxivId = item.arxivId ? normalizeArxivId(item.arxivId) ?? item.arxivId.trim() : undefined;

  if (item.kind === "arxiv-pdf" || item.kind === "remote-pdf") {
    let validatedUrl: URL;
    try {
      validatedUrl = webUrl(item.url.trim());
    } catch (error) {
      if (error instanceof WebImportError) throw new BatchImportError(error.status, error.message);
      throw new BatchImportError(400, "请输入有效的公开 PDF 地址。");
    }
    const arxivId =
      item.kind === "arxiv-pdf"
        ? normalizedItemArxivId ?? extractArxivFromUrl(validatedUrl)?.arxivId
        : undefined;
    let fetchUrl = validatedUrl.href;
    if (item.kind === "arxiv-pdf" && arxivId) {
      const fromUrl = extractArxivFromUrl(validatedUrl);
      if (fromUrl && !validatedUrl.pathname.toLowerCase().startsWith("/pdf/")) {
        fetchUrl = arxivPdfUrl(arxivId);
      }
    }

    const fetchPdf = deps?.fetchPdfBytes ?? defaultFetchPdfBytes;
    const fetched = await fetchPdf(fetchUrl);
    const title = item.title?.trim() || (arxivId ? `arXiv:${arxivId}` : undefined);
    const sourceUrl = item.sourceUrl?.trim() || (arxivId ? arxivAbsUrl(arxivId) : fetched.url || fetchUrl);
    const summary = item.summary?.trim() || undefined;
    const filename = buildSafePdfFilename({
      arxivId,
      title,
      fetchedFilename: fetched.filename,
      url: fetched.url || fetchUrl,
    });

    const { document, alreadyImported } = await importPdfBuffer(dir, fetched.bytes, {
      filename,
      ...(title ? { title } : {}),
      ...(sourceUrl ? { sourceUrl } : {}),
      ...(summary ? { summary } : {}),
    });

    return {
      url: item.url,
      kind: item.kind,
      ...(arxivId ? { arxivId } : {}),
      ok: true,
      alreadyImported,
      document: {
        id: document.id,
        title: document.title,
        kind: "pdf",
        ...(document.sourceUrl ? { sourceUrl: document.sourceUrl } : {}),
        pageCount: document.pages.length,
      },
    };
  }

  // arxiv-html | web-page
  let validatedUrl: URL;
  try {
    validatedUrl = webUrl(item.url.trim());
  } catch (error) {
    if (error instanceof WebImportError) throw new BatchImportError(error.status, error.message);
    throw new BatchImportError(400, "请输入有效的公开网页地址。");
  }
  const arxivId =
    item.kind === "arxiv-html"
      ? normalizedItemArxivId ?? extractArxivFromUrl(validatedUrl)?.arxivId
      : undefined;
  let entryUrl = validatedUrl.href;
  if (item.kind === "arxiv-html" && arxivId) {
    const fromUrl = extractArxivFromUrl(validatedUrl);
    if (fromUrl && fromUrl.kind !== "arxiv-html") {
      entryUrl = arxivHtmlUrl(arxivId);
    }
  }

  const previewWebFn = deps?.previewWeb ?? previewWebsite;
  const importWebFn = deps?.importWeb ?? importWebsite;

  const preview = await previewWebFn(entryUrl);
  const chapters = preview.chapters ?? [];
  if (!chapters.length) {
    throw new BatchImportError(422, "未在该网页中发现可导入的章节内容。");
  }
  const canonEntry = canonicalUrl(entryUrl);
  const canonPreview = preview.url ? canonicalUrl(preview.url) : "";
  const chosen =
    chapters.find((chapter) => chapter.url === entryUrl) ??
    chapters.find((chapter) => chapter.url === preview.url) ??
    chapters.find((chapter) => canonicalUrl(chapter.url) === canonEntry) ??
    (canonPreview ? chapters.find((chapter) => canonicalUrl(chapter.url) === canonPreview) : undefined) ??
    chapters[0];
  const selectedUrls = [chosen.url];

  const imported = await importWebFn(dir, entryUrl, selectedUrls);
  return {
    url: item.url,
    kind: item.kind,
    ...(arxivId ? { arxivId } : {}),
    ok: true,
    alreadyImported: imported.alreadyImported,
    document: {
      id: imported.document.id,
      title: imported.document.title,
      kind: "web",
      sourceUrl: imported.document.sourceUrl,
      pageCount: imported.document.pages.length,
    },
  };
}

export async function importBatchItems(
  dir: string,
  items: readonly BatchImportRequestItem[],
  options?: {
    topicId?: string;
    newTopic?: { title: string; goal?: string; terms?: string[] };
    stageTitle?: string;
  },
  deps?: BatchImportDeps,
): Promise<BatchImportResult> {
  if (!Array.isArray(items) || items.length === 0) {
    throw new BatchImportError(400, "请至少选择一条要导入的资料。");
  }
  if (items.length > MAX_BATCH_ITEMS) {
    throw new BatchImportError(400, `单次最多导入 ${MAX_BATCH_ITEMS} 条资料。`);
  }
  if (options?.newTopic && !options.newTopic.title?.trim()) {
    throw new BatchImportError(400, "课题名称不能为空。");
  }

  const results: BatchImportResultItem[] = new Array(items.length);
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < items.length) {
      const index = cursor++;
      const item = items[index];
      try {
        results[index] = await importSingleBatchItem(dir, item, deps);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        results[index] = {
          url: item?.url ?? "",
          kind: item?.kind ?? "web-page",
          ...(item?.arxivId ? { arxivId: item.arxivId } : {}),
          ok: false,
          error: message || "导入失败，请稍后重试。",
        };
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENCY, items.length) }, () => worker()));

  const importedDocumentIds: string[] = [];
  const seenDocIds = new Set<string>();
  let succeededCount = 0;
  for (const result of results) {
    if (result.ok) {
      succeededCount += 1;
      const docId = result.document?.id;
      if (docId && !seenDocIds.has(docId)) {
        seenDocIds.add(docId);
        importedDocumentIds.push(docId);
      }
    }
  }
  const failedCount = results.length - succeededCount;

  const stageTitle = options?.stageTitle?.trim();
  let topic: LearningTopic | null | undefined;

  if (options?.newTopic) {
    topic = await createLearningTopic(dir, {
      title: options.newTopic.title,
      ...(options.newTopic.goal !== undefined ? { goal: options.newTopic.goal } : {}),
      ...(options.newTopic.terms !== undefined ? { terms: options.newTopic.terms } : {}),
      ...(importedDocumentIds.length ? { documentIds: importedDocumentIds } : {}),
      ...(stageTitle && importedDocumentIds.length
        ? { stages: [{ title: stageTitle, documentIds: importedDocumentIds }] }
        : {}),
    });
  } else if (options?.topicId?.trim()) {
    const topicId = options.topicId.trim();
    if (importedDocumentIds.length === 0) {
      const existingTopics = await listLearningTopics(dir);
      topic = existingTopics.find((t) => t.id === topicId) ?? null;
    } else {
      let updatedWithStage = false;
      if (stageTitle) {
        const existingTopics = await listLearningTopics(dir);
        const current = existingTopics.find((t) => t.id === topicId);
        if (current) {
          const nextStages = current.stages.map((s) => ({ ...s, documentIds: [...s.documentIds] }));
          const existingStage = nextStages.find((s) => s.title === stageTitle);
          if (existingStage) {
            for (const docId of importedDocumentIds) {
              if (!existingStage.documentIds.includes(docId)) {
                existingStage.documentIds.push(docId);
              }
            }
          } else {
            nextStages.push({ title: stageTitle, documentIds: [...importedDocumentIds] });
          }
          try {
            topic = await updateLearningTopic(dir, topicId, {
              addDocumentIds: importedDocumentIds,
              stages: nextStages,
            });
            updatedWithStage = true;
          } catch (error) {
            if (!(error instanceof TopicError && error.status === 501)) {
              throw error;
            }
          }
        }
      }
      if (!updatedWithStage) {
        for (const docId of importedDocumentIds) {
          topic = await attachDocumentToLearningTopic(dir, topicId, docId);
        }
      }
    }
  }

  return {
    results,
    importedDocumentIds,
    succeededCount,
    failedCount,
    ...(topic !== undefined ? { topic } : {}),
  };
}
