import { randomUUID } from "node:crypto";
import { updateGraph } from "../graph/store.ts";
import type { Proposition, PropositionSource } from "../graph/types.ts";
import { loadClip } from "./clips.ts";
import { loadDocument } from "./import-pdf.ts";
import { getAnnotation } from "./annotations.ts";

function compactText(value: string): string {
  return value.replace(/\s+/g, "");
}

function propositionText(pinnedNote: string, quote: string): string {
  const pinned = pinnedNote.trim();
  if (pinned.length > 0) return pinned;
  return quote.replace(/\s+/g, " ").slice(0, 300);
}

function noteEvidence(note: string): string[] {
  const trimmed = note.trim();
  if (trimmed.length === 0) return [];
  return [`笔记：${trimmed}`];
}

function readOptions(options: { propositionId?: string } | undefined): string | undefined {
  if (options === undefined) return undefined;
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new Error("unexpected promote option: options");
  }
  for (const key of Object.keys(options)) {
    if (key !== "propositionId") throw new Error(`unexpected promote option: ${key}`);
  }
  if (options.propositionId === undefined) return undefined;
  if (typeof options.propositionId !== "string" || options.propositionId.trim() === "") {
    throw new Error("propositionId is empty");
  }
  return options.propositionId.trim();
}

export async function promoteAnnotation(
  dir: string,
  annotationId: string,
  options?: { propositionId?: string },
): Promise<Proposition> {
  const propositionId = readOptions(options);
  const annotation = await getAnnotation(dir, annotationId);
  const text = propositionText(annotation.pinnedNote, annotation.quote);
  const source: PropositionSource = {
    documentId: annotation.documentId,
    page: annotation.page,
    quote: annotation.quote,
    annotationId: annotation.id,
  };
  if (annotation.documentId.startsWith("clip-")) {
    const clip = await loadClip(dir, annotation.documentId);
    if (clip) source.chapterTitle = clip.title;
  } else if (annotation.documentId.startsWith("web-") || annotation.documentId.startsWith("md-")) {
    const document = await loadDocument(dir, annotation.documentId);
    if (document.kind === "web") source.chapterTitle = document.pages.find((chapter) => chapter.page === annotation.page)?.title;
    else if (document.kind === "markdown") source.chapterTitle = document.title;
  }
  let result: Proposition | undefined;
  await updateGraph(dir, (graph) => {
    const owned = graph.propositions.find((item) =>
      (item.sources ?? []).some((itemSource) => itemSource.annotationId === annotation.id),
    );
    if (propositionId) {
      if (owned && owned.id !== propositionId) throw new Error(`annotation already belongs to ${owned.id}`);
      const target = graph.propositions.find((item) => item.id === propositionId);
      if (!target) throw new Error(`proposition not found: ${propositionId}`);
      const sources = target.sources ?? [];
      if (!sources.some((itemSource) => itemSource.annotationId === annotation.id)) {
        target.sources = [...sources, source];
      }
      result = target;
      return;
    }
    if (owned) {
      result = owned;
      return;
    }
    const existing = graph.propositions.find((item) => compactText(item.text) === compactText(text));
    if (existing) {
      const sources = existing.sources ?? [];
      if (!sources.some((itemSource) => itemSource.annotationId === annotation.id)) {
        existing.sources = [...sources, source];
      }
      result = existing;
      return;
    }
    const created: Proposition = {
      id: `prop-${randomUUID()}`,
      text,
      status: "unknown",
      evidence: noteEvidence(annotation.note),
      sources: [source],
    };
    graph.propositions.push(created);
    result = created;
  });
  if (!result) throw new Error(`annotation was not promoted: ${annotationId}`);
  return result;
}
