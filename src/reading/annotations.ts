import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Annotation, AnnotationStatus, AnnotationTurn, ReadingDocument } from "./types.ts";

const tails = new Map<string, Promise<void>>();

function enqueue<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const key = path.resolve(dir);
  const previous = tails.get(key) ?? Promise.resolve();
  const result = previous.then(run, run);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  tails.set(key, tail);
  void tail.then(() => {
    if (tails.get(key) === tail) tails.delete(key);
  });
  return result;
}

export function annotationsFile(dir: string): string {
  return path.join(dir, "data", "reading", "annotations.json");
}

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function requireText(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new Error(`${label} must not be empty`);
  return trimmed;
}

function requirePage(page: number): void {
  if (!Number.isInteger(page) || page < 1) {
    throw new Error(`page must be an integer >= 1, got ${String(page)}`);
  }
}

function annotationStatus(value: unknown): AnnotationStatus | undefined {
  if (value === "thinking" || value === "mastered" || value === "distilled") return value;
  return undefined;
}

function requireStatus(status: AnnotationStatus): AnnotationStatus {
  const parsed = annotationStatus(status);
  if (!parsed) throw new Error(`invalid annotation status: ${String(status)}`);
  return parsed;
}

function normalizeAnnotation(value: unknown): Annotation {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value as Annotation;
  const raw = value as Annotation;
  return {
    ...raw,
    status: annotationStatus(raw.status) ?? "thinking",
    pinnedNote: typeof raw.pinnedNote === "string" ? raw.pinnedNote : "",
    turns: Array.isArray(raw.turns) ? raw.turns : [],
  };
}

async function readAll(dir: string): Promise<Annotation[]> {
  const file = annotationsFile(dir);
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (isEnoent(error)) return [];
    throw error;
  }
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error(`annotations file is not an array: ${file}`);
  return parsed.map(normalizeAnnotation);
}

async function updateAnnotation(
  dir: string,
  id: string,
  change: (current: Annotation) => Annotation,
): Promise<Annotation> {
  return enqueue(dir, async () => {
    const all = await readAll(dir);
    const index = all.findIndex((item) => item.id === id);
    const current = all[index];
    if (!current) throw new Error(`annotation not found: ${id}`);
    const updated = change(current);
    all[index] = updated;
    await writeAll(dir, all);
    return updated;
  });
}

async function writeAll(dir: string, annotations: Annotation[]): Promise<void> {
  const file = annotationsFile(dir);
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = path.join(
    path.dirname(file),
    `.annotations-${process.pid}-${randomBytes(6).toString("hex")}.json.tmp`,
  );
  try {
    await writeFile(tmp, `${JSON.stringify(annotations, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    await rename(tmp, file);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}

function compactText(value: string): string {
  return value.replace(/[\s\u00a0\u200b\u200c\u200d\ufeff\u00ad]+/g, "");
}

function assertQuoteOnPage(
  document: ReadingDocument,
  pageNumber: number,
  quote: string,
  extraTexts?: readonly string[],
): void {
  const page = document.pages.find((item) => item.page === pageNumber);
  const folded = compactText(quote);
  if (!page || folded.length === 0) {
    throw new Error(`quote is not on page ${String(pageNumber)}`);
  }
  if (compactText(page.text).includes(folded)) return;
  if ("title" in page && typeof page.title === "string" && compactText(`${page.title}\n${page.text}`).includes(folded)) {
    return;
  }
  if (extraTexts && extraTexts.some((candidate) => compactText(candidate).includes(folded))) {
    return;
  }
  throw new Error(`quote is not on page ${String(pageNumber)}`);
}

export async function loadAnnotations(dir: string): Promise<Annotation[]> {
  return readAll(dir);
}

export async function addAnnotation(
  dir: string,
  input: {
    documentId: string;
    page: number;
    quote: string;
    note?: string;
    document?: ReadingDocument;
    extraTexts?: readonly string[];
  },
): Promise<Annotation> {
  const quote = requireText(input.quote, "quote");
  requirePage(input.page);
  if (input.document) assertQuoteOnPage(input.document, input.page, quote, input.extraTexts);

  const annotation: Annotation = {
    id: `ann-${randomUUID()}`,
    documentId: input.documentId,
    page: input.page,
    quote,
    note: input.note?.trim() ?? "",
    createdAt: new Date().toISOString(),
    turns: [],
    status: "thinking",
    pinnedNote: "",
  };
  return enqueue(dir, async () => {
    const all = await readAll(dir);
    all.push(annotation);
    await writeAll(dir, all);
    return annotation;
  });
}

export async function listAnnotations(dir: string, documentId?: string): Promise<Annotation[]> {
  const all = await readAll(dir);
  if (documentId === undefined) return all;
  return all.filter((item) => item.documentId === documentId);
}

export async function getAnnotation(dir: string, id: string): Promise<Annotation> {
  const found = (await readAll(dir)).find((item) => item.id === id);
  if (!found) throw new Error(`annotation not found: ${id}`);
  return found;
}

export async function deleteAnnotation(dir: string, id: string): Promise<Annotation> {
  return enqueue(dir, async () => {
    const all = await readAll(dir);
    const index = all.findIndex((item) => item.id === id);
    const removed = all[index];
    if (!removed) throw new Error(`annotation not found: ${id}`);
    all.splice(index, 1);
    await writeAll(dir, all);
    return removed;
  });
}

export async function setAnnotationStatus(
  dir: string,
  id: string,
  status: AnnotationStatus,
): Promise<Annotation> {
  const next = requireStatus(status);
  return updateAnnotation(dir, id, (current) => ({ ...current, status: next }));
}

export async function setPinnedNote(dir: string, id: string, pinnedNote: string): Promise<Annotation> {
  const note = pinnedNote.trim();
  return updateAnnotation(dir, id, (current) => ({ ...current, pinnedNote: note }));
}

export async function recordTurn(
  dir: string,
  annotationId: string,
  question: string,
  answer: string,
  meta?: { botId?: string; botName?: string },
): Promise<Annotation> {
  const trimmedQuestion = requireText(question, "question");
  const trimmedAnswer = requireText(answer, "answer");
  return updateAnnotation(dir, annotationId, (current) => {
    const turn: AnnotationTurn = {
      id: `turn-${randomUUID()}`,
      question: trimmedQuestion,
      answer: trimmedAnswer,
      createdAt: new Date().toISOString(),
      ...(meta?.botId ? { botId: meta.botId } : {}),
      ...(meta?.botName ? { botName: meta.botName } : {}),
    };
    return { ...current, turns: [...current.turns, turn] };
  });
}
