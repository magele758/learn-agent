import { clipPlainText, loadClip } from "../reading/clips.ts";
import { loadDocument } from "../reading/import-pdf.ts";
import { randomUUID } from "node:crypto";
import { commitStudyBatch, type StudyBatch, type StudyOperation } from "../graph/study-write.ts";
import { loadGraph } from "../graph/store.ts";
import type { Proposition, PropositionSource } from "../graph/types.ts";
import { askModel, requireText } from "./lesson-model.ts";
import { listSessions, loadSession, saveSession, withSessions } from "./lesson-store.ts";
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
  const graph = await loadGraph(dir);
  const target = request.targetId ? requireProposition(graph.propositions, request.targetId) : undefined;
  const session = blankSession("lesson", goal, request.origin, request.targetId);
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
  }
  const asked = await askModel("probe-question", { goal, targetText: target?.text ?? null, chapter: session.chapter }, options);
  session.lesson = blankLesson(requireText(asked, "prompt"));
  session.transcript.push(tutor(session.lesson.prompt));
  await saveSession(dir, session);
  return session;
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
  if (verdict === "unclear") {
    const next = await askModel("probe-question", { goal: session.goal, chapter: session.chapter, again: true, probe, reason }, options);
    lesson.promptId = newId("prompt");
    lesson.prompt = requireText(next, "prompt");
    session.transcript.push(tutor(lesson.prompt));
    accept(session, action);
    await saveSession(dir, session);
    return;
  }
  const graph = await loadGraph(dir);
  const planned = await askModel(
    "make-plan",
    { goal: session.goal, chapter: session.chapter, probe, verdict, reason, targetId: session.targetId ?? null,
      targetText: graph.propositions.find((item) => item.id === session.targetId)?.text },
    options,
  );
  const draft = readPlan(planned, graph, session.targetId, session.goal);
  lesson.nodes = draft.nodes;
  lesson.goalNodeId = draft.goalNodeId;
  lesson.changeReason = draft.changeReason;
  lesson.planVersion += 1;
  lesson.currentId = nextTeachId(lesson);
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
  lesson.currentId = current;
  const node = nodeById(lesson, current);
  const asked = await askModel("predict-question", { goal: session.goal, label: node.label, claim: node.text }, options);
  lesson.phase = "predict";
  lesson.promptId = newId("prompt");
  lesson.prompt = requireText(asked, "prompt");
  lesson.explanation = "";
  session.transcript.push(tutor(lesson.prompt));
  accept(session, action);
  await saveSession(dir, session);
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
  if (lesson.proposed) {
    if (text !== "确认") throw new StudyError(400, "先确认，或继续保持原来的计划");
    const graph = await loadGraph(dir);
    remapUnwrittenProbeRecords(lesson, lesson.proposed.nodes, lesson.proposed.goalNodeId, graph.propositions);
    lesson.nodes = lesson.proposed.nodes;
    lesson.goalNodeId = lesson.proposed.goalNodeId;
    lesson.changeReason = lesson.proposed.changeReason;
    lesson.planVersion += 1;
    lesson.heldIds = lesson.heldIds.filter((id) => lesson.nodes.some((node) => node.id === id));
    lesson.proposed = null;
    lesson.currentId = nextTeachId(lesson);
    session.transcript.push(learner(text), tutor(lesson.changeReason));
    accept(session, action);
    await saveSession(dir, session);
    return;
  }
  if (text.startsWith("已会 ")) {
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
  const revised = await askModel(
    "revise-plan",
    {
      goal: session.goal,
      text,
      targetId: session.targetId ?? null,
      nodes: lesson.nodes,
      chapter: session.chapter,
    },
    options,
  );
  const draft = readPlan(revised, graph, session.targetId, session.goal, lesson.nodes);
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
  remapUnwrittenProbeRecords(lesson, draft.nodes, draft.goalNodeId, graph.propositions);
  lesson.nodes = draft.nodes;
  lesson.goalNodeId = draft.goalNodeId;
  lesson.changeReason = draft.changeReason;
  lesson.planVersion += 1;
  lesson.currentId = nextTeachId(lesson);
  session.transcript.push(tutor(draft.changeReason));
  accept(session, action);
  await saveSession(dir, session);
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
      thinking: action.thinking, confidence: action.confidence },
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
  const graded = await askModel(
    "grade-check",
    { goal: session.goal, prompt: lesson.prompt, answer, thinking: action.thinking,
      confidence: action.confidence, nodeId: current, label: node.label, claim: node.text, prerequisites },
    options,
  );
  if (typeof graded.passed !== "boolean") throw new StudyError(503, "模型没有给出有效判定");
  const passed = graded.passed;
  const reason = requireText(graded, "reason");
  session.transcript.push(learner(answer));
  if (!passed) {
    const missing = typeof graded.missingPrerequisiteId === "string" ? graded.missingPrerequisiteId.trim() : "";
    if (missing && node.prerequisiteIds.includes(missing)) {
      lesson.blockedStepId = current;
      lesson.heldIds = lesson.heldIds.filter((id) => id !== missing);
      lesson.checkedIds = lesson.checkedIds.filter((id) => id !== missing);
      lesson.currentId = missing;
      lesson.phase = "repair";
      const prerequisite = nodeById(lesson, missing);
      const repair = await askModel("repair-question", { label: prerequisite.label, claim: prerequisite.text,
        question: lesson.prompt, answer, reason }, options);
      lesson.explanation = typeof repair.explanation === "string" ? repair.explanation.trim() : "";
      lesson.prompt = requireText(repair, "prompt");
      lesson.promptId = newId("prompt");
      session.transcript.push(tutor(lesson.prompt));
      accept(session, action);
      await saveSession(dir, session);
      return;
    }
    const retry = await askModel("retry-check", { label: node.label, claim: node.text, question: lesson.prompt, answer, reason }, options);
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
    written: false,
  });
  if (!lesson.checkedIds.includes(current)) lesson.checkedIds.push(current);
  const blocked = lesson.blockedStepId;
  lesson.blockedStepId = null;
  if (blocked && blocked !== current) {
    lesson.currentId = blocked;
    lesson.phase = "check";
    const resumed = nodeById(lesson, blocked);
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
  lesson.currentId = upcoming;
  lesson.phase = "predict";
  const next = nodeById(lesson, upcoming);
  const asked = await askModel("predict-question", { goal: session.goal, label: next.label, claim: next.text }, options);
  lesson.promptId = newId("prompt");
  lesson.prompt = requireText(asked, "prompt");
  lesson.explanation = "";
  session.transcript.push(tutor(lesson.prompt));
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
      (graphHas(graph.propositions, record.propositionId) ? record.propositionId : fallbackGoalId);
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
    if (practice.phase !== "problem" || !practice.problem) throw new StudyError(409, "现在不能提示");
    requirePrompt(action, practice.problem.promptId);
    practice.problem.hintShown = true;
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
      { prompt: problem.prompt, solution: problem.solution, rubric: problem.rubric, answer },
      options,
    );
    if (typeof graded.passed !== "boolean") throw new StudyError(503, "模型没有给出有效判定");
    passed = graded.passed;
    feedback = requireText(graded, "feedback");
    reason = requireText(graded, "reason");
  }
  const result: PracticeResultBody = {
    promptId: problem.promptId,
    prompt: problem.prompt,
    answer,
    passed,
    assisted,
    feedback,
    solution: problem.solution,
    propositionId: problem.propositionId,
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
  const drafted = await askModel(
    "practice-problem",
    {
      propositionId,
      forbidden: [proposition.text, session.goal].filter((item) => item.trim() !== ""),
      avoid: practice.askedPrompts,
    },
    options,
  );
  const prompt = requireText(drafted, "prompt");
  const solution = requireText(drafted, "solution");
  const rubric = requireText(drafted, "rubric");
  const hint = requireText(drafted, "hint");
  if (drafted.propositionId !== propositionId) throw new StudyError(503, "题目没有落在选定的命题上");
  if (containsSecret(prompt, [proposition.text, solution, session.goal])) {
    throw new StudyError(503, "题面包含主张或答案");
  }
  if (practice.askedPrompts.includes(prompt)) throw new StudyError(503, "这道题刚刚练过");
  const sources = proposition.sources ?? [];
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
  };
  if (session.mode === "practice") {
    if (head.kind === "practice-end") {
      const graph = await loadGraph(dir);
      const roundResults = graph.practice.filter((result) => result.sessionId === session.id)
        .map(({ propositionId, prompt, passed, assisted }) => ({ propositionId, prompt, passed, assisted: assisted === true }));
      return { ...head, roundResults };
    }
    return projectPractice(head, requirePractice(session));
  }
  return projectLesson(dir, head, session);
}

function projectPractice(
  head: { id: string; mode: "lesson" | "practice"; revision: number; kind: ViewKind },
  practice: NonNullable<StudySession["practice"]>,
): Record<string, unknown> {
  if (practice.phase === "problem") {
    const problem = practice.problem;
    if (!problem) throw new StudyError(503, "题目丢了");
    const view: Record<string, unknown> = {
      id: head.id,
      mode: head.mode,
      revision: head.revision,
      kind: "problem",
      promptId: problem.promptId,
      prompt: problem.prompt,
    };
    if (problem.hintShown && problem.hint) view.hint = problem.hint;
    return view;
  }
  const result = practice.result;
  if (!result) throw new StudyError(503, "结果丢了");
  return {
    id: head.id,
    mode: head.mode,
    revision: head.revision,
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
    ...(session.chapter && session.origin ? { readingOrigin: { ...session.origin, chapterTitle: session.chapter.title } } : {}),
  };
  if (lesson.phase !== "probe") view.plan = planView(lesson);
  if (lesson.phase === "plan") view.requiresPlanConfirmation = Boolean(lesson.proposed);
  if (lesson.phase === "probe" || lesson.phase === "predict" || lesson.phase === "check" || lesson.phase === "repair") {
    view.promptId = lesson.promptId;
    view.prompt = lesson.prompt;
  }
  if (lesson.phase === "check" || lesson.phase === "repair") view.explanation = lesson.explanation;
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
): StudySession {
  return {
    id: newId("sess"),
    mode,
    revision: 1,
    goal,
    ...(origin ? { origin } : {}),
    ...(targetId ? { targetId } : {}),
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
  graph: { propositions: Proposition[] },
  targetId: string | undefined,
  goal: string,
  previousNodes: DraftNode[] = [],
): { changeReason: string; goalNodeId: string; nodes: DraftNode[] } {
  const changeReason = requireText(record, "changeReason");
  const goalNodeId = requireText(record, "goalNodeId");
  if (!Array.isArray(record.nodes) || record.nodes.length === 0) throw new StudyError(503, "计划不成立");
  const fallbackTexts = new Map<string, string>();
  if (!targetId) fallbackTexts.set(goalNodeId, goal);
  for (const node of previousNodes) fallbackTexts.set(node.id, node.text);
  const nodes = record.nodes.map((item) => readNode(item, graph.propositions, targetId, fallbackTexts));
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
  validatePlan(nodes, resolvedGoal, new Set(graph.propositions.map((item) => item.id)), targetId);
  return { changeReason, goalNodeId: resolvedGoal, nodes };
}

function readNode(value: unknown, propositions: Proposition[], targetId: string | undefined, fallbackTexts: Map<string, string>): DraftNode {
  if (typeof value !== "object" || value === null) throw new StudyError(503, "计划不成立");
  const record = value as Record<string, unknown>;
  const id = requireText(record, "id");
  const label = requireText(record, "label");
  if (!Array.isArray(record.prerequisiteIds)) throw new StudyError(503, "计划不成立");
  const prerequisiteIds = record.prerequisiteIds.map((item) => {
    if (typeof item !== "string" || item.trim() === "") throw new StudyError(503, "计划不成立");
    return item.trim();
  });
  const existing = propositions.find((item) => item.id === id);
  if (existing && id !== targetId) throw new StudyError(503, "计划带进了无关命题");
  return {
    id,
    label,
    text: existing?.text ?? ((typeof record.text === "string" && record.text.trim()) || fallbackTexts.get(id) || label),
    prerequisiteIds,
  };
}

function validatePlan(nodes: DraftNode[], goalNodeId: string, graphIds: Set<string>, targetId: string | undefined): void {
  if (!nodes.some((node) => node.id === goalNodeId)) throw new StudyError(503, "计划没有目标");
  const ids = new Set(nodes.map((node) => node.id));
  if (ids.size !== nodes.length) throw new StudyError(503, "计划有重复节点");
  for (const node of nodes) {
    if (graphIds.has(node.id) && node.id !== targetId) throw new StudyError(503, "计划带进了无关命题");
    for (const prerequisiteId of node.prerequisiteIds) {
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
  propositions: readonly Proposition[],
): void {
  const nextIds = new Set(nextNodes.map((node) => node.id));
  for (const record of lesson.records) {
    if (record.kind !== "probe" || record.written) continue;
    if (!nextIds.has(record.propositionId) && !propositions.some((item) => item.id === record.propositionId)) {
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

function containsSecret(prompt: string, secrets: string[]): boolean {
  const folded = prompt.replace(/\s+/g, "");
  return secrets.some((secret) => secret.trim() !== "" && folded.includes(secret.replace(/\s+/g, "")));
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
