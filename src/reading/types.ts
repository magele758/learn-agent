/** Local reading records. One document file, one annotation list. No scores. */

export interface ReadingPage {
  /** 1-based page number. */
  page: number;
  text: string;
}

export interface PdfReadingDocument {
  kind?: "pdf";
  id: string;
  title: string;
  sourcePath: string;
  sourceUrl?: string;
  summary?: string;
  importedAt: string;
  pages: ReadingPage[];
}

export interface WebBlock {
  kind: "heading" | "paragraph" | "code" | "list-item" | "quote" | "table";
  text: string;
  level?: number;
  anchor?: string;
}

export interface WebReference {
  label: string;
  url: string;
  blockIndex?: number;
  start?: number;
}

export interface WebReadingPage extends ReadingPage {
  title: string;
  url: string;
  path: string[];
  order: number;
  blocks: WebBlock[];
  references?: WebReference[];
}

export interface WebReadingDocument {
  kind: "web";
  id: string;
  title: string;
  sourceUrl: string;
  sourcePath?: never;
  importedAt: string;
  pages: WebReadingPage[];
}

export interface MarkdownHeading {
  level: number;
  text: string;
  id: string;
}

export interface MarkdownReadingDocument {
  kind: "markdown";
  id: string;
  title: string;
  sourceName: string;
  sourcePath?: never;
  sourceUrl?: never;
  markdown: string;
  headings: MarkdownHeading[];
  importedAt: string;
  pages: ReadingPage[];
}

export type ReadingDocument = PdfReadingDocument | WebReadingDocument | MarkdownReadingDocument;

export interface AnnotationTurn {
  id: string;
  question: string;
  answer: string;
  createdAt: string;
  botId?: string;
  botName?: string;
}

/** thinking: still open. mastered: learner marked it understood. distilled: a one-line note is pinned. */
export type AnnotationStatus = "thinking" | "mastered" | "distilled";

/** A margin note on one page. The thread stays on this quote and does not enter the study graph. */
export interface Annotation {
  id: string;
  documentId: string;
  page: number;
  quote: string;
  note: string;
  createdAt: string;
  turns: AnnotationTurn[];
  status: AnnotationStatus;
  /** One-sentence distillation shown on the highlight. Empty until distilled. */
  pinnedNote: string;
}
