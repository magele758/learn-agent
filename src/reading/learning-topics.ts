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
  terms: string[];
  documentIds: string[];
  notePaths: string[];
  stages: TopicStage[];
  connections: TopicConnection[];
}
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
const unique = <T>(values: T[]) => [...new Set(values)];
function canonical(raw: string) {
  const url = URL.parse(raw);
  return url ? url.origin + url.pathname.replace(/\/+$/, "") : "";
}
async function definitions(dir: string): Promise<TopicDefinition[]> {
  const folder = path.join(dir, "data", "learning-topics");
  let names: string[];
  try {
    names = await readdir(folder);
  } catch (e) {
    if (missing(e)) return [];
    throw e;
  }
  return Promise.all(
    names
      .filter((s) => /^[\w-]+\.json$/.test(s))
      .sort()
      .map(async (name) => {
        const record = JSON.parse(await readFile(path.join(folder, name), "utf8")) as TopicDefinition;
        if (name !== record.id + ".json" || !record.title) throw new Error("学习课题记录无效。");
        return record;
      }),
  );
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
  const folder = path.join(dir, "data", "learning-topics");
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
  for (const hub of index.notes.filter((n) =>
    n.tags.some((t) => ["学习课题", "learning-topic"].includes(t.toLowerCase())),
  )) {
    if (records.some((r) => r.vault === index.vault && r.hubPath === hub.path)) continue;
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
    const id =
      "topic-" +
      createHash("sha256")
        .update(JSON.stringify([index.vault, hub.path]))
        .digest("hex")
        .slice(0, 20);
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
    if (records.some((t) => t.sessionId === lesson.id) || !/学习课题|研究课题/.test(lesson.goal)) continue;
    records.push({ id: lesson.id, title: lesson.goal.split(/[：:]/)[0], sessionId: lesson.id });
  }
  return records.map((r): LearningTopic => {
    const lesson = lessons.find((s) => s.id === r.sessionId);
    const hub = r.vault === index.vault && r.hubPath ? notes.get(r.hubPath) : undefined;
    const stages = (r.stages || [])
      .map((s) => ({ ...s, documentIds: s.documentIds.filter((id) => available.has(id)) }))
      .filter((s) => s.documentIds.length);
    const ids = unique([
      ...(r.documentIds || []),
      ...stages.flatMap((s) => s.documentIds),
      ...(hub?.urls || []).flatMap((u) => [...(lookup.get(canonical(u)) || [])]),
      ...(lesson?.origin ? [lesson.origin.documentId] : []),
    ]).filter((id) => available.has(id));
    return {
      id: r.id,
      title: r.title,
      goal: r.goal || lesson?.goal || r.title,
      sessionId: lesson?.id,
      vault: hub ? index.vault : "",
      ...(hub ? { hubPath: hub.path } : {}),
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
  const folder = path.join(dir, "data", "learning-topics");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const target = path.join(folder, `${record.id}.json`);
  const temp = path.join(folder, `${randomUUID()}.tmp`);
  try {
    await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true });
  }
  caches.delete(path.resolve(dir, "data"));
}

export async function createLearningTopic(
  dir: string,
  input: TopicCreateInput,
): Promise<LearningTopic> {
  const title = input.title.trim();
  if (!title) throw new Error("领域名称不能为空。");
  if (title.length > 120) throw new Error("领域名称不能超过 120 个字符。");
  const existing = await listLearningTopics(dir);
  const existingIds = new Set(existing.map((t) => t.id));
  let id = safeTopicSlug(title);
  while (existingIds.has(id)) {
    id = `topic-${createHash("sha256").update(`${id}\n${randomUUID()}`).digest("hex").slice(0, 12)}`;
  }
  const record: TopicDefinition = {
    id,
    title,
    goal: input.goal?.trim() || title,
    ...(input.documentIds?.length ? { documentIds: unique(input.documentIds.filter(Boolean)) } : {}),
    ...(input.terms?.length ? { terms: unique(input.terms.map((t) => t.trim()).filter(Boolean)) } : {}),
  };
  await writeTopicDefinition(dir, record);
  const topics = await listLearningTopics(dir);
  const created = topics.find((t) => t.id === id);
  if (!created) throw new Error("创建学习领域失败。");
  return created;
}

export async function attachDocumentToLearningTopic(
  dir: string,
  topicId: string,
  documentId: string,
): Promise<LearningTopic | null> {
  const cleanTopicId = topicId.trim();
  const cleanDocId = documentId.trim();
  if (!cleanTopicId || !/^[\w-]+$/.test(cleanTopicId) || !cleanDocId) return null;
  return withVaultLock(dir, async () => {
    const allDefs = await definitions(dir);
    const existingDef = allDefs.find((d) => d.id === cleanTopicId);
    if (existingDef) {
      const nextIds = unique([...(existingDef.documentIds || []), cleanDocId]);
      if (nextIds.length !== (existingDef.documentIds || []).length) {
        await writeTopicDefinition(dir, { ...existingDef, documentIds: nextIds });
      }
    } else {
      const topics = await listLearningTopics(dir);
      const derived = topics.find((t) => t.id === cleanTopicId);
      if (!derived) return null;
      await writeTopicDefinition(dir, {
        id: derived.id,
        title: derived.title,
        goal: derived.goal,
        ...(derived.sessionId ? { sessionId: derived.sessionId } : {}),
        ...(derived.vault ? { vault: derived.vault } : {}),
        ...(derived.hubPath ? { hubPath: derived.hubPath } : {}),
        ...(!derived.hubPath && derived.terms.length ? { terms: derived.terms } : {}),
        documentIds: unique([...derived.documentIds, cleanDocId]),
      });
    }
    const refreshed = await listLearningTopics(dir);
    return refreshed.find((t) => t.id === cleanTopicId) ?? null;
  });
}

export async function updateLearningTopic(
  _dir: string,
  _topicId: string,
  _input: TopicUpdateInput,
): Promise<LearningTopic> {
  throw new TopicError(501, "updateLearningTopic stub");
}

export async function deleteLearningTopic(
  _dir: string,
  _topicId: string,
): Promise<{ deleted: true; id: string }> {
  throw new TopicError(501, "deleteLearningTopic stub");
}

export async function attachSessionToLearningTopic(
  _dir: string,
  _topicId: string,
  _sessionId: string,
): Promise<LearningTopic | null> {
  return null;
}
