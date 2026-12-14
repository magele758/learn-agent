import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { listSessions } from "../session/lesson-store.ts";
import { listDocuments } from "./import-pdf.ts";
import { withVaultLock } from "./obsidian-lock.ts";

interface IndexNote {
  path: string;
  title: string;
  aliases: string[];
  tags: string[];
  links: string[];
  urls: string[];
}
export interface TopicStage {
  title: string;
  documentIds: string[];
}
export interface TopicConnection {
  fromDocumentId: string;
  toDocumentId: string;
  label: string;
  reason: string;
  quote: string;
  url: string;
}
export class TopicError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "TopicError";
    this.status = status;
  }
}
export interface TopicCreateInput {
  title: string;
  goal?: string;
  documentIds?: string[];
  terms?: string[];
  stages?: TopicStage[];
  connections?: TopicConnection[];
}
export interface TopicUpdateInput {
  title?: string;
  goal?: string;
  terms?: string[];
  documentIds?: string[];
  addDocumentIds?: string[];
  removeDocumentIds?: string[];
  stages?: TopicStage[];
  connections?: TopicConnection[];
  sessionId?: string | null;
}
interface TopicDefinition {
  id: string;
  title: string;
  goal?: string;
  sessionId?: string;
  vault?: string;
  hubPath?: string;
  terms?: string[];
  documentIds?: string[];
  removedDocumentIds?: string[];
  stages?: TopicStage[];
  connections?: TopicConnection[];
}
export interface LearningTopic {
  id: string;
  title: string;
  goal: string;
  sessionId?: string;
  vault: string;
  hubPath?: string;
  hubManaged?: boolean;
  terms: string[];
  documentIds: string[];
  notePaths: string[];
  stages: TopicStage[];
  connections: TopicConnection[];
}
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
const unique = <T>(values: T[]) => [...new Set(values)];
const topicDirectory = (dir: string) => path.join(dir, "data", "learning-topics");
const topicFile = (dir: string, id: string) => path.join(topicDirectory(dir), id + ".json");
const topicNotFound = "找不到这个学习课题。";
function canonical(raw: string) {
  const url = URL.parse(raw);
  return url ? url.origin + url.pathname.replace(/\/+$/, "") : "";
}
async function readTopicDefinition(dir: string, id: string): Promise<TopicDefinition | undefined> {
  try {
    const record = JSON.parse(await readFile(topicFile(dir, id), "utf8")) as TopicDefinition;
    if (record?.id !== id || !record.title) throw new Error("学习课题记录无效。");
    return record;
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}
async function definitions(dir: string): Promise<TopicDefinition[]> {
  let names: string[];
  try {
    names = await readdir(topicDirectory(dir));
  } catch (e) {
    if (missing(e)) return [];
    throw e;
  }
  const records = await Promise.all(
    names
      .filter((s) => /^[\w-]+\.json$/.test(s))
      .sort()
      .map((name) => readTopicDefinition(dir, name.slice(0, -5))),
  );
  return records.filter((record) => record !== undefined);
}
async function readIndex(dir: string): Promise<{ vault: string; notes: IndexNote[] }> {
  try {
    return JSON.parse(await readFile(path.join(dir, "data", "obsidian", "index.json"), "utf8"));
  } catch (e) {
    if (missing(e)) return { vault: "", notes: [] };
    throw e;
  }
}

export async function purgeScopedTopicHubs(dir: string, vault: string, allows: (notePath: string) => boolean) {
  const folder = topicDirectory(dir);
  for (const record of await definitions(dir)) {
    if (record.vault !== vault || !record.hubPath || allows(record.hubPath)) continue;
    const { hubPath: removedHub, vault: removedVault, ...course } = record;
    const temp = path.join(folder, randomUUID() + ".tmp");
    try {
      await writeFile(temp, JSON.stringify(course) + "\n", { flag: "wx", mode: 0o600 });
      await rename(temp, path.join(folder, record.id + ".json"));
    } finally {
      await rm(temp, { force: true });
    }
  }
  caches.delete(path.resolve(dir, "data"));
}
const hasTopicTag = (note: IndexNote) =>
  note.tags.some((t) => ["学习课题", "learning-topic"].includes(t.toLowerCase()));
const isLessonDerivedTopic = (session: { mode: string; id: string; goal: string }, topicId: string) =>
  session.mode === "lesson" && session.id === topicId && /学习课题|研究课题/.test(session.goal);

async function build(dir: string) {
  const [records, index, sessions, docs] = await Promise.all([
    definitions(dir),
    readIndex(dir),
    listSessions(dir),
    listDocuments(dir, true),
  ]);
  const lessons = sessions.filter((s) => s.mode === "lesson");
  const notes = new Map(index.notes.map((n) => [n.path, n]));
  const available = new Set(docs.map((d) => d.id));
  const lookup = new Map<string, Set<string>>();
  for (const d of docs) {
    for (const source of [d.sourceUrl, ...(d.chapters || []).map((c) => c.url)]) {
      if (!source) continue;
      const key = canonical(source);
      if (!lookup.has(key)) lookup.set(key, new Set());
      lookup.get(key)!.add(d.id);
    }
  }
  // A tagged hub makes its existing citations and wikilinks into a new topic automatically.
  for (const hub of index.notes.filter(hasTopicTag)) {
    if (records.some((r) => r.vault === index.vault && r.hubPath === hub.path)) continue;
    const id =
      "topic-" +
      createHash("sha256")
        .update(JSON.stringify([index.vault, hub.path]))
        .digest("hex")
        .slice(0, 20);
    const materialized = records.find((r) => r.id === id);
    if (materialized) {
      if (!materialized.hubPath) {
        materialized.vault = index.vault;
        materialized.hubPath = hub.path;
      }
      continue;
    }
    // A previously excluded hub can rejoin its course using evidence in the current index.
    const cited = new Set(hub.urls.flatMap((u) => [...(lookup.get(canonical(u)) || [])]));
    const courses = records.filter((r) =>
      !r.hubPath && r.title === hub.title && r.documentIds?.some((id) => cited.has(id)),
    );
    if (courses.length === 1) {
      courses[0].vault = index.vault;
      courses[0].hubPath = hub.path;
      continue;
    }
    const matching = lessons.filter(
      (s) =>
        s.goal === hub.title || s.goal.startsWith(hub.title + "：") || s.goal.startsWith(hub.title + ":"),
    );
    records.push({
      id,
      title: hub.title,
      vault: index.vault,
      hubPath: hub.path,
      sessionId: matching.length === 1 ? matching[0].id : undefined,
    });
  }
  for (const lesson of lessons) {
    if (!/学习课题|研究课题/.test(lesson.goal) || records.some((t) => t.id === lesson.id || t.sessionId === lesson.id)) {
      continue;
    }
    records.push({ id: lesson.id, title: lesson.goal.split(/[：:]/)[0], sessionId: lesson.id });
  }
  return records.map((r): LearningTopic => {
    const lesson = lessons.find((s) => s.id === r.sessionId);
    const hub = r.vault === index.vault && r.hubPath ? notes.get(r.hubPath) : undefined;
    const hubManaged = Boolean(hub && hasTopicTag(hub));
    const removed = new Set(r.removedDocumentIds);
    const isAvailable = (id: string) => available.has(id) && !removed.has(id);
    const stages = (r.stages || [])
      .map((s) => ({ ...s, documentIds: s.documentIds.filter(isAvailable) }))
      .filter((s) => s.documentIds.length);
    const ids = unique([
      ...(r.documentIds || []),
      ...stages.flatMap((s) => s.documentIds),
      ...(hub?.urls || []).flatMap((u) => [...(lookup.get(canonical(u)) || [])]),
      ...(lesson?.origin ? [lesson.origin.documentId] : []),
    ]).filter(isAvailable);
    return {
      id: r.id,
      title: r.title,
      goal: r.goal || lesson?.goal || r.title,
      sessionId: lesson?.id,
      vault: hub ? index.vault : "",
      ...(hub ? { hubPath: hub.path } : {}),
      ...(hubManaged ? { hubManaged: true } : {}),
      terms: unique([
        ...(r.terms || []),
        ...(hub?.aliases || []),
        ...(hub?.tags || []).filter((t) => t !== "学习课题" && t !== "learning-topic"),
      ]),
      documentIds: ids,
      notePaths: hub ? unique([hub.path, ...hub.links.filter((p) => notes.has(p))]) : [],
      stages,
      connections: (r.connections || []).filter(
        (c) => ids.includes(c.fromDocumentId) && ids.includes(c.toDocumentId),
      ),
    };
  });
}
const caches = new Map<string, { key: string; pending: Promise<LearningTopic[]> }>();
export async function listLearningTopics(dir: string) {
  const root = path.resolve(dir, "data");
  const key = (
    await Promise.all(
      ["learning-topics", "obsidian/index.json", "reading/documents", "study-sessions"].map(async (name) => {
        try {
          const s = await stat(path.join(root, name), { bigint: true });
          return [s.ino, s.mtimeNs, s.size].join("-");
        } catch (e) {
          if (missing(e)) return "empty";
          throw e;
        }
      }),
    )
  ).join("|");
  const old = caches.get(root);
  if (old?.key === key) return old.pending;
  const pending = build(dir);
  caches.set(root, { key, pending });
  try {
    return await pending;
  } catch (e) {
    if (caches.get(root)?.pending === pending) caches.delete(root);
    throw e;
  }
}

function safeTopicSlug(title: string): string {
  const ascii = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  if (/^[a-z0-9][a-z0-9-]{1,35}$/.test(ascii)) return ascii;
  return (
    "topic-" +
    createHash("sha256")
      .update(`${title}\n${randomUUID()}`)
      .digest("hex")
      .slice(0, 12)
  );
}

async function writeTopicDefinition(dir: string, record: TopicDefinition): Promise<void> {
  const folder = topicDirectory(dir);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const temp = path.join(folder, `${randomUUID()}.tmp`);
  try {
    await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    await rename(temp, topicFile(dir, record.id));
  } finally {
    await rm(temp, { force: true });
  }
  caches.delete(path.resolve(dir, "data"));
}

function cleanText(value: unknown, field: string): string {
  if (typeof value !== "string") throw new TopicError(400, `${field}必须是文本。`);
  return value.trim();
}

function cleanTitle(value: unknown, field: string): string {
  const title = cleanText(value, field);
  if (!title) throw new TopicError(400, `${field}不能为空。`);
  if (title.length > 120) throw new TopicError(400, `${field}不能超过 120 个字符。`);
  return title;
}

function cleanStrings(values: unknown, field: string): string[] {
  if (!Array.isArray(values)) throw new TopicError(400, `${field}必须是列表。`);
  return unique(values.map((value) => cleanText(value, field)).filter(Boolean));
}

function uniqueEntries<T>(entries: T[]): T[] {
  return [...new Map(entries.map((entry) => [JSON.stringify(entry), entry])).values()];
}

function cleanStages(stages: TopicStage[]): TopicStage[] {
  if (!Array.isArray(stages)) throw new TopicError(400, "阶段必须是列表。");
  return stages.map((stage) => ({
    title: cleanTitle(stage?.title, "阶段名称"),
    documentIds: cleanStrings(stage.documentIds, "阶段文档 ID"),
  }));
}

function cleanConnections(connections: TopicConnection[]): TopicConnection[] {
  if (!Array.isArray(connections)) throw new TopicError(400, "连线必须是列表。");
  const cleaned = connections.map((connection) => {
    const fromDocumentId = cleanText(connection?.fromDocumentId, "连线起点文档 ID");
    const toDocumentId = cleanText(connection?.toDocumentId, "连线终点文档 ID");
    const label = cleanText(connection?.label, "连线标签");
    if (!fromDocumentId || !toDocumentId || !label) {
      throw new TopicError(400, "连线起点、终点和标签不能为空。");
    }
    return {
      fromDocumentId,
      toDocumentId,
      label,
      reason: cleanText(connection.reason ?? "", "连线说明"),
      quote: cleanText(connection.quote ?? "", "连线引用"),
      url: cleanText(connection.url ?? "", "连线链接"),
    };
  });
  return uniqueEntries(cleaned);
}

function validateTopicId(topicId: string) {
  if (typeof topicId !== "string" || !/^[\w-]+$/.test(topicId)) {
    throw new TopicError(400, "无效的学习课题 ID。");
  }
}

async function findTopic(dir: string, id: string) {
  return (await listLearningTopics(dir)).find((topic) => topic.id === id);
}

async function deriveTopicDefinition(dir: string, id: string): Promise<TopicDefinition | undefined> {
  const topic = await findTopic(dir, id);
  if (!topic) return undefined;
  return {
    id,
    title: topic.title,
    goal: topic.goal,
    ...(topic.sessionId ? { sessionId: topic.sessionId } : {}),
    ...(topic.vault ? { vault: topic.vault } : {}),
    ...(topic.hubPath ? { hubPath: topic.hubPath } : { terms: topic.terms }),
    documentIds: topic.documentIds,
  };
}

function updateTopicDocuments(record: TopicDefinition, input: TopicUpdateInput) {
  const replacement = input.documentIds === undefined ? undefined : cleanStrings(input.documentIds, "文档 ID");
  const additions = input.addDocumentIds === undefined ? [] : cleanStrings(input.addDocumentIds, "追加文档 ID");
  const removals = new Set(
    input.removeDocumentIds === undefined ? [] : cleanStrings(input.removeDocumentIds, "移除文档 ID"),
  );
  const replacementStages = input.stages === undefined ? undefined : cleanStages(input.stages);
  let stages = replacementStages ?? record.stages ?? [];
  if (removals.size) {
    stages = stages.map((stage) => ({
      ...stage,
      documentIds: stage.documentIds.filter((id) => !removals.has(id)),
    }));
  }
  if (replacementStages || removals.size) {
    stages = uniqueEntries(stages.filter((stage) => stage.documentIds.length));
    record.stages = stages;
  }
  if (replacement || additions.length || replacementStages || removals.size) {
    record.documentIds = unique([
      ...(replacement ?? record.documentIds ?? []),
      ...additions,
      ...stages.flatMap((stage) => stage.documentIds),
    ]).filter((id) => !removals.has(id));
    const readded = new Set([
      ...(replacement ?? []),
      ...additions,
      ...(replacementStages ? stages.flatMap((stage) => stage.documentIds) : []),
    ]);
    // Live Hub citations and lesson origins can still include a document the user removed.
    const removed = unique([...(record.removedDocumentIds ?? []).filter((id) => !readded.has(id)), ...removals]);
    if (removed.length) record.removedDocumentIds = removed;
    else delete record.removedDocumentIds;
  }
  if (input.connections !== undefined) record.connections = cleanConnections(input.connections);
  if (removals.size && record.connections) {
    record.connections = record.connections.filter((connection) =>
      !removals.has(connection.fromDocumentId) && !removals.has(connection.toDocumentId),
    );
  }
}

export async function createLearningTopic(
  dir: string,
  input: TopicCreateInput,
): Promise<LearningTopic> {
  const title = cleanTitle(input?.title, "领域名称");
  const record: TopicDefinition = {
    id: safeTopicSlug(title),
    title,
    goal: (input.goal === undefined ? "" : cleanText(input.goal, "学习目标")) || title,
    ...(input.terms === undefined ? {} : { terms: cleanStrings(input.terms, "关键词") }),
  };
  const { documentIds, stages, connections } = input;
  updateTopicDocuments(record, { documentIds, stages, connections });
  return withVaultLock(dir, async () => {
    const existingIds = new Set((await listLearningTopics(dir)).map((topic) => topic.id));
    while (existingIds.has(record.id)) {
      record.id = `topic-${createHash("sha256").update(`${record.id}\n${randomUUID()}`).digest("hex").slice(0, 12)}`;
    }
    await writeTopicDefinition(dir, record);
    const created = await findTopic(dir, record.id);
    if (!created) throw new Error("创建学习领域失败。");
    return created;
  });
}

export async function attachDocumentsToLearningTopic(
  dir: string,
  topicId: string,
  documentIds: readonly string[],
  stageTitle?: string,
): Promise<LearningTopic | null> {
  const cleanTopicId = topicId.trim();
  if (!cleanTopicId || !/^[\w-]+$/.test(cleanTopicId)) return null;
  const cleanDocIds = unique(documentIds.map((id) => id.trim()).filter(Boolean));
  const cleanStage = stageTitle === undefined ? "" : stageTitle.trim();
  if (cleanStage) cleanTitle(cleanStage, "学习阶段名称");
  return withVaultLock(dir, async () => {
    const stored = await readTopicDefinition(dir, cleanTopicId);
    const record = stored ?? (await deriveTopicDefinition(dir, cleanTopicId));
    if (!record) return null;
    let changed = !stored;
    if (cleanDocIds.length > 0) {
      updateTopicDocuments(record, { addDocumentIds: cleanDocIds });
      changed = true;
      if (cleanStage) {
        const nextStages = (record.stages ?? []).map((stage) => ({
          title: stage.title,
          documentIds: [...stage.documentIds],
        }));
        const existingStage = nextStages.find((stage) => stage.title === cleanStage);
        if (existingStage) {
          for (const docId of cleanDocIds) {
            if (!existingStage.documentIds.includes(docId)) {
              existingStage.documentIds.push(docId);
            }
          }
        } else {
          nextStages.push({ title: cleanStage, documentIds: [...cleanDocIds] });
        }
        record.stages = nextStages;
      }
    }
    if (changed) {
      await writeTopicDefinition(dir, record);
    }
    return (await findTopic(dir, cleanTopicId)) ?? null;
  });
}

export async function attachDocumentToLearningTopic(
  dir: string,
  topicId: string,
  documentId: string,
): Promise<LearningTopic | null> {
  const cleanDocId = documentId.trim();
  if (!cleanDocId) return null;
  return attachDocumentsToLearningTopic(dir, topicId, [cleanDocId]);
}

export async function updateLearningTopic(
  dir: string,
  topicId: string,
  input: TopicUpdateInput,
): Promise<LearningTopic> {
  validateTopicId(topicId);
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TopicError(400, "无效的学习课题更新。");
  return withVaultLock(dir, async () => {
    const record = (await readTopicDefinition(dir, topicId)) ?? (await deriveTopicDefinition(dir, topicId));
    if (!record) throw new TopicError(404, topicNotFound);
    if (input.title !== undefined) record.title = cleanTitle(input.title, "领域名称");
    if (input.goal !== undefined) record.goal = cleanText(input.goal, "学习目标");
    if (input.terms !== undefined) record.terms = cleanStrings(input.terms, "关键词");
    if (input.sessionId !== undefined) {
      const sessionId = input.sessionId === null ? "" : cleanText(input.sessionId, "会话 ID");
      if (sessionId) record.sessionId = sessionId;
      else delete record.sessionId;
    }
    updateTopicDocuments(record, input);
    await writeTopicDefinition(dir, record);
    const updated = await findTopic(dir, topicId);
    if (!updated) throw new TopicError(404, topicNotFound);
    return updated;
  });
}

export async function deleteLearningTopic(
  dir: string,
  topicId: string,
): Promise<{ deleted: true; id: string }> {
  validateTopicId(topicId);
  return withVaultLock(dir, async () => {
    const existing = await findTopic(dir, topicId);
    if (!existing) throw new TopicError(404, topicNotFound);
    if (existing.hubManaged) {
      throw new TopicError(409, "该课题来自 Obsidian 笔记标签，请先在 Obsidian 移除「学习课题」标签。");
    }
    const sessions = await listSessions(dir);
    if (sessions.some((session) => isLessonDerivedTopic(session, topicId))) {
      throw new TopicError(409, "该课题由课程会话自动生成，无法直接删除。");
    }
    try {
      await rm(topicFile(dir, topicId));
    } catch (error) {
      if (!missing(error)) throw error;
      throw new TopicError(404, topicNotFound);
    }
    caches.delete(path.resolve(dir, "data"));
    return { deleted: true, id: topicId };
  });
}

export async function attachSessionToLearningTopic(
  dir: string,
  topicId: string,
  sessionId: string,
): Promise<LearningTopic | null> {
  const cleanedSessionId = cleanText(sessionId, "会话 ID");
  if (!cleanedSessionId) throw new TopicError(400, "会话 ID 不能为空。");
  try {
    return await updateLearningTopic(dir, topicId, { sessionId: cleanedSessionId });
  } catch (error) {
    if (error instanceof TopicError && error.status === 404) return null;
    throw error;
  }
}
