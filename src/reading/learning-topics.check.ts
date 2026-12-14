import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { saveSession } from "../session/lesson-store.ts";
import { documentPath } from "./import-pdf.ts";
import {
  attachDocumentsToLearningTopic,
  attachSessionToLearningTopic,
  createLearningTopic,
  deleteLearningTopic,
  listLearningTopics,
  purgeScopedTopicHubs,
  TopicError,
  type TopicConnection,
  updateLearningTopic,
} from "./learning-topics.ts";
import type { WebReadingDocument } from "./types.ts";

const dir = await mkdtemp(path.join(os.tmpdir(), "learning-topics-"));
const topicFile = (id: string) => path.join(dir, "data", "learning-topics", `${id}.json`);
const readTopic = async (id: string) => JSON.parse(await readFile(topicFile(id), "utf8"));
const sourceUrl = (id: string) => `https://example.test/${id}`;
const [intro, primer, method, advanced] = ["doc-intro", "doc-primer", "doc-method", "doc-advanced"];
const [firstSession, secondSession] = ["lesson-one", "lesson-two"];
const hubPath = "Courses/Ocean.md";
const vault = "Fixture vault";
const indexFile = path.join(dir, "data", "obsidian", "index.json");
const topicNotFound = "找不到这个学习课题。";

function topicError(status: number, message?: string) {
  return (error: unknown) =>
    error instanceof TopicError && error.status === status && (message === undefined || error.message === message);
}

function connection(fromDocumentId: string, toDocumentId: string, label: string): TopicConnection {
  return { fromDocumentId, toDocumentId, label, reason: "Read in sequence", quote: "Evidence", url: sourceUrl(intro) };
}

async function saveLesson(id: string, goal: string, documentId?: string) {
  await saveSession(dir, {
    id,
    mode: "lesson",
    goal,
    ...(documentId ? { origin: { documentId, page: 1 } } : {}),
    revision: 0,
    transcript: [],
    requests: {},
    pending: null,
    lesson: null,
    practice: null,
  });
}

async function writeFixtures() {
  await mkdir(path.dirname(documentPath(dir, intro)), { recursive: true });
  for (const id of [intro, primer, method, advanced]) {
    const url = sourceUrl(id);
    const doc: WebReadingDocument = {
      id,
      kind: "web",
      title: id,
      sourceUrl: url,
      importedAt: "2026-01-01T00:00:00.000Z",
      pages: [{ page: 1, text: id, title: id, url, path: [], order: 0, blocks: [] }],
    };
    await writeFile(documentPath(dir, id), JSON.stringify(doc));
  }

  for (const id of [firstSession, secondSession]) {
    await saveLesson(id, `Study ${id}`);
  }

  await mkdir(path.dirname(indexFile), { recursive: true });
  await writeFile(indexFile, JSON.stringify({
    vault,
    notes: [{
      path: hubPath,
      title: "Ocean course",
      tags: ["学习课题"],
      aliases: ["oceanography"],
      links: [],
      urls: [sourceUrl(advanced) + "?ref=obsidian"],
    }],
  }));
}

try {
  await writeFixtures();
  const [hub] = await listLearningTopics(dir);
  assert.equal(hub.hubPath, hubPath);
  assert.deepEqual(hub.documentIds, [advanced]);
  assert.deepEqual(hub.notePaths, [hubPath]);

  const introToPrimer = connection(intro, primer, "Prerequisite");
  const created = await createLearningTopic(dir, {
    title: "  Ocean research  ",
    goal: "  Compare the sources  ",
    terms: [" currents ", "currents", "", "  ", "temperature"],
    documentIds: [` ${intro} `, intro, ""],
    stages: [
      { title: " Foundations ", documentIds: [intro, ` ${primer} `, primer, " "] },
      { title: "Foundations", documentIds: [intro, primer] },
      { title: "Empty", documentIds: ["", " "] },
    ],
    connections: [connection(` ${intro} `, ` ${primer} `, " Prerequisite "), introToPrimer],
  });
  assert.match(created.id, /^[\w-]+$/);
  assert.equal(created.title, "Ocean research");
  assert.equal(created.goal, "Compare the sources");
  assert.deepEqual(created.terms, ["currents", "temperature"]);
  assert.deepEqual(created.documentIds, [intro, primer]);
  assert.deepEqual(created.stages, [{ title: "Foundations", documentIds: [intro, primer] }]);
  assert.deepEqual(created.connections, [introToPrimer]);
  const saved = await readTopic(created.id);
  assert.deepEqual(saved.documentIds, [intro, primer]);
  assert.deepEqual(saved.terms, created.terms);
  assert.deepEqual(saved.stages, created.stages);
  assert.deepEqual(saved.connections, created.connections);

  const updated = await updateLearningTopic(dir, created.id, {
    title: "  Ocean methods  ",
    goal: "  Compare the methods  ",
    terms: [" methods ", "methods", ""],
    addDocumentIds: [intro, advanced, ` ${advanced} `, ""],
    stages: [
      { title: " Review ", documentIds: [primer] },
      { title: "Analysis", documentIds: [method, primer, method] },
    ],
    connections: [
      introToPrimer,
      connection(primer, method, "Apply"),
      connection(advanced, method, "Compare"),
    ],
    sessionId: firstSession,
  });
  assert.equal(updated.id, created.id);
  assert.equal(updated.title, "Ocean methods");
  assert.equal(updated.goal, "Compare the methods");
  assert.deepEqual(updated.terms, ["methods"]);
  assert.deepEqual(updated.documentIds, [intro, primer, advanced, method]);
  assert.deepEqual(updated.stages, [
    { title: "Review", documentIds: [primer] },
    { title: "Analysis", documentIds: [method, primer] },
  ]);
  assert.deepEqual(updated.connections.map(({ label }) => label), ["Prerequisite", "Apply", "Compare"]);
  assert.equal(updated.sessionId, firstSession);

  const removed = await updateLearningTopic(dir, created.id, { removeDocumentIds: [` ${primer} `, primer] });
  assert.deepEqual(removed.documentIds, [intro, advanced, method]);
  assert.deepEqual(removed.stages, [{ title: "Analysis", documentIds: [method] }]);
  assert.deepEqual(removed.connections, [connection(advanced, method, "Compare")]);
  const savedAfterRemove = await readTopic(created.id);
  assert.deepEqual(savedAfterRemove.documentIds, removed.documentIds);
  assert.deepEqual(savedAfterRemove.stages, removed.stages);
  assert.deepEqual(savedAfterRemove.connections, removed.connections);
  assert.equal(removed.sessionId, firstSession);

  const overwritten = await updateLearningTopic(dir, created.id, {
    documentIds: [intro, intro],
    stages: [{ title: "Build", documentIds: [advanced] }],
    connections: [],
    sessionId: null,
  });
  assert.deepEqual(overwritten.documentIds, [intro, advanced]);
  assert.deepEqual(overwritten.stages, [{ title: "Build", documentIds: [advanced] }]);
  assert.deepEqual(overwritten.connections, []);
  assert.equal(overwritten.sessionId, undefined);
  assert.equal((await readTopic(created.id)).sessionId, undefined);

  const attached = await attachSessionToLearningTopic(dir, created.id, secondSession);
  assert.equal(attached?.sessionId, secondSession);
  assert.equal((await readTopic(created.id)).sessionId, secondSession);
  assert.equal((await updateLearningTopic(dir, created.id, { sessionId: "  " })).sessionId, undefined);
  assert.equal((await readTopic(created.id)).sessionId, undefined);
  await updateLearningTopic(dir, created.id, { sessionId: "future-lesson" });
  assert.equal((await readTopic(created.id)).sessionId, "future-lesson");
  assert.equal(await attachSessionToLearningTopic(dir, "missing-topic", firstSession), null);

  await Promise.all([
    attachDocumentsToLearningTopic(dir, created.id, [primer], "并发阶段"),
    attachDocumentsToLearningTopic(dir, created.id, [method], "并发阶段"),
  ]);
  const current = (await listLearningTopics(dir)).find((topic) => topic.id === created.id);
  assert.deepEqual(new Set(current?.documentIds), new Set([intro, advanced, primer, method]));
  const concurrentStage = current?.stages.find((stage) => stage.title === "并发阶段");
  assert.deepEqual(new Set(concurrentStage?.documentIds), new Set([primer, method]));
  assert.deepEqual(await deleteLearningTopic(dir, created.id), { deleted: true, id: created.id });
  await assert.rejects(readTopic(created.id), { code: "ENOENT" });
  assert.ok(!(await listLearningTopics(dir)).some((topic) => topic.id === created.id));
  await assert.rejects(deleteLearningTopic(dir, created.id), topicError(404, topicNotFound));
  await assert.rejects(updateLearningTopic(dir, "missing-topic", {}), topicError(404, topicNotFound));

  await assert.rejects(deleteLearningTopic(dir, hub.id), topicError(
    409,
    "该课题来自 Obsidian 笔记标签，请先在 Obsidian 移除「学习课题」标签。",
  ));
  const boundHub = await attachSessionToLearningTopic(dir, hub.id, firstSession);
  assert.equal(boundHub?.id, hub.id);
  assert.equal(boundHub?.hubPath, hubPath);
  assert.equal(boundHub?.vault, vault);
  assert.equal(boundHub?.sessionId, firstSession);
  assert.deepEqual(boundHub?.notePaths, [hubPath]);
  assert.deepEqual(boundHub?.terms, ["oceanography"]);
  assert.equal((await readTopic(hub.id)).sessionId, firstSession);
  await assert.rejects(deleteLearningTopic(dir, hub.id), topicError(
    409,
    "该课题来自 Obsidian 笔记标签，请先在 Obsidian 移除「学习课题」标签。",
  ));
  assert.equal((await listLearningTopics(dir)).length, 1);

  const editedHub = await updateLearningTopic(dir, hub.id, { title: "Field study", terms: ["currents"] });
  assert.equal(editedHub.id, hub.id);
  assert.equal(editedHub.title, "Field study");
  assert.equal(editedHub.hubPath, hubPath);
  assert.deepEqual(editedHub.notePaths, [hubPath]);
  assert.deepEqual(editedHub.documentIds, [advanced]);
  assert.deepEqual(editedHub.terms, ["currents", "oceanography"]);
  assert.equal((await listLearningTopics(dir)).length, 1);

  for (const title of ["  ", "a".repeat(121)]) {
    await assert.rejects(createLearningTopic(dir, { title }), topicError(400));
    await assert.rejects(updateLearningTopic(dir, hub.id, { title }), topicError(400));
    const stages = [{ title, documentIds: [intro] }];
    await assert.rejects(createLearningTopic(dir, { title: "Invalid stage", stages }), topicError(400));
    await assert.rejects(updateLearningTopic(dir, hub.id, { stages }), topicError(400));
  }
  for (const invalidId of ["", "../outside", "two/parts", "with spaces"]) {
    await assert.rejects(updateLearningTopic(dir, invalidId, {}), topicError(400));
    await assert.rejects(deleteLearningTopic(dir, invalidId), topicError(400));
    await assert.rejects(attachSessionToLearningTopic(dir, invalidId, firstSession), topicError(400));
  }
  await assert.rejects(attachSessionToLearningTopic(dir, hub.id, "  "), topicError(400));
  for (const invalid of [connection(" ", primer, "Label"), connection(intro, " ", "Label"), connection(intro, primer, " ")]) {
    const connections = [invalid];
    await assert.rejects(createLearningTopic(dir, { title: "Invalid connection", connections }), topicError(400));
    await assert.rejects(updateLearningTopic(dir, hub.id, { connections }), topicError(400));
  }
  assert.deepEqual(await listLearningTopics(dir), [editedHub]);

  const withoutCitation = await updateLearningTopic(dir, hub.id, { removeDocumentIds: [advanced] });
  assert.deepEqual(withoutCitation.documentIds, []);
  assert.deepEqual(withoutCitation.notePaths, [hubPath]);
  assert.deepEqual((await listLearningTopics(dir))[0].documentIds, []);
  assert.deepEqual((await updateLearningTopic(dir, hub.id, { addDocumentIds: [advanced] })).documentIds, [advanced]);

  const originalIndex = await readFile(indexFile, "utf8");
  await writeFile(indexFile, JSON.stringify({ vault, notes: [] }));
  await purgeScopedTopicHubs(dir, vault, () => false);
  const [unscoped] = await listLearningTopics(dir);
  assert.equal(unscoped.id, hub.id);
  assert.equal(unscoped.hubPath, undefined);
  assert.equal(unscoped.vault, "");
  assert.deepEqual(unscoped.notePaths, []);
  assert.deepEqual(unscoped.terms, ["currents"]);
  assert.deepEqual(unscoped.documentIds, [advanced]);
  assert.equal((await readTopic(hub.id)).hubPath, undefined);
  await writeFile(indexFile, originalIndex);
  assert.deepEqual(await listLearningTopics(dir), [editedHub]);

  const maxTitle = "a".repeat(120);
  const sameTitleCreates = await Promise.all([
    createLearningTopic(dir, { title: maxTitle }),
    createLearningTopic(dir, { title: maxTitle, stages: [{ title: maxTitle, documentIds: [intro] }] }),
  ]);
  assert.notEqual(sameTitleCreates[0].id, sameTitleCreates[1].id);
  assert.equal(sameTitleCreates[0].title, maxTitle);
  assert.equal(sameTitleCreates[0].goal, maxTitle);
  assert.equal(sameTitleCreates[1].stages[0].title, maxTitle);
  assert.deepEqual((await readTopic(sameTitleCreates[1].id)).documentIds, [intro]);
  assert.equal((await listLearningTopics(dir)).length, 3);

  const derivedId = "derived-lesson";
  await saveLesson(derivedId, "学习课题：Reading sources", primer);
  const derived = (await listLearningTopics(dir)).find((topic) => topic.id === derivedId);
  assert.equal(derived?.sessionId, derivedId);
  assert.deepEqual(derived?.documentIds, [primer]);
  const withoutOrigin = await updateLearningTopic(dir, derivedId, { removeDocumentIds: [primer] });
  assert.deepEqual(withoutOrigin.documentIds, []);
  assert.equal(withoutOrigin.sessionId, derivedId);
  assert.equal((await attachSessionToLearningTopic(dir, derivedId, secondSession))?.sessionId, secondSession);
  const cleared = await updateLearningTopic(dir, derivedId, { sessionId: null });
  assert.equal(cleared.sessionId, undefined);
  assert.deepEqual((await listLearningTopics(dir)).filter((topic) => topic.id === derivedId), [cleared]);
  await assert.rejects(
    deleteLearningTopic(dir, derivedId),
    topicError(409, "该课题由课程会话自动生成，无法直接删除。"),
  );

  // Removing the learning-topic tag in Obsidian (note still in index) must clear hubManaged and allow deletion
  const untaggedIndex = JSON.parse(originalIndex);
  untaggedIndex.notes[0].tags = ["oceanography"];
  await writeFile(indexFile, JSON.stringify(untaggedIndex));
  const afterUntag = (await listLearningTopics(dir)).find((topic) => topic.id === hub.id);
  assert.ok(afterUntag, "local override topic remains listed until deleted");
  assert.equal(afterUntag.hubManaged, undefined, "untagged Obsidian note must not remain hubManaged");
  assert.deepEqual(await deleteLearningTopic(dir, hub.id), { deleted: true, id: hub.id });
  assert.ok(!(await listLearningTopics(dir)).some((topic) => topic.id === hub.id));
} finally {
  await rm(dir, { recursive: true, force: true });
}

console.log("ok");
