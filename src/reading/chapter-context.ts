import type { WebReadingPage } from "./types.ts";

/** The same public chapter context is used for matching in the reader and on the map. */
export function chapterContext(chapter: WebReadingPage) {
  const headings: string[] = [];
  const paragraphs: string[] = [];
  let length = 0;
  for (const block of chapter.blocks) {
    if (block.kind === "heading" && block.text !== chapter.title && headings.length < 18)
      headings.push(block.text.slice(0, 140));
    if (block.kind === "paragraph" && length < 2200) {
      const text = block.text.slice(0, 2200 - length);
      paragraphs.push(text);
      length += text.length + 1;
    }
  }
  const { page, title, path, order, url } = chapter;
  return { page, title, path, order, url, headings, excerpt: paragraphs.join(" ") };
}
