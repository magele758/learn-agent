import "./markdown.js";
import type { MarkdownHeading } from "./types.ts";

export interface MarkdownFrontmatter {
  title?: string;
  tags: string[];
  meta: Array<{ key: string; value: string }>;
  body: string;
}

export interface MarkdownRenderOptions {
  headingOffset?: number;
  idPrefix?: string;
  skipFirstTitle?: string;
  stripFrontmatter?: boolean;
  compact?: boolean;
}

export interface MarkdownRenderResult {
  html: string;
  headings: MarkdownHeading[];
  frontmatter: MarkdownFrontmatter;
  plainText: string;
}

interface LearnMarkdownRuntime {
  extractFrontmatter(source: string): MarkdownFrontmatter;
  renderHtml(source: string, options?: MarkdownRenderOptions): MarkdownRenderResult;
  plainText(source: string, maxLength?: number): string;
}

function runtime(): LearnMarkdownRuntime {
  const api = (globalThis as { LearnMarkdown?: LearnMarkdownRuntime }).LearnMarkdown;
  if (!api) throw new Error("LearnMarkdown runtime failed to initialize");
  return api;
}

export function extractFrontmatter(source: string): MarkdownFrontmatter {
  return runtime().extractFrontmatter(source);
}

export function renderMarkdownHtml(source: string, options?: MarkdownRenderOptions): MarkdownRenderResult {
  return runtime().renderHtml(source, options);
}

export function markdownPlainText(source: string, maxLength?: number): string {
  return runtime().plainText(source, maxLength);
}
