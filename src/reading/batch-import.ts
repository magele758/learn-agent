import type { LearningTopic } from "./learning-topics.ts";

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

export function parseBatchInput(
  _rawText: string,
): { entries: ParsedBatchEntry[]; invalid: Array<{ raw: string; reason: string }> } {
  return { entries: [], invalid: [] };
}

export async function previewBatchImport(
  _dir: string,
  _rawText: string,
  _deps?: BatchImportDeps,
): Promise<BatchPreviewResult> {
  throw new BatchImportError(501, "previewBatchImport stub");
}

export async function importBatchItems(
  _dir: string,
  _items: readonly BatchImportRequestItem[],
  _options?: {
    topicId?: string;
    newTopic?: { title: string; goal?: string; terms?: string[] };
    stageTitle?: string;
  },
  _deps?: BatchImportDeps,
): Promise<BatchImportResult> {
  throw new BatchImportError(501, "importBatchItems stub");
}
