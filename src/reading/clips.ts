import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { StudyError } from "../session/lesson-types.ts";
import { renderMarkdownHtml } from "./markdown-api.ts";

export interface Clip {
  id: string;
  title: string;
  url: string;
  quote: string;
  content: string;
  note: string;
  createdAt: string;
}
const root = (dir: string) => path.join(dir, "data", "learning-clips", "items");
export const CLIP_ID_PATTERN = /^clip-[a-f0-9]{24}$/;
export const clipUrl = (id: string) => "/learn?tab=library&clip=" + encodeURIComponent(id);

export async function loadClip(dir: string, id: string): Promise<Clip | undefined> {
  if (!CLIP_ID_PATTERN.test(id)) return undefined;
  try {
    return JSON.parse(await readFile(path.join(root(dir), id + ".json"), "utf8")) as Clip;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function clipPlainText(clip: Clip): string {
  const parts: string[] = [];
  if (clip.title.trim()) parts.push(clip.title.trim());
  if (clip.quote.trim()) {
    const plain = renderMarkdownHtml(clip.quote, { compact: true }).plainText;
    if (plain) parts.push(plain);
  }
  if (clip.note.trim()) {
    const plain = renderMarkdownHtml(clip.note, { compact: true }).plainText;
    if (plain) parts.push(plain);
  }
  if (clip.content.trim() && clip.content !== clip.quote) {
    const plain = renderMarkdownHtml(clip.content, { skipFirstTitle: clip.title }).plainText;
    if (plain) parts.push(plain);
  }
  return parts.join("\n\n").trim();
}

function textField(input: Record<string, unknown>, name: string, limit: number) {
  const value = input[name] ?? "";
  if (typeof value !== "string" || Buffer.byteLength(value) > limit || value.includes("\0")) {
    throw new StudyError(400, "剪藏字段过长或格式不正确：" + name);
  }
  return value.replace(/\r\n/g, "\n").trim();
}
export async function saveClip(dir: string, input: Record<string, unknown>) {
  const url = URL.parse(textField(input, "url", 8192));
  if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) {
    throw new StudyError(400, "剪藏需要有效的网页来源。");
  }
  const title = textField(input, "title", 2048) || url.hostname;
  const quote = textField(input, "quote", 16384);
  const content = textField(input, "content", 262144);
  const note = textField(input, "note", 16384);
  if (!quote && !content) throw new StudyError(400, "请选择原文或提供要保存的正文。");
  const digest = createHash("sha256")
    .update(JSON.stringify([url.href, quote, content, note]))
    .digest("hex");
  const id = "clip-" + digest.slice(0, 24);
  const folder = root(dir);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const file = path.join(folder, id + ".json");
  const tmp = path.join(folder, "." + randomUUID());
  let clip: Clip = { id, title, url: url.href, quote, content, note, createdAt: new Date().toISOString() };
  let duplicate = false;
  try {
    await writeFile(tmp, JSON.stringify(clip), { mode: 0o600, flag: "wx" });
    try {
      await link(tmp, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      clip = JSON.parse(await readFile(file, "utf8"));
      duplicate = true;
    }
  } finally {
    await unlink(tmp).catch(() => {});
  }
  return { clip, duplicate, readerUrl: clipUrl(id) };
}
export async function listClips(dir: string): Promise<Clip[]> {
  let files: string[];
  try {
    files = await readdir(root(dir));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const result: Clip[] = [];
  for (const f of files.filter((f) => /^clip-[a-f0-9]{24}\.json$/.test(f))) {
    result.push(JSON.parse(await readFile(path.join(root(dir), f), "utf8")));
  }
  return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
