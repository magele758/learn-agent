import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { clipPlainText, loadClip } from "../reading/clips.ts";
import { loadDocument } from "../reading/import-pdf.ts";
import { attachSessionToLearningTopic, listLearningTopics, type LearningTopic } from "../reading/learning-topics.ts";
import { renderMarkdownHtml } from "../reading/markdown-api.ts";
import type { PdfReadingDocument, ReadingDocument, ReadingPage } from "../reading/types.ts";
import { classifyCalibration, retrievePriorContext } from "../graph/prior-context.ts";
import { commitStudyBatch, type StudyBatch, type StudyOperation } from "../graph/study-write.ts";
import { loadGraph } from "../graph/store.ts";
import type { Graph, Proposition, PropositionSource } from "../graph/types.ts";
import { askModel, requireText } from "./lesson-model.ts";
import { listSessions, loadSession, saveSession, sessionFile, withSessions } from "./lesson-store.ts";
import {
  StudyError,
  type Confidence,
  type DraftNode,
  type LessonRecord,
  type LessonState,
  type PlanView,
  type PracticeProblem,
  type PracticeResultBody,
  type StudyAction,
  type StudyListItem,
  type StudyOptions,
  type StudyRequest,
  type StudySession,
  type Verdict,
  type ViewKind,
} from "./lesson-types.ts";

const CONFIDENCE: readonly Confidence[] = ["low", "medium", "high"];
const SAFE_HINT_FALLBACK = "先从题目里的关键条件出发，想一想背后的原因。";
const CHAPTER_EXCERPT_LIMIT = 14000;

export async function startStudy(dir: string, request: StudyRequest, options?: StudyOptions): Promise<View> {
  return withSessions(dir, async () => {
    if (request.mode === "practice") return project(dir, await startPractice(dir, request, options));
    return project(dir, await startLesson(dir, request, options));
  });
}

export async function readStudy(dir: string, id: string): Promise<View> {
  return withSessions(dir, async () => {
    const session = await loadSession(dir, id);
    await flushPending(dir, session);
    return project(dir, session);
  });
}

export async function actStudy(dir: string, id: string, action: StudyAction, options?: StudyOptions): Promise<View> {
  return withSessions(dir, async () => {
    const session = await loadSession(dir, id);
    await applyAction(dir, session, action, options);
    return project(dir, session);
  });
}

export async function listStudy(dir: string): Promise<StudyListItem[]> {
  return withSessions(dir, async () => {
    const sessions = await listSessions(dir);
    return sessions.map((session) => {
      const kind = kindOf(session);
      return {
        id: session.id,
        mode: session.mode,
        title: listTitle(session),
        kind,
        updatedAt: session.updatedAt,
        completed: kind === "lesson-end" || kind === "practice-end",
      };
    });
  });
}

export type View = Awaited<ReturnType<typeof project>>;

async function startLesson(
  dir: string,
  request: Extract<StudyRequest, { mode: "lesson" }>,
  options: StudyOptions | undefined,
): Promise<StudySession> {
  const goal = request.goal.trim();
  if (!goal) throw new StudyError(400, "回答是空的");
  let topic: LearningTopic | undefined;
  if (request.topicId !== undefined) {
    if (typeof request.topicId !== "string" || !/^[\w-]+$/.test(request.topicId)) {
      throw new StudyError(400, "无效的学习课题。");
    }
    topic = (await listLearningTopics(dir)).find(({ id }) => id === request.topicId);
    if (!topic) throw new StudyError(404, "找不到这个学习课题。");
  }
  const graph = await loadGraph(dir);
  const target = request.targetId ? requireProposition(graph.propositions, request.targetId) : undefined;
  const session = blankSession("lesson", goal, request.origin, request.targetId, topic?.id);
  if (request.origin?.documentId.startsWith("web-")) {
    if (!/^web-[a-zA-Z0-9_-]+$/.test(request.origin.documentId)) throw new StudyError(400, "无效的章节来源。");
    const doc = await loadDocument(dir, request.origin.documentId).catch(() => null);
    const chapter = doc?.kind === "web" && doc.pages.find((p) => p.page === request.origin?.page);
    if (!chapter || !doc) throw new StudyError(404, "资料库里找不到这一章。");
    const excerpt = chapter.text.length <= 14000 ? chapter.text : chapter.text.slice(0, 9500) + "\n[…]\n" + chapter.text.slice(-4500);
    session.chapter = { title: chapter.title, book: doc.title, excerpt };
  } else if (request.origin?.documentId.startsWith("md-")) {
    if (!/^md-[a-zA-Z0-9_-]+$/.test(request.origin.documentId)) throw new StudyError(400, "无效的文档来源。");
    const doc = await loadDocument(dir, request.origin.documentId).catch(() => null);
    const page = doc?.kind === "markdown" && doc.pages.find((p) => p.page === request.origin?.page);
    if (!page || !doc) throw new StudyError(404, "资料库里找不到这份 Markdown 文档。");
    const excerpt = page.text.length <= 14000 ? page.text : page.text.slice(0, 9500) + "\n[…]\n" + page.text.slice(-4500);
    session.chapter = { title: doc.title, book: doc.title, excerpt };
  } else if (request.origin?.documentId.startsWith("clip-")) {
    if (!/^clip-[a-f0-9]{24}$/.test(request.origin.documentId)) throw new StudyError(400, "无效的剪藏来源。");
    const clip = await loadClip(dir, request.origin.documentId).catch(() => null);
    if (!clip) throw new StudyError(404, "资料库里找不到这条剪藏。");
    const text = clipPlainText(clip);
    const excerpt = text.length <= 14000 ? text : text.slice(0, 9500) + "\n[…]\n" + text.slice(-4500);
    session.chapter = { title: clip.title, book: clip.title, excerpt };
  } else if (request.origin?.documentId.startsWith("doc-")) {
    const { documentId, page = 1 } = request.origin;
    if (!/^doc-[a-zA-Z0-9_-]+$/.test(documentId)) throw new StudyError(400, "无效的 PDF 文档来源。");
    if (!Number.isInteger(page) || page < 1) throw new StudyError(400, "无效的 PDF 页码。");
    const doc = await loadDocument(dir, documentId).catch(() => null);
    if (!doc || doc.kind === "web" || doc.kind === "markdown") throw new StudyError(404, "资料库里找不到这份 PDF 文档。");
    if (!doc.pages.some((item) => item.page === page)) throw new StudyError(404, "资料库里找不到这一页。");
    const nearbyPages = doc.pages.filter((item) => Math.abs(item.page - page) <= 1).sort((a, b) => a.page - b.page);
    session.origin = { ...request.origin, page };
    session.chapter = {
      title: `第 ${page} 页`,
      book: doc.title,
      excerpt: fitExcerpt(pdfExcerptParts(doc, nearbyPages), CHAPTER_EXCERPT_LIMIT, "\n\n"),
    };
  } else if (topic && !request.origin) {
    session.chapter = await topicChapter(dir, topic);
  }
  const prior = priorForLesson(graph, session);
  const asked = await askModel("probe-question", {
    goal, targetText: target?.text ?? null, chapter: session.chapter,
    knownPrerequisites: prior.items.length ? prior.items : undefined,
  }, options);
  session.lesson = blankLesson(requireText(asked, "prompt"));
  if (prior.items.length) session.lesson.priorContext = prior.items;
  session.transcript.push(tutor(session.lesson.prompt));
  await saveSession(dir, session);
  if (topic && !(await attachSessionToLearningTopic(dir, topic.id, session.id))) {
    // The topic can be deleted while the tutor prepares the first question.
    await rm(sessionFile(dir, session.id), { force: true });
    throw new StudyError(404, "找不到这个学习课题。");
  }
  return session;
}

async function topicChapter(dir: string, topic: LearningTopic): Promise<NonNullable<StudySession["chapter"]>> {
  const stageByDocument = new Map<string, string>();
  for (const stage of topic.stages) {
    for (const id of stage.documentIds) {
      if (!stageByDocument.has(id)) stageByDocument.set(id, stage.title);
    }
  }
  const documentIds = [...new Set([...stageByDocument.keys(), ...topic.documentIds])].filter((id) => /^[\w-]+$/.test(id));
  const documents = (await Promise.all(documentIds.map((id) => loadDocument(dir, id).catch(() => null))))
    .filter((doc) => doc !== null);
  const documentTitles = new Map(documents.map((doc) => [doc.id, doc.title]));
  const connections = topic.connections.map((connection) => {
    const from = documentTitles.get(connection.fromDocumentId) ?? connection.fromDocumentId;
    const to = documentTitles.get(connection.toDocumentId) ?? connection.toDocumentId;
    return `${from} → ${to}（${connection.label}）${connection.reason ? `：${connection.reason}` : ""}`;
  });
  const suffix = connections.length ? `\n\n资料关系：\n${fitExcerpt(connections, 1000)}` : "";
  const contentBudget = CHAPTER_EXCERPT_LIMIT - suffix.length;
  const overview = fitExcerpt([
    `课题目标：${topic.goal}`,
    topic.terms.length ? `关键词：${topic.terms.join("、")}` : "",
  ], documents.length ? 2000 : contentBudget, "\n");
  const chapter = { title: topic.title, book: topic.title };
  if (!documents.length) return { ...chapter, excerpt: overview + suffix };

  const prefix = `${overview}\n\n资料摘录：\n`;
  const available = contentBudget - prefix.length;
  // Each entry needs at least one character and one line break between entries.
  const included = documents.slice(0, Math.floor((available + 1) / 2));
  const budget = Math.floor((available + 1) / included.length) - 1;
  const excerpts = included.map((doc) => topicDocumentExcerpt(doc, stageByDocument.get(doc.id), budget));
  return { ...chapter, excerpt: prefix + excerpts.join("\n") + suffix };
}

function topicDocumentExcerpt(doc: ReadingDocument, stage: string | undefined, budget: number): string {
  let kind: string;
  let contents: string[];
  if (doc.kind === "web") {
    kind = "网页";
    contents = [...doc.pages].sort((a, b) => a.order - b.order).slice(0, 2)
      .map((page) => `${page.title}：${page.text}`);
  } else if (doc.kind === "markdown") {
    kind = "Markdown";
    contents = [doc.markdown];
  } else {
    kind = "PDF";
    const firstPage = doc.pages.find(({ page }) => page === 1) ?? doc.pages[0];
    contents = pdfExcerptParts(doc, firstPage ? [firstPage] : []);
  }
  const metadataBudget = budget - Math.floor(budget / 3);
  const title = `${doc.title}（${kind}）`.slice(0, metadataBudget);
  const metadata = fitExcerpt([
    doc.sourceUrl ? `来源：${doc.sourceUrl}` : "",
    stage ? `阶段：${stage}` : "",
  ], metadataBudget - title.length - 1);
  const header = metadata ? `${title}\n${metadata}` : title;
  const excerpt = fitExcerpt(contents, budget - header.length - 1);
  return excerpt ? `${header}\n${excerpt}` : header;
}

function pdfExcerptParts(doc: PdfReadingDocument, pages: ReadingPage[]): string[] {
  return [
    doc.summary ? `摘要：${doc.summary}` : "",
    ...pages.map(({ page, text }) => `第 ${page} 页：${text}`),
  ];
}

function fitExcerpt(parts: string[], budget: number, separator = "\n"): string {
  if (budget <= 0) return "";
  const nonempty = parts.filter(Boolean);
  let remaining = budget - separator.length * Math.max(0, nonempty.length - 1);
  if (remaining < nonempty.length) return nonempty[0]?.slice(0, budget) ?? "";
  const lengths = nonempty.map((part) => part.length).sort((a, b) => a - b);
  // Keep short fields whole and give their unused space to the longer excerpts.
  for (const [index, length] of lengths.entries()) {
    const share = Math.floor(remaining / (lengths.length - index));
    if (length > share) return nonempty.map((part) => part.slice(0, share)).join(separator);
    remaining -= length;
  }
  return nonempty.join(separator);
}

async function startPractice(
  dir: string,
  request: Extract<StudyRequest, { mode: "practice" }>,
  options: StudyOptions | undefined,
): Promise<StudySession> {
  if (!Array.isArray(request.propositionIds) || request.propositionIds.length === 0) {
    throw new StudyError(400, "还没有可练的命题");
  }
  const graph = await loadGraph(dir);
  for (const id of request.propositionIds) requireProposition(graph.propositions, id);
  const session = blankSession("practice", "", request.origin);
  session.practice = {
    phase: "problem",
    propositionIds: [...request.propositionIds],
    usedIds: [],
    askedPrompts: [],
    problem: null,
    result: null,
  };
  await publishProblem(dir, session, graph.propositions, options);
  await saveSession(dir, session);
  return session;
}

async function applyAction(
  dir: string,
  session: StudySession,
  action: StudyAction,
  options: StudyOptions | undefined,
): Promise<void> {
  if (!action || typeof action.requestId !== "string" || action.requestId.trim() === "") {
    throw new StudyError(400, "缺少 requestId");
  }
  if (typeof action.revision !== "number") throw new StudyError(400, "缺少 revision");
  const fingerprint = actionFingerprint(action);
  if (session.pending) {
    if (session.pending.requestId === action.requestId && session.pending.fingerprint !== fingerprint) {
      throw new StudyError(409, "同一个请求不能改内容");
    }
    if (session.pending.requestId === action.requestId) {
      await flushPending(dir, session);
      return;
    }
    await flushPending(dir, session);
  }
  const seen = session.requests[action.requestId];
  if (seen !== undefined) {
    if (seen !== fingerprint) throw new StudyError(409, "同一个请求不能改内容");
    return;
  }
  if (action.revision !== session.revision) throw new StudyError(409, "页面已经旧了");
  if (session.mode === "practice") await actPractice(dir, session, action, options);
  else await actLesson(dir, session, action, options);
}

async function actLesson(
  dir: string,
  session: StudySession,
  action: StudyAction,
  options: StudyOptions | undefined,
): Promise<void> {
  const lesson = requireLesson(session);
  if (action.type === "answer") {
    if (lesson.phase !== "probe" && lesson.phase !== "predict" && lesson.phase !== "check" && lesson.phase !== "repair") {
      throw new StudyError(409, "现在不能回答");
    }
    requirePrompt(action, lesson.promptId);
    const answer = requireAnswer(action.answer);
    if (lesson.phase === "probe") await answerProbe(dir, session, answer, action, options);
    else if (lesson.phase === "predict") await answerPredict(dir, session, answer, action, options);
    else await answerCheck(dir, session, answer, action, options);
    return;
  }
  if (action.type === "continue" || action.type === "revise") {
    if (lesson.phase !== "plan") throw new StudyError(409, "现在不能改计划");
    if (action.type === "continue") await continuePlan(dir, session, action, options);
    else await revisePlan(dir, session, action, options);
    return;
  }
  if (action.type === "split-step") {
    if ((lesson.phase !== "predict" && lesson.phase !== "check" && lesson.phase !== "repair") || !lesson.currentId) {
      throw new StudyError(409, "现在不能拆分步骤");
    }
    requirePrompt(action, lesson.promptId);
    await splitStep(dir, session, lesson, nodeById(lesson, lesson.currentId), action, options);
    return;
  }
  if (action.type === "save-claims") {
    if (lesson.phase !== "lesson-end") throw new StudyError(409, "现在不能收成");
    await saveClaims(dir, session, action);
    return;
  }
  throw new StudyError(409, "现在不能这么做");
}

async function answerProbe(
  dir: string,
  session: StudySession,
  answer: string,
  action: StudyAction,
  options: StudyOptions | undefined,
): Promise<void> {
  const lesson = requireLesson(session);
  const confidence = readConfidence(action.confidence);
  const probe = { question: lesson.prompt, answer, thinking: action.thinking ?? "", confidence };
  const judged = await askModel("judge-probe", { goal: session.goal, chapter: session.chapter, ...probe }, options);
  const verdict = readVerdict(judged.verdict);
  const reason = requireText(judged, "reason");
  session.transcript.push(learner(answer));
  const graph = await loadGraph(dir);
  const prior = priorForLesson(graph, session);
  lesson.priorContext = prior.items.length ? prior.items : undefined;
  const knownPrerequisites = lesson.priorContext;
  if (verdict === "unclear") {
    const next = await askModel("probe-question", {
      goal: session.goal, chapter: session.chapter, again: true, probe, reason, knownPrerequisites,
    }, options);
    lesson.promptId = newId("prompt");
    lesson.prompt = requireText(next, "prompt");
    session.transcript.push(tutor(lesson.prompt));
    accept(session, action);
    await saveSession(dir, session);
    return;
  }
  const planned = await askModel(
    "make-plan",
    { goal: session.goal, chapter: session.chapter, probe, verdict, reason, targetId: session.targetId ?? null,
      targetText: graph.propositions.find((item) => item.id === session.targetId)?.text, knownPrerequisites },
    options,
  );
  const allowedExistingIds = new Set(prior.allowedExistingIds);
  if (session.targetId) allowedExistingIds.add(session.targetId);
  const draft = readPlan(planned, graph, allowedExistingIds, session.targetId, session.goal);
  installPlan(lesson, draft, prior.reusedStableIds, session.targetId, graph);
  lesson.phase = "plan";
  lesson.records.push({
    kind: "probe",
    propositionId: draft.goalNodeId,
    question: lesson.prompt,
    answer,
    ...(action.thinking?.trim() ? { thinking: action.thinking.trim() } : {}),
    ...(confidence ? { confidence } : {}),
    verdict,
    reason,
    written: false,
  });
  if (verdict === "held") addHeld(lesson, draft.goalNodeId);
  lesson.currentId = nextTeachId(lesson);
  session.transcript.push(tutor(draft.changeReason));
  if (session.targetId) {
    await commitExistingProbe(dir, session, action, graph);
    return;
  }
  accept(session, action);
  await saveSession(dir, session);
}

async function commitExistingProbe(
  dir: string,
  session: StudySession,
  action: StudyAction,
  graph: { propositions: Proposition[] },
): Promise<void> {
  const lesson = requireLesson(session);
  const record = lesson.records.find((item) => item.kind === "probe" && !item.written && graphHas(graph.propositions, item.propositionId));
  if (!record || record.kind !== "probe") {
    accept(session, action);
    await saveSession(dir, session);
    return;
  }
  const batch = oneBatch(session.id, [
    {
      kind: "probe",
      propositionId: record.propositionId,
      question: record.question,
      answer: record.answer,
      ...(record.thinking ? { thinking: record.thinking } : {}),
      ...(record.confidence ? { confidence: record.confidence } : {}),
      verdict: record.verdict,
      reason: record.reason,
    },
  ]);
  session.pending = { requestId: action.requestId, fingerprint: actionFingerprint(action), batch };
  await saveSession(dir, session);
  await flushPending(dir, session);
}

async function continuePlan(
  dir: string,
  session: StudySession,
  action: StudyAction,
  options: StudyOptions | undefined,
): Promise<void> {
  const lesson = requireLesson(session);
  if (lesson.proposed) {
    lesson.proposed = null;
    session.transcript.push(tutor("保持原来的计划。"));
  }
  const current = nextTeachId(lesson);
  if (!current) {
    lesson.phase = "lesson-end";
    lesson.currentId = lesson.goalNodeId;
    lesson.prompt = "";
    accept(session, action);
    await saveSession(dir, session);
    return;
  }
  await openPrediction(session, lesson, nodeById(lesson, current), options);
  accept(session, action);
  await saveSession(dir, session);
}

async function openPrediction(
  session: StudySession,
  lesson: LessonState,
  node: DraftNode,
  options: StudyOptions | undefined,
): Promise<void> {
  const asked = await askModel("predict-question", { goal: session.goal, label: node.label, claim: node.text }, options);
  lesson.currentId = node.id;
  lesson.phase = "predict";
  lesson.promptId = newId("prompt");
  lesson.prompt = requireText(asked, "prompt");
  lesson.explanation = "";
  session.transcript.push(tutor(lesson.prompt));
}

async function revisePlan(
  dir: string,
  session: StudySession,
  action: StudyAction,
  options: StudyOptions | undefined,
): Promise<void> {
  const lesson = requireLesson(session);
  const text = action.text?.trim() ?? "";
  if (!text) throw new StudyError(400, "回答是空的");
  const proposed = lesson.proposed;
  if (proposed && text !== "确认") throw new StudyError(400, "先确认，或继续保持原来的计划");
  if (!proposed && text.startsWith("已会 ")) {
    const id = text.slice("已会 ".length).trim();
    nodeById(lesson, id);
    addHeld(lesson, id);
    lesson.currentId = nextTeachId(lesson);
    session.transcript.push(learner(text), tutor(`先把「${nodeById(lesson, id).label}」记成已会。`));
    accept(session, action);
    await saveSession(dir, session);
    return;
  }
  const graph = await loadGraph(dir);
  const prior = priorForLesson(graph, session);
  lesson.priorContext = prior.items.length ? prior.items : undefined;
  const graphIds = new Set(graph.propositions.map((item) => item.id));
  const allowedExistingIds = new Set([
    ...prior.allowedExistingIds,
    ...(lesson.reusedIds ?? []).filter((id) => graphIds.has(id)),
    ...lesson.nodes.map((node) => node.id).filter((id) => graphIds.has(id)),
    ...(proposed ? proposed.nodes.map((node) => node.id).filter((id) => graphIds.has(id)) : []),
  ]);
  if (session.targetId) allowedExistingIds.add(session.targetId);
  if (proposed) {
    validatePlan(proposed.nodes, proposed.goalNodeId, graphIds, allowedExistingIds);
    assertAcyclicWithGraph(proposed.nodes, graph);
    remapUnwrittenProbeRecords(lesson, proposed.nodes, proposed.goalNodeId, session.targetId);
    installPlan(lesson, proposed, prior.reusedStableIds, session.targetId, graph);
    lesson.proposed = null;
    lesson.currentId = nextTeachId(lesson);
    session.transcript.push(learner(text), tutor(lesson.changeReason));
    accept(session, action);
    await saveSession(dir, session);
    return;
  }
  const revised = await askModel(
    "revise-plan",
    {
      goal: session.goal,
      text,
      targetId: session.targetId ?? null,
      nodes: lesson.nodes,
      chapter: session.chapter,
      knownPrerequisites: lesson.priorContext,
    },
    options,
  );
  const draft = readPlan(revised, graph, allowedExistingIds, session.targetId, session.goal, lesson.nodes);
  const dropped = lesson.heldIds.filter((id) => !draft.nodes.some((node) => node.id === id));
  session.transcript.push(learner(text));
  if (dropped.length > 0) {
    lesson.proposed = draft;
    const labels = dropped.map((id) => lesson.nodes.find((node) => node.id === id)?.label ?? id);
    session.transcript.push(tutor(`你刚才说已经会「${labels.join("、")}」。确定要把它改掉吗？回复「确认」，或继续保持。`));
    accept(session, action);
    await saveSession(dir, session);
    return;
  }
  remapUnwrittenProbeRecords(lesson, draft.nodes, draft.goalNodeId, session.targetId);
  installPlan(lesson, draft, prior.reusedStableIds, session.targetId, graph);
  lesson.currentId = nextTeachId(lesson);
  session.transcript.push(tutor(draft.changeReason));
  accept(session, action);
  await saveSession(dir, session);
}

async function splitStep(
  dir: string,
  session: StudySession,
  lesson: LessonState,
  node: DraftNode,
  action: StudyAction,
  options: StudyOptions | undefined,
): Promise<void> {
  const requestedReason = action.text?.trim();
  const reason = requestedReason || "这一步跨度太大，请拆出前置小步";
  const split = await askModel("split-step", {
    goal: session.goal,
    chapter: session.chapter,
    currentNode: node,
    prerequisites: node.prerequisiteIds.map((id) => nodeById(lesson, id)),
    reason,
  }, options);
  const graph = await loadGraph(dir);
  const { nodes, first, changeReason } = readSplit(split, lesson, node, graph);
  lesson.nodes = nodes;
  lesson.planVersion += 1;
  lesson.changeReason = changeReason;
  if (requestedReason) session.transcript.push(learner(requestedReason));
  session.transcript.push(tutor(changeReason));
  await openPrediction(session, lesson, first, options);
  accept(session, action);
  await saveSession(dir, session);
}

function readSplit(record: Record<string, unknown>, lesson: LessonState, current: DraftNode, graph: Graph) {
  try {
    const graphIds = new Set(graph.propositions.map((item) => item.id));
    const changeReason = requireText(record, "changeReason");
    if (!Array.isArray(record.subNodes) || record.subNodes.length < 1 || record.subNodes.length > 2) {
      throw new StudyError(503, "计划不成立");
    }
    const currentPrereqs = [...new Set(current.prerequisiteIds)];
    const existingIds = new Set(lesson.nodes.map((node) => node.id));
    const usedIds = new Set([...existingIds, ...graphIds]);
    const subNodes: DraftNode[] = [];
    for (const value of record.subNodes as unknown[]) {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new StudyError(503, "计划不成立");
      const entry = value as Record<string, unknown>;
      const id = requireText(entry, "id");
      if (!/^draft-\S+$/.test(id) || usedIds.has(id)) throw new StudyError(503, "计划不成立");
      usedIds.add(id);
      const previous = subNodes.at(-1);
      const allowed = previous ? [previous.id] : currentPrereqs;
      const supplied = entry.prerequisiteIds;
      const prerequisites = supplied === undefined ? allowed : readPrerequisiteIds(supplied);
      if (prerequisites.some((item) => !allowed.includes(item)) || new Set(prerequisites).size !== prerequisites.length) {
        throw new StudyError(503, "计划不成立");
      }
      subNodes.push({
        id,
        label: requireText(entry, "label"),
        text: requireText(entry, "text"),
        prerequisiteIds: previous ? allowed : prerequisites,
      });
    }
    const first = subNodes[0];
    const replacement = {
      ...current,
      prerequisiteIds: [
        ...currentPrereqs.filter((id) => !first.prerequisiteIds.includes(id)),
        subNodes[subNodes.length - 1].id,
      ],
    };
    const nodes = lesson.nodes.flatMap((node) => node.id === current.id ? [...subNodes, replacement] : [node]);
    validatePlan(nodes, lesson.goalNodeId, graphIds, existingIds);
    assertAcyclicWithGraph(nodes, graph);
    return { nodes, first, changeReason };
  } catch (error) {
    if (error instanceof StudyError) throw new StudyError(503, "计划不成立");
    throw error;
  }
}

async function answerPredict(
  dir: string,
  session: StudySession,
  answer: string,
  action: StudyAction,
  options: StudyOptions | undefined,
): Promise<void> {
  const lesson = requireLesson(session);
  const node = nodeById(lesson, lesson.currentId ?? "");
  const explained = await askModel(
    "explain-check",
    { goal: session.goal, chapter: session.chapter, label: node.label, claim: node.text, question: lesson.prompt, answer,
      thinking: action.thinking?.trim() || undefined, confidence: readConfidence(action.confidence) },
    options,
  );
  lesson.explanation = requireText(explained, "explanation");
  lesson.prompt = requireText(explained, "checkPrompt");
  lesson.promptId = newId("prompt");
  lesson.phase = "check";
  session.transcript.push(learner(answer), tutor(lesson.explanation), tutor(lesson.prompt));
  accept(session, action);
  await saveSession(dir, session);
}

async function answerCheck(
  dir: string,
  session: StudySession,
  answer: string,
  action: StudyAction,
  options: StudyOptions | undefined,
): Promise<void> {
  const lesson = requireLesson(session);
  const current = lesson.currentId;
  if (!current) throw new StudyError(503, "没有当前这一步");
  const node = nodeById(lesson, current);
  const prerequisites = node.prerequisiteIds.map((id) => nodeById(lesson, id));
  const confidence = readConfidence(action.confidence);
  const thinking = action.thinking?.trim() || undefined;
  const graph = await loadGraph(dir);
  const stepIds = graph.reasoning.map((step) => step.id);
  const graded = await askModel(
    "grade-check",
    { goal: session.goal, prompt: lesson.prompt, answer, thinking,
      confidence, nodeId: current, label: node.label, claim: node.text, prerequisites,
      steps: graph.reasoning.map((step) => ({ id: step.id, propositionId: step.propositionId })) },
    options,
  );
  if (typeof graded.passed !== "boolean") throw new StudyError(503, "模型没有给出有效判定");
  const passed = graded.passed;
  const calibration = classifyCalibration(passed, confidence);
  const reason = requireText(graded, "reason");
  const sanitized = sanitizeGradeCheck({
    hint: graded.hint,
    earliestStepId: graded.earliestStepId,
    propositionText: node.text,
    explanation: lesson.explanation,
    stepIds,
  });
  if (sanitized.hint) lesson.gradeHint = sanitized.hint;
  else delete lesson.gradeHint;
  if (sanitized.earliestStepId) lesson.earliestStepId = sanitized.earliestStepId;
  else delete lesson.earliestStepId;
  session.transcript.push(learner(answer));
  if (!passed) {
    const missing = keepPrerequisiteId(graded.missingPrerequisiteId, node.prerequisiteIds);
    if (missing) {
      lesson.blockedStepId = current;
      lesson.heldIds = lesson.heldIds.filter((id) => id !== missing);
      lesson.checkedIds = lesson.checkedIds.filter((id) => id !== missing);
      if (lesson.reusedIds?.includes(missing)) {
        const remainingReused = lesson.reusedIds.filter((id) => id !== missing);
        lesson.reusedIds = remainingReused.length ? remainingReused : undefined;
      }
      lesson.currentId = missing;
      lesson.phase = "repair";
      const prerequisite = nodeById(lesson, missing);
      const repair = await askModel("repair-question", { label: prerequisite.label, claim: prerequisite.text,
        question: lesson.prompt, answer, reason, thinking, confidence, calibration }, options);
      lesson.explanation = typeof repair.explanation === "string" ? repair.explanation.trim() : "";
      lesson.prompt = requireText(repair, "prompt");
      lesson.promptId = newId("prompt");
      session.transcript.push(tutor(lesson.prompt));
      accept(session, action);
      await saveSession(dir, session);
      return;
    }
    const retry = await askModel("retry-check", {
      label: node.label, claim: node.text, question: lesson.prompt, answer, reason, thinking, confidence, calibration,
    }, options);
    lesson.phase = "check";
    lesson.prompt = requireText(retry, "checkPrompt");
    lesson.promptId = newId("prompt");
    session.transcript.push(tutor(lesson.prompt));
    accept(session, action);
    await saveSession(dir, session);
    return;
  }
  const prerequisiteIds = node.prerequisiteIds.filter((id) => lesson.checkedIds.includes(id) || lesson.heldIds.includes(id));
  lesson.records.push({
    kind: "checked-step",
    propositionId: current,
    prerequisiteIds,
    because: lesson.explanation || reason,
    checkAnswer: answer,
    checkReason: reason,
    thinking,
    confidence,
    calibration,
    ...(lesson.gradeHint ? { hint: lesson.gradeHint } : {}),
    ...(lesson.earliestStepId ? { earliestStepId: lesson.earliestStepId } : {}),
    written: false,
  });
  if (!lesson.checkedIds.includes(current)) lesson.checkedIds.push(current);
  const blocked = lesson.blockedStepId;
  const resumed = blocked ? nodeById(lesson, blocked) : undefined;
  // A split inside a repair can add several checks before the original prerequisite is cleared.
  if (resumed?.prerequisiteIds.includes(current)) {
    lesson.blockedStepId = null;
    lesson.currentId = blocked;
    lesson.phase = "check";
    const again = await askModel("recheck-question", { label: resumed.label, claim: resumed.text, repaired: node.text }, options);
    lesson.explanation = requireText(again, "explanation");
    lesson.prompt = requireText(again, "checkPrompt");
    lesson.promptId = newId("prompt");
    session.transcript.push(tutor(lesson.explanation), tutor(lesson.prompt));
    accept(session, action);
    await saveSession(dir, session);
    return;
  }
  const upcoming = nextTeachId(lesson);
  if (!upcoming) {
    lesson.phase = "lesson-end";
    lesson.currentId = lesson.goalNodeId;
    lesson.prompt = "";
    session.transcript.push(tutor("这一课的检查过了。"));
    accept(session, action);
    await saveSession(dir, session);
    return;
  }
  await openPrediction(session, lesson, nodeById(lesson, upcoming), options);
  accept(session, action);
  await saveSession(dir, session);
}

async function saveClaims(dir: string, session: StudySession, action: StudyAction): Promise<void> {
  const lesson = requireLesson(session);
  const operations: StudyOperation[] = [];
  const idMap = new Map<string, string>();
  const graph = await loadGraph(dir);
  for (const node of topo(lesson.nodes)) {
    if (graphHas(graph.propositions, node.id)) {
      idMap.set(node.id, node.id);
      continue;
    }
    const id = newId("prop");
    idMap.set(node.id, id);
    operations.push({ kind: "claim", id, text: node.text });
  }
  for (const record of lesson.records) {
    if (record.written) continue;
    const fallbackGoalId = idMap.get(lesson.goalNodeId) ?? lesson.goalNodeId;
    const propositionId =
      idMap.get(record.propositionId) ??
      (record.propositionId === session.targetId && graphHas(graph.propositions, record.propositionId)
        ? record.propositionId
        : fallbackGoalId);
    if (record.kind === "probe") {
      operations.push({
        kind: "probe",
        propositionId,
        question: record.question,
        answer: record.answer,
        ...(record.thinking ? { thinking: record.thinking } : {}),
        ...(record.confidence ? { confidence: record.confidence } : {}),
        verdict: record.verdict,
        reason: record.reason,
      });
    } else {
      operations.push({
        kind: "checked-step",
        propositionId,
        prerequisiteIds: record.prerequisiteIds.map((id) => idMap.get(id) ?? id),
        because: record.because,
        checkAnswer: record.checkAnswer,
        checkReason: record.checkReason,
        ...(record.thinking ? { thinking: record.thinking } : {}),
        ...(record.confidence ? { confidence: record.confidence } : {}),
        ...(record.calibration ? { calibration: record.calibration } : {}),
      });
    }
  }
  if (operations.length === 0) throw new StudyError(400, "这堂课没有要收成的命题");
  const batch = oneBatch(session.id, operations);
  session.pending = {
    requestId: action.requestId,
    fingerprint: actionFingerprint(action),
    batch,
    saveClaims: true,
  };
  await saveSession(dir, session);
  await flushPending(dir, session);
}

async function actPractice(
  dir: string,
  session: StudySession,
  action: StudyAction,
  options: StudyOptions | undefined,
): Promise<void> {
  const practice = requirePractice(session);
  if (action.type === "hint") {
    const problem = practice.problem;
    if (practice.phase !== "problem" || !problem) throw new StudyError(409, "现在不能提示");
    requirePrompt(action, problem.promptId);
    await adaptPracticeHint(dir, session, problem, action, options);
    if (problem.hint) problem.hintShown = true;
    accept(session, action);
    await saveSession(dir, session);
    return;
  }
  if (action.type === "abandon") {
    if (practice.phase !== "problem") throw new StudyError(409, "现在不能放弃");
    practice.phase = "practice-end";
    practice.problem = null;
    practice.result = null;
    accept(session, action);
    await saveSession(dir, session);
    return;
  }
  if (action.type === "answer") {
    if (practice.phase !== "problem" || !practice.problem) throw new StudyError(409, "现在不能回答");
    requirePrompt(action, practice.problem.promptId);
    const answer = requireAnswer(action.answer);
    await settlePractice(dir, session, answer, action, options);
    return;
  }
  if (action.type === "next") {
    if (practice.phase !== "practice-result") throw new StudyError(409, "现在不能下一题");
    practice.result = null;
    const graph = await loadGraph(dir);
    const remaining = practice.propositionIds.filter((id) => !practice.usedIds.includes(id));
    if (remaining.length === 0) {
      practice.phase = "practice-end";
      practice.problem = null;
      accept(session, action);
      await saveSession(dir, session);
      return;
    }
    await publishProblem(dir, session, graph.propositions, options);
    accept(session, action);
    await saveSession(dir, session);
    return;
  }
  throw new StudyError(409, "现在不能这么做");
}

async function adaptPracticeHint(
  dir: string,
  session: StudySession,
  problem: PracticeProblem & { baseHint?: string },
  action: StudyAction,
  options: StudyOptions | undefined,
): Promise<void> {
  const answer = action.answer?.trim() || "";
  const thinking = action.thinking?.trim() || "";
  const graph = await loadGraph(dir);
  const propositionText = graph.propositions.find((item) => item.id === problem.propositionId)?.text ?? "";
  const secrets = practiceSecrets(propositionText, problem.solution, session.goal, problem.sources);
  const rawBase = problem.baseHint ?? problem.hint;
  const fallback = safeHintFallback(secrets);
  const safeBase = rawBase && !containsSecret(rawBase, secrets) ? rawBase : fallback;
  problem.baseHint = safeBase;
  if (!answer && !thinking) {
    problem.hint = safeBase;
    return;
  }
  const adapted = await askModel("practice-hint", {
    prompt: problem.prompt, rubric: problem.rubric, baseHint: safeBase, answer, thinking,
  }, options).catch(() => undefined);
  const hint = typeof adapted?.hint === "string" ? adapted.hint.trim() : "";
  problem.hint = hint && !containsSecret(hint, secrets) ? hint : safeBase;
}

async function settlePractice(
  dir: string,
  session: StudySession,
  answer: string,
  action: StudyAction,
  options: StudyOptions | undefined,
): Promise<void> {
  const practice = requirePractice(session);
  const problem = practice.problem;
  if (!problem) throw new StudyError(503, "题目丢了");
  const assisted = problem.hintShown;
  const thinking = action.thinking?.trim() || undefined;
  const confidence = readConfidence(action.confidence);
  let passed = false;
  let feedback = "";
  let reason = "";
  if (answer === "我想不起来") {
    passed = false;
    feedback = "这题先停在这里。";
    reason = "learner stopped";
  } else {
    const graded = await askModel(
      "grade-practice",
      { prompt: problem.prompt, solution: problem.solution, rubric: problem.rubric, answer, thinking, confidence },
      options,
    );
    if (typeof graded.passed !== "boolean") throw new StudyError(503, "模型没有给出有效判定");
    passed = graded.passed;
    feedback = requireText(graded, "feedback");
    reason = requireText(graded, "reason");
  }
  const calibration = classifyCalibration(passed, confidence);
  const result: PracticeResultBody = {
    promptId: problem.promptId,
    prompt: problem.prompt,
    answer,
    passed,
    assisted,
    feedback,
    solution: problem.solution,
    propositionId: problem.propositionId,
    thinking,
    confidence,
    calibration,
    sources: problem.sources,
  };
  const batch = oneBatch(session.id, [
    {
      kind: "practice",
      propositionId: problem.propositionId,
      prompt: problem.prompt,
      answer,
      passed,
      assisted,
      reason,
      thinking,
      confidence,
      calibration,
    },
  ]);
  session.pending = {
    requestId: action.requestId,
    fingerprint: actionFingerprint(action),
    batch,
    practiceResult: result,
  };
  await saveSession(dir, session);
  await flushPending(dir, session);
}

async function publishProblem(
  dir: string,
  session: StudySession,
  propositions: Proposition[],
  options: StudyOptions | undefined,
): Promise<void> {
  const practice = requirePractice(session);
  const propositionId = practice.propositionIds.find((id) => !practice.usedIds.includes(id));
  if (!propositionId) {
    practice.phase = "practice-end";
    practice.problem = null;
    return;
  }
  const proposition = requireProposition(propositions, propositionId);
  const sources = proposition.sources ?? [];
  const drafted = await askModel(
    "practice-problem",
    {
      propositionId,
      forbidden: [proposition.text, session.goal, ...sources.map((source) => source.quote)].filter((item) => item.trim() !== ""),
      avoid: practice.askedPrompts,
    },
    options,
  );
  const prompt = requireText(drafted, "prompt");
  const solution = requireText(drafted, "solution");
  const rubric = requireText(drafted, "rubric");
  const hint = requireText(drafted, "hint");
  const secrets = practiceSecrets(proposition.text, solution, session.goal, sources);
  if (drafted.propositionId !== propositionId) throw new StudyError(503, "题目没有落在选定的命题上");
  if (containsSecret(prompt, secrets) || containsSecret(hint, secrets)) {
    throw new StudyError(503, "题面包含主张或答案");
  }
  if (practice.askedPrompts.includes(prompt)) throw new StudyError(503, "这道题刚刚练过");
  const problem: PracticeProblem = {
    promptId: newId("prompt"),
    prompt,
    solution,
    rubric,
    propositionId,
    hint,
    hintShown: false,
    sources,
  };
  practice.problem = problem;
  practice.result = null;
  practice.phase = "problem";
  practice.usedIds.push(propositionId);
  practice.askedPrompts.push(prompt);
}

async function flushPending(dir: string, session: StudySession): Promise<void> {
  const pending = session.pending;
  if (!pending) return;
  let aliases: Record<string, string> = {};
  try {
    const committed = await commitStudyBatch(dir, pending.batch);
    aliases = committed.aliases;
  } catch (error) {
    if (error instanceof StudyError) throw error;
    const message = error instanceof Error ? error.message : "图没有写上";
    const clearPending = async (): Promise<void> => {
      session.pending = null;
      await saveSession(dir, session);
    };
    if (message.includes("missing proposition") || message.startsWith("annotation not found")) {
      await clearPending();
      throw new StudyError(404, "没有这条命题");
    }
    if (message.includes("conflict") || message.includes("dependency cycle")) {
      await clearPending();
      throw new StudyError(409, message);
    }
    if (
      message.includes("unexpected ") ||
      message.includes("is empty") ||
      message.includes("is invalid") ||
      message.includes("must be a boolean")
    ) {
      await clearPending();
      throw new StudyError(400, message);
    }
    throw new StudyError(503, message);
  }
  if (pending.practiceResult) {
    const practice = requirePractice(session);
    practice.result = pending.practiceResult;
    practice.phase = "practice-result";
    practice.problem = null;
  }
  if (pending.saveClaims) {
    const lesson = requireLesson(session);
    const claimed = new Map<string, string>();
    for (const operation of pending.batch.operations) {
      if (operation.kind === "claim") claimed.set(operation.text, aliases[operation.id] ?? operation.id);
    }
    for (const node of lesson.nodes) {
      const canonicalId = claimed.get(node.text);
      if (canonicalId) aliases[node.id] = canonicalId;
    }
    rewriteClaims(lesson, aliases);
  }
  markWritten(session, pending.batch);
  session.pending = null;
  session.requests[pending.requestId] = pending.fingerprint;
  session.revision += 1;
  await saveSession(dir, session);
}

function markWritten(session: StudySession, batch: StudyBatch): void {
  const lesson = session.lesson;
  if (!lesson) return;
  const wroteProbe = batch.operations.some((item) => item.kind === "probe");
  const wroteStep = batch.operations.some((item) => item.kind === "checked-step");
  if (!wroteProbe && !wroteStep && !batch.operations.some((item) => item.kind === "claim")) return;
  for (const record of lesson.records) {
    if (record.kind === "probe" && wroteProbe) record.written = true;
    if (record.kind === "checked-step" && (wroteStep || batch.operations.some((item) => item.kind === "claim"))) {
      record.written = true;
    }
  }
}

function rewriteClaims(lesson: LessonState, aliases: Record<string, string>): void {
  const mapId = (id: string): string => aliases[id] ?? id;
  lesson.nodes = lesson.nodes.map((node) => ({
    ...node,
    id: mapId(node.id),
    prerequisiteIds: node.prerequisiteIds.map(mapId),
  }));
  lesson.goalNodeId = mapId(lesson.goalNodeId);
  lesson.currentId = lesson.currentId ? mapId(lesson.currentId) : null;
  lesson.heldIds = lesson.heldIds.map(mapId);
  lesson.checkedIds = lesson.checkedIds.map(mapId);
  for (const record of lesson.records) {
    record.propositionId = mapId(record.propositionId);
    record.written = true;
    if (record.kind === "checked-step") record.prerequisiteIds = record.prerequisiteIds.map(mapId);
  }
}

async function project(dir: string, session: StudySession): Promise<Record<string, unknown>> {
  const head = {
    id: session.id,
    mode: session.mode,
    revision: session.revision,
    kind: kindOf(session) as ViewKind,
    ...(session.topicId ? { topicId: session.topicId } : {}),
  };
  if (session.mode === "practice") {
    if (head.kind === "practice-end") {
      const graph = await loadGraph(dir);
      const roundResults = graph.practice.filter((result) => result.sessionId === session.id)
        .map(({ propositionId, prompt, passed, assisted }) => ({ propositionId, prompt, passed, assisted: assisted === true }));
      return { ...head, roundResults };
    }
    const practice = requirePractice(session);
    const propositionText = practice.phase === "problem" && practice.problem?.hintShown
      ? (await loadGraph(dir)).propositions.find((item) => item.id === practice.problem?.propositionId)?.text ?? ""
      : "";
    return projectPractice(head, practice, session.goal, propositionText);
  }
  return projectLesson(dir, head, session);
}

function projectPractice(
  head: { id: string; mode: "lesson" | "practice"; revision: number; kind: ViewKind },
  practice: NonNullable<StudySession["practice"]>,
  goal: string,
  propositionText: string,
): Record<string, unknown> {
  if (practice.phase === "problem") {
    const problem = practice.problem;
    if (!problem) throw new StudyError(503, "题目丢了");
    const view: Record<string, unknown> = {
      ...head,
      kind: "problem",
      promptId: problem.promptId,
      prompt: problem.prompt,
    };
    if (problem.hintShown && problem.hint) {
      const secrets = practiceSecrets(propositionText, problem.solution, goal, problem.sources);
      const displayed = containsSecret(problem.hint, secrets) ? safeHintFallback(secrets) : problem.hint;
      if (displayed) view.hint = displayed;
    }
    return view;
  }
  const result = practice.result;
  if (!result) throw new StudyError(503, "结果丢了");
  return {
    ...head,
    kind: "practice-result",
    hasNextProblem: practice.propositionIds.some((id) => !practice.usedIds.includes(id)),
    promptId: result.promptId,
    prompt: result.prompt,
    answer: result.answer,
    passed: result.passed,
    assisted: result.assisted,
    feedback: result.feedback,
    solution: result.solution,
    propositionId: result.propositionId,
    ...(result.thinking ? { thinking: result.thinking } : {}),
    ...(result.confidence ? { confidence: result.confidence } : {}),
    ...(result.calibration ? { calibration: result.calibration } : {}),
    sources: result.sources,
  };
}

async function projectLesson(
  dir: string,
  head: { id: string; mode: "lesson" | "practice"; revision: number; kind: ViewKind },
  session: StudySession,
): Promise<Record<string, unknown>> {
  const lesson = requireLesson(session);
  const view: Record<string, unknown> = {
    ...head,
    kind: lesson.phase,
    goal: session.goal,
    transcript: session.transcript,
    ...(lesson.priorContext?.length ? { priorContext: lesson.priorContext } : {}),
    ...(session.chapter && session.origin ? { readingOrigin: { ...session.origin, chapterTitle: session.chapter.title } } : {}),
  };
  if (lesson.phase !== "probe") view.plan = planView(lesson);
  if (lesson.phase === "plan") view.requiresPlanConfirmation = Boolean(lesson.proposed);
  if (lesson.phase === "probe" || lesson.phase === "predict" || lesson.phase === "check" || lesson.phase === "repair") {
    view.promptId = lesson.promptId;
    view.prompt = lesson.prompt;
  }
  if (lesson.phase === "check" || lesson.phase === "repair") view.explanation = lesson.explanation;
  if (lesson.gradeHint) view.hint = lesson.gradeHint;
  if (lesson.earliestStepId) view.earliestStepId = lesson.earliestStepId;
  if (lesson.phase === "check" || lesson.phase === "repair" || lesson.phase === "lesson-end") {
    const stepId = lesson.phase === "lesson-end" ? lesson.goalNodeId : lesson.currentId;
    if (stepId) {
      const graph = await loadGraph(dir);
      let canonicalId: string | undefined = stepId;
      if (lesson.phase === "lesson-end") {
        // Older saved lessons retained their draft IDs even after all learning evidence was written.
        const recordsSaved = lesson.records.every((record) => record.written);
        const ids = new Set(graph.propositions.map((item) => item.id));
        const byText = new Map(graph.propositions.map((item) => [item.text.replace(/\s+/g, ""), item.id]));
        const originalToCanonical = new Map<string, string>();
        for (const node of lesson.nodes) {
          if (ids.has(node.id)) originalToCanonical.set(node.id, node.id);
          else if (recordsSaved) {
            const match = byText.get(node.text.replace(/\s+/g, ""));
            if (match) originalToCanonical.set(node.id, match);
          }
        }
        view.practicePropositionIds = [...new Set(originalToCanonical.values())];
        view.claimsSaved = recordsSaved && originalToCanonical.size === lesson.nodes.length;
        canonicalId = originalToCanonical.get(stepId);
      }
      const sources = graph.propositions.find((item) => item.id === canonicalId)?.sources;
      if (sources?.length) view.sources = sources;
    }
  }
  return view;
}

function planView(lesson: LessonState): PlanView {
  return {
    version: lesson.planVersion,
    goalNodeId: lesson.goalNodeId,
    currentNodeId: lesson.currentId,
    changeReason: lesson.changeReason,
    nodes: lesson.nodes.map((node) => ({
      id: node.id,
      label: node.label,
      prerequisiteIds: [...node.prerequisiteIds],
      state: nodeState(lesson, node.id),
      ...(lesson.reusedIds?.includes(node.id) ? { reused: true } : {}),
    })),
  };
}

function nodeState(lesson: LessonState, id: string): "held" | "pending" | "current" | "checked" {
  if (lesson.checkedIds.includes(id)) return "checked";
  if (id === lesson.currentId && (lesson.phase === "predict" || lesson.phase === "check" || lesson.phase === "repair")) {
    return "current";
  }
  if (lesson.heldIds.includes(id)) return "held";
  return "pending";
}

function kindOf(session: StudySession): ViewKind {
  if (session.mode === "practice") return session.practice?.phase ?? "problem";
  return session.lesson?.phase ?? "probe";
}

function listTitle(session: StudySession): string {
  if (session.mode === "practice") {
    return session.practice?.phase === "practice-end" ? "练习结束" : "进行中的练习";
  }
  return session.goal.slice(0, 40);
}

function blankSession(
  mode: "lesson" | "practice",
  goal: string,
  origin: StudyRequest["origin"],
  targetId?: string,
  topicId?: string,
): StudySession {
  return {
    id: newId("sess"),
    mode,
    revision: 1,
    goal,
    ...(origin ? { origin } : {}),
    ...(targetId ? { targetId } : {}),
    ...(topicId ? { topicId } : {}),
    transcript: [],
    requests: {},
    pending: null,
    lesson: null,
    practice: null,
  };
}

function blankLesson(prompt: string): LessonState {
  return {
    phase: "probe",
    promptId: newId("prompt"),
    prompt,
    explanation: "",
    changeReason: "",
    planVersion: 0,
    goalNodeId: "",
    currentId: null,
    nodes: [],
    heldIds: [],
    checkedIds: [],
    blockedStepId: null,
    proposed: null,
    records: [],
    sources: [],
  };
}

function readPlan(
  record: Record<string, unknown>,
  graph: Graph,
  allowedExistingIds: Set<string>,
  targetId: string | undefined,
  goal: string,
  previousNodes: DraftNode[] = [],
): NonNullable<LessonState["proposed"]> {
  const changeReason = requireText(record, "changeReason");
  const goalNodeId = requireText(record, "goalNodeId");
  if (!Array.isArray(record.nodes) || record.nodes.length === 0) throw new StudyError(503, "计划不成立");
  const graphIds = new Set(graph.propositions.map((item) => item.id));
  if (graphIds.has(goalNodeId) && !allowedExistingIds.has(goalNodeId)) throw new StudyError(503, "计划带进了无关命题");
  const fallbackTexts = new Map<string, string>();
  if (!targetId) fallbackTexts.set(goalNodeId, goal);
  for (const node of previousNodes) fallbackTexts.set(node.id, node.text);
  const nodes = record.nodes.map((item) => readNode(item, graph.propositions, fallbackTexts));
  if (targetId && !nodes.some((node) => node.id === targetId)) {
    const target = graph.propositions.find((item) => item.id === targetId);
    if (!target) throw new StudyError(404, "没有这条命题");
    nodes.push({
      id: target.id,
      label: target.text.slice(0, 18),
      text: target.text,
      prerequisiteIds: goalNodeId === target.id ? [] : [goalNodeId],
    });
  }
  const resolvedGoal = targetId && goalNodeId !== targetId ? targetId : goalNodeId;
  if (resolvedGoal !== goalNodeId) {
    const goal = nodes.find((node) => node.id === resolvedGoal);
    const previous = nodes.find((node) => node.id === goalNodeId);
    if (goal && previous && !goal.prerequisiteIds.includes(previous.id) && previous.id !== goal.id) {
      goal.prerequisiteIds = [...goal.prerequisiteIds, previous.id];
    }
  }
  validatePlan(nodes, resolvedGoal, graphIds, allowedExistingIds);
  assertAcyclicWithGraph(nodes, graph);
  return { changeReason, goalNodeId: resolvedGoal, nodes };
}

function readNode(value: unknown, propositions: Proposition[], fallbackTexts: Map<string, string>): DraftNode {
  if (typeof value !== "object" || value === null) throw new StudyError(503, "计划不成立");
  const record = value as Record<string, unknown>;
  const id = requireText(record, "id");
  const label = requireText(record, "label");
  const existing = propositions.find((item) => item.id === id);
  return {
    id,
    label,
    text: existing?.text ?? ((typeof record.text === "string" && record.text.trim()) || fallbackTexts.get(id) || label),
    prerequisiteIds: readPrerequisiteIds(record.prerequisiteIds),
  };
}

function readPrerequisiteIds(value: unknown): string[] {
  if (!Array.isArray(value)) throw new StudyError(503, "计划不成立");
  const items = value.map((item) => {
    if (typeof item !== "string" || item.trim() === "") throw new StudyError(503, "计划不成立");
    return item.trim();
  });
  return [...new Set(items)];
}

function validatePlan(nodes: DraftNode[], goalNodeId: string, graphIds: Set<string>, allowedExistingIds: Set<string>): void {
  if (!nodes.some((node) => node.id === goalNodeId)) throw new StudyError(503, "计划没有目标");
  const ids = new Set(nodes.map((node) => node.id));
  if (ids.size !== nodes.length) throw new StudyError(503, "计划有重复节点");
  for (const node of nodes) {
    if (graphIds.has(node.id) && !allowedExistingIds.has(node.id)) throw new StudyError(503, "计划带进了无关命题");
    for (const prerequisiteId of node.prerequisiteIds) {
      if (graphIds.has(prerequisiteId) && !allowedExistingIds.has(prerequisiteId)) {
        throw new StudyError(503, "计划带进了无关命题");
      }
      if (!ids.has(prerequisiteId)) throw new StudyError(503, "计划的前置不在图里");
    }
  }
  const color = new Map<string, number>();
  const visit = (id: string): void => {
    const state = color.get(id) ?? 0;
    if (state === 1) throw new StudyError(503, "计划有环");
    if (state === 2) return;
    color.set(id, 1);
    const node = nodes.find((item) => item.id === id);
    if (!node) throw new StudyError(503, "计划不成立");
    for (const prerequisiteId of node.prerequisiteIds) visit(prerequisiteId);
    color.set(id, 2);
  };
  for (const node of nodes) visit(node.id);
  const dependents = new Map<string, string[]>();
  for (const node of nodes) {
    for (const prerequisiteId of node.prerequisiteIds) {
      const list = dependents.get(prerequisiteId) ?? [];
      list.push(node.id);
      dependents.set(prerequisiteId, list);
    }
  }
  const reaches = (id: string, seen: Set<string>): boolean => {
    if (id === goalNodeId) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    for (const next of dependents.get(id) ?? []) {
      if (reaches(next, seen)) return true;
    }
    return false;
  };
  for (const node of nodes) {
    if (!reaches(node.id, new Set())) throw new StudyError(503, "计划里有到不了目标的节点");
  }
}

function priorForLesson(graph: Graph, session: StudySession) {
  return retrievePriorContext(graph, {
    goal: session.goal,
    targetId: session.targetId,
    chapterTitle: session.chapter?.title,
    chapterExcerpt: session.chapter?.excerpt,
  });
}

function installPlan(
  lesson: LessonState,
  draft: NonNullable<LessonState["proposed"]>,
  reusedStableIds: string[],
  targetId: string | undefined,
  graph: Graph,
): void {
  const previousReused = new Set(lesson.reusedIds ?? []);
  lesson.nodes = draft.nodes;
  lesson.goalNodeId = draft.goalNodeId;
  lesson.changeReason = draft.changeReason;
  lesson.planVersion += 1;
  const nodeIds = new Set(draft.nodes.map((node) => node.id));
  const stableInGraph = new Set(
    graph.propositions.filter((item) => item.status === "stable").map((item) => item.id),
  );
  const candidateReused = new Set(
    [...previousReused, ...reusedStableIds].filter(
      (id) => id !== targetId && id !== draft.goalNodeId && nodeIds.has(id) && stableInGraph.has(id),
    ),
  );
  // Previously auto-reused nodes must re-qualify against current graph status and revised prerequisites.
  lesson.heldIds = lesson.heldIds.filter((id) => nodeIds.has(id) && !previousReused.has(id));
  const heldSet = new Set(lesson.heldIds);
  const reusedIds: string[] = [];
  for (const node of topo(draft.nodes)) {
    if (!candidateReused.has(node.id)) continue;
    if (!node.prerequisiteIds.every((id) => heldSet.has(id))) continue;
    reusedIds.push(node.id);
    heldSet.add(node.id);
    addHeld(lesson, node.id);
  }
  lesson.reusedIds = reusedIds.length ? reusedIds : undefined;
}

function nextTeachId(lesson: LessonState): string | null {
  if (!lesson.goalNodeId) return null;
  const done = new Set([...lesson.heldIds, ...lesson.checkedIds]);
  for (const node of topo(lesson.nodes)) {
    if (node.id === lesson.goalNodeId || done.has(node.id)) continue;
    if (node.prerequisiteIds.every((id) => done.has(id))) return node.id;
  }
  if (!lesson.checkedIds.includes(lesson.goalNodeId)) return lesson.goalNodeId;
  return null;
}

function compactText(value: string): string {
  return value.replace(/\s+/g, "");
}

function assertAcyclicWithGraph(nodes: readonly DraftNode[], graph: Graph): void {
  const byId = new Map(graph.propositions.map((item) => [item.id, item]));
  const byCompact = new Map<string, string>();
  for (const item of graph.propositions) {
    const key = compactText(item.text);
    if (!byCompact.has(key)) byCompact.set(key, item.id);
  }
  const canonical = new Map<string, string>();
  const seenCanonical = new Set<string>();
  const seenText = new Set<string>();
  for (const node of nodes) {
    const compact = compactText(node.text);
    const resolved = byId.has(node.id) ? node.id : (byCompact.get(compact) ?? node.id);
    if (seenCanonical.has(resolved) || seenText.has(compact)) throw new StudyError(503, "计划不成立");
    seenCanonical.add(resolved);
    seenText.add(compact);
    canonical.set(node.id, resolved);
  }
  const prereqs = new Map<string, Set<string>>();
  const addEdge = (target: string, prereq: string): void => {
    if (target === prereq) throw new StudyError(503, "计划有环");
    let list = prereqs.get(target);
    if (!list) {
      list = new Set<string>();
      prereqs.set(target, list);
    }
    list.add(prereq);
  };
  for (const edge of graph.dependencies) addEdge(edge.targetId, edge.prerequisiteId);
  for (const node of nodes) {
    const target = canonical.get(node.id) ?? node.id;
    for (const rawPrereq of node.prerequisiteIds) {
      addEdge(target, canonical.get(rawPrereq) ?? rawPrereq);
    }
  }
  const color = new Map<string, number>();
  const visit = (id: string): void => {
    const state = color.get(id) ?? 0;
    if (state === 1) throw new StudyError(503, "计划有环");
    if (state === 2) return;
    color.set(id, 1);
    for (const prereq of prereqs.get(id) ?? []) visit(prereq);
    color.set(id, 2);
  };
  for (const id of prereqs.keys()) visit(id);
}

function topo(nodes: DraftNode[]): DraftNode[] {
  const pending = [...nodes];
  const done: DraftNode[] = [];
  const doneIds = new Set<string>();
  while (pending.length > 0) {
    const index = pending.findIndex((node) => node.prerequisiteIds.every((id) => doneIds.has(id)));
    if (index < 0) return nodes;
    const [node] = pending.splice(index, 1);
    if (!node) break;
    done.push(node);
    doneIds.add(node.id);
  }
  return done;
}

function addHeld(lesson: LessonState, id: string): void {
  if (!lesson.heldIds.includes(id)) lesson.heldIds.push(id);
}

function remapUnwrittenProbeRecords(
  lesson: LessonState,
  nextNodes: readonly DraftNode[],
  nextGoalNodeId: string,
  targetId: string | undefined,
): void {
  const nextIds = new Set(nextNodes.map((node) => node.id));
  for (const record of lesson.records) {
    if (record.kind !== "probe" || record.written) continue;
    if (!nextIds.has(record.propositionId) && record.propositionId !== targetId) {
      record.propositionId = nextGoalNodeId;
    }
  }
}

function nodeById(lesson: LessonState, id: string): DraftNode {
  const node = lesson.nodes.find((item) => item.id === id);
  if (!node) throw new StudyError(409, "计划里没有这个节点");
  return node;
}

function requireProposition(propositions: Proposition[], id: string): Proposition {
  const found = propositions.find((item) => item.id === id);
  if (!found) throw new StudyError(404, "没有这条命题");
  return found;
}

function graphHas(propositions: Proposition[], id: string): boolean {
  return propositions.some((item) => item.id === id);
}

function requireLesson(session: StudySession): LessonState {
  if (!session.lesson) throw new StudyError(503, "这堂课的记录不完整");
  return session.lesson;
}

function requirePractice(session: StudySession): NonNullable<StudySession["practice"]> {
  if (!session.practice) throw new StudyError(503, "这次练习的记录不完整");
  return session.practice;
}

function requirePrompt(action: StudyAction, promptId: string): void {
  if (action.promptId !== promptId) throw new StudyError(409, "这不是当前这一题");
}

function requireAnswer(answer: string | undefined): string {
  const text = answer?.trim() ?? "";
  if (!text) throw new StudyError(400, "回答是空的");
  return text;
}

function readConfidence(value: StudyAction["confidence"]): Confidence | undefined {
  if (value === undefined) return undefined;
  if (!CONFIDENCE.includes(value)) throw new StudyError(400, "信心只能是 low、medium 或 high");
  return value;
}

function readVerdict(value: unknown): Verdict {
  if (value === "held" || value === "gap" || value === "unclear") return value;
  throw new StudyError(503, "模型没有给出有效判定");
}

export function keepPrerequisiteId(value: unknown, allowed: readonly string[]): string {
  const id = typeof value === "string" ? value.trim() : "";
  return id !== "" && allowed.includes(id) ? id : "";
}

function containsSpan(haystack: string, source: string, span: number): boolean {
  const text = source.trim();
  if (!haystack || text.length < span) return false;
  for (let index = 0; index <= text.length - span; index += 1) {
    if (haystack.includes(text.slice(index, index + span))) return true;
  }
  return false;
}

function containsExplanationCore(haystack: string, explanation: string): boolean {
  const text = explanation.trim();
  if (!haystack || !text) return false;
  if (text.length < 8) return haystack.includes(text);
  return containsSpan(haystack, text, 8);
}

/** Drop a hint that quotes the proposition or the taught explanation, and ignore an unknown step id. */
export function sanitizeGradeCheck(input: {
  hint: unknown;
  earliestStepId: unknown;
  propositionText: string;
  explanation: string;
  stepIds: readonly string[];
}): { hint: string; earliestStepId: string } {
  let earliestStepId = typeof input.earliestStepId === "string" ? input.earliestStepId.trim() : "";
  if (earliestStepId && !input.stepIds.includes(earliestStepId)) earliestStepId = "";
  let hint = typeof input.hint === "string" ? input.hint.trim() : "";
  if (hint.length > 120) hint = "";
  if (hint && (containsSpan(hint, input.propositionText, 8) || containsExplanationCore(hint, input.explanation))) {
    hint = "";
  }
  return { hint, earliestStepId };
}

function safeHintFallback(secrets: string[]): string {
  return containsSecret(SAFE_HINT_FALLBACK, secrets) ? "" : SAFE_HINT_FALLBACK;
}

function practiceSecrets(
  propositionText: string,
  solution: string,
  goal: string,
  sources: readonly PropositionSource[],
): string[] {
  return [propositionText, solution, goal, ...sources.map((source) => source.quote)];
}

function containsSecret(prompt: string, secrets: string[]): boolean {
  const fold = (value: string) => value.toLowerCase().replace(/[\s`*_~\\]+/g, "");
  const rendered = renderMarkdownHtml(prompt, { compact: true }).plainText;
  const candidates = [fold(prompt), fold(rendered)];
  return secrets.some((secret) => {
    const cleaned = fold(secret);
    const renderedSecret = fold(renderMarkdownHtml(secret, { compact: true }).plainText);
    return (cleaned !== "" && candidates.some((text) => text.includes(cleaned))) ||
      (renderedSecret !== "" && candidates.some((text) => text.includes(renderedSecret)));
  });
}

function actionFingerprint(action: StudyAction): string {
  return JSON.stringify({
    type: action.type,
    promptId: action.promptId ?? "",
    answer: action.answer ?? "",
    thinking: action.thinking ?? "",
    confidence: action.confidence ?? "",
    text: action.text ?? "",
    revision: action.revision,
  });
}

function accept(session: StudySession, action: StudyAction): void {
  session.requests[action.requestId] = actionFingerprint(action);
  session.revision += 1;
}

function oneBatch(sessionId: string, operations: StudyOperation[]): StudyBatch {
  return { id: newId("batch"), sessionId, operations };
}

function tutor(text: string): { id: string; role: "tutor"; text: string } {
  return { id: newId("turn"), role: "tutor", text };
}

function learner(text: string): { id: string; role: "learner"; text: string } {
  return { id: newId("turn"), role: "learner", text };
}

function newId(prefix: string): string {
  return `${prefix}-${randomUUID()}`;
}
