import { GRAPH_FILE } from "../graph/store.ts";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { commitStudyBatch } from "../graph/study-write.ts";
import { loadGraph, saveGraph } from "../graph/store.ts";
import { emptyGraph, type Graph } from "../graph/types.ts";
import { retrievePriorContext, type PriorContextQuery, type PriorContextResult } from "../graph/prior-context.ts";
import { actStudy, listStudy, readStudy, sanitizeGradeCheck, startStudy } from "./lesson.ts";
import { loadSession, sessionFile } from "./lesson-store.ts";
import { StudyError } from "./lesson-types.ts";
import type { DraftNode, PlanView, StudyAction } from "./lesson-types.ts";

const reasons: string[] = [];
const SOLUTION = "先安排吃水更深的船";
const SHIP = "主张-调度器按优先级";
const OTHER = "无关的未稳定主张";
const TARGET = "选定的目标主张";
const PREREQUISITE_CLAIM = "靠泊需要比较船舶吃水与航道可用水深。";
const GOAL_CLAIM = "可用水深随潮位变化，船舶只能在满足安全余量的时段靠泊。";

function check(ok: boolean, reason: string): void {
  if (!ok) reasons.push(reason);
}

async function main(): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lesson-"));
  try {
    await differentReasons(dir);
    await selectedTarget(dir);
    await lessonFlow(dir);
    await confirmHeld(dir);
    await revisedGoalAndRecovery(dir);
    await practiceFlow(dir);
    await crossSessionReuse(path.join(dir, "reuse"));
    await splitStepsAndCheckCalibration(path.join(dir, "split"));
    await adaptiveHintAndPracticeCalibration(path.join(dir, "adaptive"));
    await auditEdgeCases(path.join(dir, "audit-edges"));
    await gradeHintGuard(path.join(dir, "grade-hint"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  if (reasons.length > 0) {
    for (const reason of reasons) console.log(reason);
    process.exitCode = 1;
    return;
  }
  console.log("ok");
}

function modelRequest(prompt: string) {
  const line = prompt.split("\n", 1)[0] ?? "";
  const task = line.replace(/^TASK /, "");
  const payload = JSON.parse(prompt.slice(line.length + 1)) as Record<string, unknown>;
  return { task, payload };
}

async function complete(prompt: string): Promise<string> {
  const { task, payload } = modelRequest(prompt);
  const goal = typeof payload.goal === "string" ? payload.goal : "";
  if (task === "probe-question") {
    if (goal.includes("理由甲")) return JSON.stringify({ prompt: "测量甲：这条理由哪里不够？" });
    if (goal.includes("理由乙")) return JSON.stringify({ prompt: "测量乙：另一条理由哪里不够？" });
    return JSON.stringify({ prompt: "测量：靠泊先看什么？" });
  }
  if (task === "judge-probe") return JSON.stringify({ verdict: "gap", reason: "只说到深浅，没说到顺序" });
  if (task === "make-plan") {
    if (goal === "空图开课") {
      const evidence = payload.probe as Record<string, unknown>;
      check(evidence.question === "测量：靠泊先看什么？" && evidence.answer === "要看船的深浅" && evidence.thinking === "因为航道水深有限", "planner missed diagnostic evidence");
      check(payload.reason === "只说到深浅，没说到顺序" && evidence.confidence === "low", "planner missed judgment or confidence");
    }
    return JSON.stringify({
      changeReason: "先分开前置和目标",
      goalNodeId: "draft-goal-port",
      nodes: [
        { id: "draft-prereq-port", label: "靠泊顺序", text: PREREQUISITE_CLAIM, prerequisiteIds: [] },
        { id: "draft-goal-port", label: "港口调度", text: GOAL_CLAIM, prerequisiteIds: ["draft-prereq-port"] },
      ],
    });
  }
  if (task === "revise-plan") {
    const text = typeof payload.text === "string" ? payload.text : "";
    if (text.includes("换目标节点")) {
      return JSON.stringify({
        changeReason: "改用新目标节点",
        goalNodeId: "draft-goal-renamed",
        nodes: [
          { id: "draft-goal-renamed", label: "新港口目标", text: "潮位和吃水共同决定靠泊窗口。", prerequisiteIds: [] },
        ],
      });
    }
    if (text.includes("去掉已会")) {
      return JSON.stringify({
        changeReason: "先不改，等确认",
        goalNodeId: "draft-goal-port",
        nodes: [{ id: "draft-goal-port", label: "港口调度", prerequisiteIds: [] }],
      });
    }
    return JSON.stringify({
      changeReason: "目标改成主题标签",
      goalNodeId: "draft-goal-port",
      nodes: [
        { id: "draft-prereq-port", label: "靠泊顺序", prerequisiteIds: [] },
        { id: "draft-goal-port", label: "调度主题", prerequisiteIds: ["draft-prereq-port"] },
      ],
    });
  }
  if (task === "predict-question") return JSON.stringify({ prompt: "两艘船同时到，你先让哪艘靠？" });
  if (task === "explain-check") {
    return JSON.stringify({
      explanation: "先看解释：吃水更深的先靠。",
      checkPrompt: "8 米和 3 米的两艘，先靠哪艘？",
    });
  }
  if (task === "grade-check") {
    const answer = typeof payload.answer === "string" ? payload.answer : "";
    if (answer === "不会") return JSON.stringify({ passed: false, reason: "没选", missingPrerequisiteId: null });
    if (answer === "还是不会") {
      const prerequisites = payload.prerequisites as Array<{ id: string; text: string }>;
      check(prerequisites.length === 1 && prerequisites[0].id === "draft-prereq-port" && prerequisites[0].text === PREREQUISITE_CLAIM, "grader cannot identify the actual prerequisite");
      check(payload.claim === GOAL_CLAIM, "grader lost the statement behind the label");
      return JSON.stringify({ passed: false, reason: "前置不稳", missingPrerequisiteId: "draft-prereq-port" });
    }
    if (answer === "先比较吃水" || answer === "先靠 8 米") return JSON.stringify({ passed: true, reason: "检查过了" });
    return JSON.stringify({ passed: false, reason: "还没过", missingPrerequisiteId: null });
  }
  if (task === "retry-check") return JSON.stringify({ checkPrompt: "再答这一步：先靠哪艘？" });
  if (task === "repair-question") return JSON.stringify({ prompt: "先比较什么，才能决定靠泊？" });
  if (task === "recheck-question") {
    return JSON.stringify({
      explanation: "前置过了，回到原来的检查。",
      checkPrompt: "再答一次：8 米和 3 米先靠哪艘？",
    });
  }
  if (task === "practice-problem") {
    const id = typeof payload.propositionId === "string" ? payload.propositionId : "";
    const promptText = id === "prop-hint" ? "雾天两艘船，你先招呼哪艘？" : "两艘船同时到港，先安排哪艘？";
    return JSON.stringify({
      propositionId: id,
      prompt: promptText,
      solution: SOLUTION,
      rubric: "提到更深或吃水",
      hint: "看看水面下的部分",
    });
  }
  if (task === "grade-practice") {
    if (payload.answer === "坏判定") return "nope";
    const passed = payload.answer === payload.solution;
    return JSON.stringify({
      passed,
      feedback: passed ? "这就是约定的安排。" : "和约定的安排不一样。",
      reason: passed ? "matched the fixed solution" : "did not match",
    });
  }
  throw new Error(`unexpected task ${task}`);
}

async function differentReasons(dir: string): Promise<void> {
  const first = await startStudy(dir, { mode: "lesson", goal: "结论一样，理由甲" }, {
    complete: async (prompt) => {
      check(!("knownPrerequisites" in modelRequest(prompt).payload), "empty graph sent prior context to the model");
      return complete(prompt);
    },
  });
  const second = await startStudy(dir, { mode: "lesson", goal: "结论一样，理由乙" }, { complete });
  check(first.kind === "probe" && first.prompt === "测量甲：这条理由哪里不够？", `reason A prompt=${String(first.prompt)}`);
  check(second.kind === "probe" && second.prompt === "测量乙：另一条理由哪里不够？", `reason B prompt=${String(second.prompt)}`);
  check(!("plan" in first) && !("sources" in first), "probe view leaked plan or sources");
  check(!("priorContext" in first), "empty graph exposed prior context");
  const graph = await loadGraph(dir);
  check(graph.propositions.length === 0, `empty start wrote ${String(graph.propositions.length)} propositions`);
}

async function selectedTarget(dir: string): Promise<void> {
  const graph = emptyGraph("lesson");
  graph.propositions.push(
    { id: "prop-target", text: TARGET, status: "unknown", evidence: [], sources: [] },
    { id: "prop-other", text: OTHER, status: "unknown", evidence: [], sources: [] },
  );
  await saveGraph(dir, graph);
  let seen = "";
  const view = await startStudy(
    dir,
    { mode: "lesson", goal: "就学选定的这条", targetId: "prop-target" },
    {
      complete: async (prompt) => {
        seen = prompt;
        return complete(prompt);
      },
    },
  );
  check(view.kind === "probe", `target kind=${String(view.kind)}`);
  check(seen.includes(TARGET) && !seen.includes(OTHER), "probe prompt pulled an unrelated proposition");
  const after = await loadGraph(dir);
  check(after.propositions.find((item) => item.id === "prop-other")?.status === "unknown", "unrelated status changed");
}

async function lessonFlow(dir: string): Promise<void> {
  const started = await startStudy(dir, { mode: "lesson", goal: "空图开课" }, { complete });
  check(started.kind === "probe", `lesson kind=${String(started.kind)}`);
  await rejects(act(dir, started, { type: "answer", promptId: String(started.promptId), answer: "   " }), 400);

  let view = await act(dir, started, { type: "answer", promptId: String(started.promptId), answer: "要看船的深浅", thinking: "因为航道水深有限", confidence: "low" });
  check(view.kind === "plan", `after probe kind=${String(view.kind)}`);
  const labels = nodeLabels(view);
  check(labels.includes("靠泊顺序") && labels.includes("港口调度"), `plan labels=${labels.join(",")}`);

  view = await act(dir, view, { type: "revise", text: "把标签改成调度主题" });
  check(nodeLabels(view).includes("调度主题"), `revised labels=${nodeLabels(view).join(",")}`);
  view = await act(dir, view, { type: "revise", text: "已会 draft-prereq-port" });
  check(nodeState(view, "draft-prereq-port") === "held", `held state=${String(nodeState(view, "draft-prereq-port"))}`);

  view = await act(dir, view, { type: "continue" });
  check(view.kind === "predict", `predict kind=${String(view.kind)}`);
  check(!JSON.stringify(view).includes("先看解释"), "prediction showed the explanation");
  check(!("explanation" in view), "predict view has explanation");

  view = await act(dir, view, { type: "answer", promptId: String(view.promptId), answer: "我猜错了" });
  check(view.kind === "check", `check kind=${String(view.kind)}`);
  check(String(view.explanation).includes("先看解释"), `explanation=${String(view.explanation)}`);
  check(view.prompt === "8 米和 3 米的两艘，先靠哪艘？", `check prompt=${String(view.prompt)}`);

  view = await act(dir, view, { type: "answer", promptId: String(view.promptId), answer: "不会" });
  check(view.kind === "check" && currentId(view) === "draft-goal-port", `stay kind=${String(view.kind)} node=${String(currentId(view))}`);
  const beforeFail = await loadGraph(dir);
  check(beforeFail.propositions.every((item) => item.text !== GOAL_CLAIM), "failed check wrote a claim");

  view = await act(dir, view, { type: "answer", promptId: String(view.promptId), answer: "还是不会" });
  check(view.kind === "repair" && currentId(view) === "draft-prereq-port", `repair kind=${String(view.kind)} node=${String(currentId(view))}`);

  view = await act(dir, view, { type: "answer", promptId: String(view.promptId), answer: "先比较吃水" });
  check(view.kind === "check" && currentId(view) === "draft-goal-port", `recheck kind=${String(view.kind)} node=${String(currentId(view))}`);
  check(String(view.explanation).includes("回到原来的检查"), `recheck explanation=${String(view.explanation)}`);

  view = await act(dir, view, { type: "answer", promptId: String(view.promptId), answer: "先靠 8 米" });
  check(view.kind === "lesson-end", `end kind=${String(view.kind)}`);
  check(view.claimsSaved === false, "new claims reported as saved before saving");
  const beforeSave = await loadGraph(dir);
  check(!beforeSave.propositions.some((item) => item.text === GOAL_CLAIM), "lesson wrote claims before save");

  view = await act(dir, view, { type: "save-claims" });
  const saved = await loadGraph(dir);
  const practiceIds = view.practicePropositionIds as string[];
  check(view.claimsSaved === true && practiceIds.length === 2, "saved lesson lost its practice choices");
  check(practiceIds.every((id) => saved.propositions.some((item) => item.id === id)), "saved lesson still has draft IDs");
  const linked = await startStudy(dir, { mode: "practice", propositionIds: practiceIds }, { complete });
  check(linked.kind === "problem", "course practice did not start");
  check(saved.propositions.some((item) => item.text === GOAL_CLAIM), "save-claims stored the goal as a label or question");
  check(saved.propositions.some((item) => item.text === PREREQUISITE_CLAIM), "save-claims missed the prerequisite statement");
  check(saved.dependencies.length === 1, `dependencies=${String(saved.dependencies.length)}`);
  check(saved.propositions.find((item) => item.id === "prop-other")?.status === "unknown", "save changed an unrelated proposition");

  const legacy = await loadSession(dir, String(view.id));
  delete legacy.updatedAt;
  if (!legacy.lesson) throw new Error("lesson missing");
  for (const node of legacy.lesson.nodes) node.id = "draft-" + node.id;
  legacy.lesson.goalNodeId = "draft-" + legacy.lesson.goalNodeId;
  const file = sessionFile(dir, legacy.id);
  await writeFile(file, JSON.stringify(legacy));
  const modified = new Date("2021-02-03T00:00:00.000Z");
  await utimes(file, modified, modified);
  const reopened = await readStudy(dir, legacy.id);
  check(reopened.claimsSaved === true && JSON.stringify(reopened.practicePropositionIds) === JSON.stringify(practiceIds), "legacy practice choices lost");
  const summaries = await listStudy(dir);
  const row = summaries.find((item) => item.id === legacy.id);
  check(row?.updatedAt === modified.toISOString() && row.completed && row.kind === "lesson-end", "legacy session summary lost");
  check(summaries.at(-1)?.id === legacy.id, "older lesson shown before new sessions");
}

async function confirmHeld(dir: string): Promise<void> {
  let view = await startStudy(dir, { mode: "lesson", goal: "确认已会" }, { complete });
  view = await act(dir, view, { type: "answer", promptId: String(view.promptId), answer: "还不确定" });
  view = await act(dir, view, { type: "revise", text: "已会 draft-prereq-port" });
  view = await act(dir, view, { type: "revise", text: "去掉已会" });
  check(nodeLabels(view).includes("靠泊顺序"), "held node was dropped before confirmation");
  check(JSON.stringify(view.transcript).includes("确定"), "missing confirmation question");
  check(view.requiresPlanConfirmation === true, "missing confirmation state");
  view = await act(dir, view, { type: "continue" });
  check(view.kind === "predict", `confirm continue kind=${String(view.kind)}`);
  check(nodeLabels(view).includes("靠泊顺序"), "continue dropped the held node");
}

async function practiceFlow(dir: string): Promise<void> {
  const graph = await loadGraph(dir);
  for (const id of ["prop-ship", "prop-hint", "prop-fail", "prop-leave", "prop-break"]) {
    graph.propositions.push({ id, text: id === "prop-ship" ? SHIP : `${SHIP}-${id}`, status: "unknown", evidence: [], sources: [] });
  }
  await saveGraph(dir, graph);

  const ship = await startStudy(dir, { mode: "practice", propositionIds: ["prop-ship"] }, { complete });
  check(ship.kind === "problem", `problem kind=${String(ship.kind)}`);
  const keys = Object.keys(ship).sort();
  check(
    JSON.stringify(keys) === JSON.stringify(["id", "kind", "mode", "prompt", "promptId", "revision"]),
    `problem keys=${keys.join(",")}`,
  );
  const serialized = JSON.stringify(ship);
  check(!serialized.includes(SOLUTION) && !serialized.includes(SHIP), "problem view leaked the solution or claim");
  const listed = JSON.stringify(await listStudy(dir));
  check(listed.includes("进行中的练习") && !listed.includes(SHIP), "practice list leaked the claim");

  await rejects(act(dir, ship, { type: "answer", promptId: String(ship.promptId), answer: "坏判定" }), 503);
  const untouched = await loadGraph(dir);
  check((untouched.practice ?? []).length === 0, "invalid grade wrote a practice");

  const action: StudyAction = {
    requestId: "req-ship",
    revision: ship.revision as number,
    type: "answer",
    promptId: String(ship.promptId),
    answer: SOLUTION,
  };
  let settled = await actStudy(dir, String(ship.id), action, { complete });
  const again = await actStudy(dir, String(ship.id), action, { complete });
  check(JSON.stringify(settled) === JSON.stringify(again), "repeat submit changed the result");
  check(settled.kind === "practice-result" && settled.solution === SOLUTION, `solution=${String(settled.solution)}`);
  check(settled.passed === true && settled.assisted === false, `pass assisted=${String(settled.assisted)}`);
  check(settled.hasNextProblem === false, "last result suggested another question");
  const shipGraph = await loadGraph(dir);
  check(shipGraph.propositions.find((item) => item.id === "prop-ship")?.status === "stable", "unaided pass did not stabilize");
  check(shipGraph.practice.filter((item) => item.propositionId === "prop-ship").length === 1, "practice was recorded twice");
  const opened = await readStudy(dir, String(ship.id));
  check(JSON.stringify(opened) === JSON.stringify(settled), "second open changed the result");
  await rejects(
    actStudy(dir, String(ship.id), { ...action, requestId: "req-stale", revision: 1, answer: "另一份" }, { complete }),
    409,
  );

  const hinted = await startStudy(dir, { mode: "practice", propositionIds: ["prop-hint"] }, { complete });
  const withHint = await act(dir, hinted, { type: "hint", promptId: String(hinted.promptId) });
  check(withHint.hint === "看看水面下的部分", "hint missing");
  check(!JSON.stringify(withHint).includes(SOLUTION), "hint view leaked the solution");
  const hintedResult = await act(dir, withHint, { type: "answer", promptId: String(withHint.promptId), answer: SOLUTION });
  check(hintedResult.assisted === true, "hinted pass was marked unaided");
  const hintGraph = await loadGraph(dir);
  check(hintGraph.propositions.find((item) => item.id === "prop-hint")?.status === "learning", "assisted pass became stable");

  const failing = await startStudy(dir, { mode: "practice", propositionIds: ["prop-fail"] }, { complete });
  const failed = await act(dir, failing, { type: "answer", promptId: String(failing.promptId), answer: "我想不起来" });
  check(failed.passed === false && failed.solution === SOLUTION, "forgotten item did not settle with the solution");
  const round = await act(dir, failed, { type: "next" });
  check(JSON.stringify(round.roundResults) === JSON.stringify([{ propositionId: "prop-fail", prompt: failed.prompt, passed: false, assisted: false }]), "round summary included unrelated results");
  const failGraph = await loadGraph(dir);
  check(failGraph.propositions.find((item) => item.id === "prop-fail")?.status === "learning", "failed practice stayed unknown");

  const leaving = await startStudy(dir, { mode: "practice", propositionIds: ["prop-leave"] }, { complete });
  const left = await act(dir, leaving, { type: "abandon" });
  check(left.kind === "practice-end", `abandon kind=${String(left.kind)}`);
  check(!JSON.stringify(left).includes(SOLUTION) && !JSON.stringify(left).includes("prop-leave"), "abandon unlocked the solution");
  const leftGraph = await loadGraph(dir);
  check(leftGraph.propositions.find((item) => item.id === "prop-leave")?.status === "unknown", "abandon changed status");
  check(!leftGraph.practice.some((item) => item.propositionId === "prop-leave"), "abandon wrote a practice");

  const breaking = await startStudy(dir, { mode: "practice", propositionIds: ["prop-break"] }, { complete });
  const graphFile = path.join(dir, GRAPH_FILE);
  const backup = await readFile(graphFile);
  await rm(graphFile);
  await mkdir(graphFile);
  const breakAction: StudyAction = {
    requestId: "req-break",
    revision: breaking.revision as number,
    type: "answer",
    promptId: String(breaking.promptId),
    answer: SOLUTION,
  };
  await rejects(actStudy(dir, String(breaking.id), breakAction, { complete }), 503);
  await rejects(readStudy(dir, String(breaking.id)), 503);
  await rm(graphFile, { recursive: true, force: true });
  await writeFile(graphFile, backup);
  const recovered = await actStudy(dir, String(breaking.id), breakAction, { complete });
  check(recovered.kind === "practice-result" && recovered.solution === SOLUTION, "retry did not reveal the original solution");
  const broken = await loadGraph(dir);
  check(broken.practice.filter((item) => item.propositionId === "prop-break").length === 1, "retry wrote two practice rows");
}

async function revisedGoalAndRecovery(dir: string): Promise<void> {
  await rejects(readStudy(dir, "../escape"), 400);

  const started = await startStudy(dir, { mode: "lesson", goal: "改目标后收成不卡死" }, { complete });
  const planned = await act(dir, started, { type: "answer", promptId: String(started.promptId), answer: "看水深" });
  const revised = await act(dir, planned, { type: "revise", text: "换目标节点" });
  const predicted = await act(dir, revised, { type: "continue" });
  const checked = await act(dir, predicted, { type: "answer", promptId: String(predicted.promptId), answer: "大船先靠" });
  const ended = await act(dir, checked, { type: "answer", promptId: String(checked.promptId), answer: "先靠 8 米" });
  check(ended.kind === "lesson-end", `revised goal ended kind=${String(ended.kind)}`);
  const saved = await act(dir, ended, { type: "save-claims" });
  check(saved.claimsSaved === true, "revised goalNodeId failed save-claims");

  // Simulate a permanent pending-batch error (missing proposition) and verify readStudy clears it instead of deadlocking.
  const stored = await loadSession(dir, String(saved.id));
  stored.pending = {
    requestId: "req-poison",
    fingerprint: "poison-fp",
    batch: {
      id: "batch-poison",
      sessionId: stored.id,
      operations: [
        {
          kind: "probe",
          propositionId: "prop-does-not-exist",
          question: "q",
          answer: "a",
          verdict: "gap",
          reason: "r",
        },
      ],
    },
  };
  await writeFile(sessionFile(dir, stored.id), `${JSON.stringify(stored)}\n`);
  await rejects(readStudy(dir, stored.id), 404);
  const recovered = await readStudy(dir, stored.id);
  check(recovered.kind === "lesson-end" && recovered.claimsSaved === true, "session remained deadlocked after permanent pending error");
}

// This contract fixture exercises non-empty retrieval while the graph shard is still a stub.
function fixturePriorContext(graph: Graph, query: PriorContextQuery): PriorContextResult {
  const matches = graph.topic === "port" && query.goal === "复用港口基础" && query.targetId === "prop-reuse-target"
    ? graph.propositions.filter(({ id }) => id === "prop-reuse-stable" || id === "prop-reuse-learning")
    : [];
  return {
    items: matches.map(({ id, text, status, evidence }) => ({
      id, text, status, evidenceSummary: evidence.join("；"), relation: "prerequisite",
    })),
    allowedExistingIds: matches.map(({ id }) => id),
    reusedStableIds: matches.filter(({ status }) => status === "stable").map(({ id }) => id),
  };
}

async function lessonWithPriorFixture(): Promise<typeof import("./lesson.ts")> {
  const lessonUrl = new URL("./lesson.ts?fixture=prior-context", import.meta.url);
  const realPriorUrl = new URL("../graph/prior-context.ts", import.meta.url);
  const source = `export { classifyCalibration } from ${JSON.stringify(realPriorUrl.href)};
    export const retrievePriorContext = ${fixturePriorContext.toString()};`;
  const fixtureUrl = "data:text/javascript," + encodeURIComponent(source);
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === lessonUrl.href && specifier === "../graph/prior-context.ts") {
        return { url: fixtureUrl, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    return await import(lessonUrl.href);
  } finally {
    hooks.deregister();
  }
}

async function crossSessionReuse(dir: string): Promise<void> {
  const fixture = await lessonWithPriorFixture();
  const target = "prop-reuse-target";
  const stable = "prop-reuse-stable";
  const learning = "prop-reuse-learning";
  const unrelated = "prop-reuse-unrelated";
  const graph = emptyGraph("port");
  const stableProp = { id: stable, text: PREREQUISITE_CLAIM, status: "stable" as const, evidence: ["上一课独立答对"] };
  graph.propositions.push(
    stableProp,
    { id: target, text: GOAL_CLAIM, status: "unknown", evidence: [] },
    { id: unrelated, text: OTHER, status: "stable", evidence: [] },
  );
  await saveGraph(dir, graph);
  const goal = "复用港口基础";
  const request = { mode: "lesson", goal, targetId: target } as const;
  let includeUnrelated = true;
  let priorInProbe: unknown;
  let priorInPlan: unknown;
  const model = async (prompt: string): Promise<string> => {
    const { task, payload } = modelRequest(prompt);
    if (task === "probe-question") priorInProbe = payload.knownPrerequisites;
    if (task === "make-plan" || task === "revise-plan") {
      if (task === "make-plan") priorInPlan = payload.knownPrerequisites;
      else check(!("knownPrerequisites" in payload), "revision sent stale prior context");
      const priorIds = task === "revise-plan"
        ? payload.text === "去掉已会" ? [] : [stable]
        : [stable, learning, ...(includeUnrelated ? [unrelated] : [])];
      return JSON.stringify({
        changeReason: "从可用水深继续",
        goalNodeId: target,
        nodes: [
          ...priorIds.map((id) => ({ id, label: id, text: "模型改写不得覆盖图谱原文", prerequisiteIds: [] })),
          { id: target, label: "港口调度", text: GOAL_CLAIM, prerequisiteIds: priorIds },
        ],
      });
    }
    return complete(prompt);
  };
  const started = await fixture.startStudy(dir, request, { complete: model });
  const query = { goal, targetId: target };
  const initial = fixturePriorContext(graph, query).items;
  check(JSON.stringify(priorInProbe) === JSON.stringify(initial), "probe did not send stable prior context");
  check(JSON.stringify(started.priorContext) === JSON.stringify(initial), "probe did not expose stable prior context");
  graph.propositions.push({ id: learning, text: "安全余量要纳入靠泊判断。", status: "learning", evidence: ["上一题靠提示"] });
  await saveGraph(dir, graph);
  const submitProbe = () => act(dir, started, { type: "answer", promptId: String(started.promptId), answer: "看水深" }, model, fixture.actStudy);
  await rejects(submitProbe(), 503, "计划带进了无关命题");
  includeUnrelated = false;
  let view = await submitProbe();
  const refreshed = fixturePriorContext(graph, query).items;
  check(JSON.stringify(priorInPlan) === JSON.stringify(refreshed), "plan did not refresh the graph after starting the lesson");
  check(JSON.stringify(view.priorContext) === JSON.stringify(refreshed), "plan view lost the refreshed context");
  const planned = (view.plan as PlanView).nodes;
  check(planned.some((node) => node.id === stable && node.reused && node.state === "held"), "stable prior did not become reused and held");
  check(planned.some((node) => node.id === learning && !node.reused && node.state === "pending"), "unsteady prior was treated as held");

  const savedGraph = await loadGraph(dir);
  savedGraph.topic = "prior no longer returned";
  await saveGraph(dir, savedGraph);
  view = await act(dir, view, { type: "revise", text: "保留稳定前置" }, model, fixture.actStudy);
  check(!("priorContext" in view), "revision kept stale projected context");
  check((view.plan as PlanView).nodes.some((node) => node.id === stable && node.reused), "revision lost the formerly accepted stable ID");
  const dropped = await act(dir, view, { type: "revise", text: "去掉已会" }, model, fixture.actStudy);
  check(dropped.requiresPlanConfirmation === true, "discarding a reused stable step skipped confirmation");
  view = await act(dir, dropped, { type: "continue" }, model, fixture.actStudy);
  check(view.kind === "predict" && currentId(view) === target, "reused stable prerequisite was re-taught");
  view = await act(dir, view, { type: "answer", promptId: String(view.promptId), answer: "先看吃水" }, model, fixture.actStudy);
  view = await act(dir, view, { type: "answer", promptId: String(view.promptId), answer: "先靠 8 米" }, model, fixture.actStudy);
  const saved = await act(dir, view, { type: "save-claims" }, model, fixture.actStudy);
  const finalGraph = await loadGraph(dir);
  check(saved.claimsSaved === true && finalGraph.propositions.length === graph.propositions.length, "saving duplicated an existing proposition");
  check(finalGraph.propositions.find((node) => node.id === stable)?.text === stableProp.text, "saving rewrote a graph proposition");
  check(finalGraph.dependencies.some((edge) => edge.prerequisiteId === stable && edge.targetId === target), "saving lost the reused dependency");
  check(!finalGraph.reasoning.some((step) => step.propositionId === stable), "saving attributed new teaching to a skipped step");
}

async function splitStepsAndCheckCalibration(dir: string): Promise<void> {
  const goal = "draft-goal-port";
  const repair = "draft-prereq-port";
  const depth: DraftNode = { id: "draft-depth", label: "水深", text: "水深是水面到河底的垂直距离。", prerequisiteIds: [] };
  const margin: DraftNode = { id: "draft-margin", label: "余量", text: "靠泊须留出船底安全余量。", prerequisiteIds: [] };
  const first = { id: "draft-window", label: "水深窗口", text: "潮位能改变可用水深。", prerequisiteIds: [depth.id] };
  const second = { id: "draft-clearance", label: "净空", text: "从可用水深扣除吃水可得船底净空。" };
  const graph = emptyGraph("split");
  graph.propositions.push({ id: "draft-occupied", text: "已保留的命题。", status: "stable", evidence: [] });
  await saveGraph(dir, graph);
  let subNodes: unknown[] = [first, second];
  const calls = new Map<string, Record<string, unknown>>();
  const model = async (prompt: string): Promise<string> => {
    const { task, payload } = modelRequest(prompt);
    calls.set(task, payload);
    if (task === "make-plan") {
      return JSON.stringify({
        changeReason: "先比较可用水深",
        goalNodeId: goal,
        nodes: [
          depth,
          margin,
          { id: repair, label: "靠泊顺序", text: PREREQUISITE_CLAIM, prerequisiteIds: [depth.id, margin.id] },
          { id: goal, label: "港口调度", text: GOAL_CLAIM, prerequisiteIds: [repair] },
        ],
      });
    }
    if (task === "split-step") return JSON.stringify({ changeReason: "先算清净空", subNodes });
    return complete(prompt);
  };
  const answer = (view: Record<string, unknown>, value: string, extra: Partial<StudyAction> = {}) =>
    act(dir, view, { ...extra, type: "answer", promptId: String(view.promptId), answer: value }, model);
  let view = await startStudy(dir, { mode: "lesson", goal: "拆开靠泊前置" }, { complete: model });
  await rejects(act(dir, view, { type: "split-step", promptId: String(view.promptId) }, model), 409);
  view = await answer(view, "看水深");
  await rejects(act(dir, view, { type: "split-step" }, model), 409);
  for (const id of [depth.id, margin.id, repair]) {
    view = await act(dir, view, { type: "revise", text: `已会 ${id}` }, model);
  }
  view = await act(dir, view, { type: "continue" }, model);
  await rejects(act(dir, view, { type: "split-step", promptId: "stale" }, model), 409);
  check(!calls.has("split-step"), "invalid phase or stale prompt reached the splitter");
  view = await answer(view, "凭船长猜");
  view = await answer(view, "不会", { confidence: "high", thinking: "  我把船长当作吃水。  " });
  const retry = calls.get("retry-check");
  check(retry?.calibration === "overconfident" && retry.confidence === "high" && retry.thinking === "我把船长当作吃水。", "retry lost the overconfident misconception");
  view = await answer(view, "还是不会", { confidence: "high", thinking: "  我只看潮位。  " });
  const repairCall = calls.get("repair-question");
  check(repairCall?.calibration === "overconfident" && repairCall.thinking === "我只看潮位。", "repair lost the overconfident misconception");
  check(view.kind === "repair" && currentId(view) === repair, "split fixture did not reach repair");

  const split = { type: "split-step", requestId: "req-repair-split", promptId: String(view.promptId), text: "  净空是什么意思？  " } as const;
  const before = view;
  for (const invalid of [
    [],
    [first, second, { ...second, id: "draft-third" }],
    [{ ...first, id: "prop-not-draft" }],
    [{ ...first, id: "draft-occupied" }],
    [{ ...first, id: depth.id }],
    [first, { ...second, id: first.id }],
    [{ ...first, prerequisiteIds: [repair] }],
    [{ ...first, prerequisiteIds: [second.id] }, second],
  ]) {
    subNodes = invalid;
    await rejects(act(dir, before, split, model), 503, "计划不成立");
  }
  check(JSON.stringify(await readStudy(dir, String(before.id))) === JSON.stringify(before), "rejected split changed the lesson");
  subNodes = [first, second];
  view = await act(dir, before, split, model);
  check(JSON.stringify(await act(dir, before, split, model)) === JSON.stringify(view), "retrying the split inserted steps twice");
  const splitCall = calls.get("split-step");
  check(splitCall?.reason === "净空是什么意思？" && (splitCall.currentNode as DraftNode).id === repair, "split missed the reason or current claim");
  check((splitCall?.prerequisites as DraftNode[]).map(({ id }) => id).join(",") === [depth.id, margin.id].join(","), "split missed the original prerequisites");
  const plan = view.plan as PlanView;
  const idsBefore = (id: string) => plan.nodes.find((node) => node.id === id)?.prerequisiteIds.join(",");
  check(plan.version === (before.plan as PlanView).version + 1 && plan.changeReason === "先算清净空", "split did not advance the plan version");
  check(idsBefore(first.id) === depth.id && idsBefore(second.id) === first.id && idsBefore(repair) === [margin.id, second.id].join(","), "split did not wire the new chain and untouched prerequisite");
  check(view.kind === "predict" && currentId(view) === first.id && calls.get("predict-question")?.claim === first.text, "split did not teach the first new premise");
  check(view.promptId !== before.promptId && !("explanation" in view) && JSON.stringify(view.transcript).includes("先算清净空"), "split did not publish a fresh prompt and reason");

  view = await answer(view, "先找潮位");
  view = await answer(view, "先比较吃水", { confidence: "low", thinking: "  水深随潮位上升。 " });
  check(view.kind === "predict" && currentId(view) === second.id, "clearing the first split step skipped the second");
  view = await answer(view, "算船底距");
  view = await answer(view, "先比较吃水", { confidence: "medium", thinking: " 扣掉吃水就是净空。 " });
  check(view.kind === "predict" && currentId(view) === repair, "clearing the split steps skipped the original repair");
  view = await answer(view, "再比较余量");
  view = await answer(view, "先比较吃水", { confidence: "high" });
  check(view.kind === "check" && currentId(view) === goal, "clearing the repair did not resume the blocked goal");

  const single = { id: "draft-safety-window", label: "安全窗口", text: "净空达到余量时才能通过。" };
  subNodes = [single];
  view = await act(dir, view, { type: "split-step", promptId: String(view.promptId) }, model);
  const singleNodes = (view.plan as PlanView).nodes;
  check(view.kind === "predict" && currentId(view) === single.id, "splitting a check did not publish its new prediction");
  check(singleNodes.find(({ id }) => id === single.id)?.prerequisiteIds.join(",") === repair, "single split did not inherit the original prerequisite");
  check(calls.get("split-step")?.reason === "这一步跨度太大，请拆出前置小步", "split without a learner reason missed the default");
  view = await answer(view, "先看净空");
  view = await answer(view, "先比较吃水", { confidence: "high" });
  check(view.kind === "predict" && currentId(view) === goal, "clearing the single split did not return to the original step");
  view = await answer(view, "按窗口靠泊");
  view = await answer(view, "先靠 8 米", { confidence: "high" });
  await rejects(act(dir, view, { type: "split-step", promptId: String(view.promptId) }, model), 409);
  const stored = await loadSession(dir, String(view.id));
  const records = stored.lesson?.records.filter((record) => record.kind === "checked-step");
  check(records?.length === 5, "failed checks created checked-step records");
  check(records?.[0]?.calibration === "fragile" && records[0].thinking === "水深随潮位上升。" && records[0].confidence === "low", "fragile check was not saved on the lesson");
  check(records?.[1]?.calibration === "calibrated", "calibrated check was not saved on the lesson");
  const saved = await act(dir, view, { type: "save-claims" }, model);
  const savedGraph = await loadGraph(dir);
  const idsByText = new Map(savedGraph.propositions.map(({ id, text }) => [text, id]));
  const step = (text: string) => savedGraph.reasoning.find((row) => row.propositionId === idsByText.get(text));
  check(saved.claimsSaved === true && savedGraph.dependencies.length === 6, "split plan could not be saved as a graph");
  check(step(first.text)?.prerequisiteIds?.[0] === idsByText.get(depth.text) && step(second.text)?.prerequisiteIds?.[0] === idsByText.get(first.text), "saved split claims lost their dependency chain");
  check(step(first.text)?.thinking === "水深随潮位上升。" && step(first.text)?.confidence === "low", "graph lost the fragile check evidence");
  check(step(second.text)?.thinking === "扣掉吃水就是净空。" && step(second.text)?.confidence === "medium", "graph lost the calibrated check evidence");
  check(savedGraph.propositions.find((node) => node.text === first.text)?.evidence.some((item) => item.includes("[fragile]")) === true, "graph missed the fragile calibration tag");
}

async function adaptiveHintAndPracticeCalibration(dir: string): Promise<void> {
  const graph = emptyGraph("adaptive");
  graph.propositions.push({ id: "prop-hint", text: SHIP, status: "unknown", evidence: [] });
  await saveGraph(dir, graph);
  const start = () => startStudy(dir, { mode: "practice", propositionIds: ["prop-hint"] }, { complete });
  let hintAttempts = 0;
  let hintReply: unknown = "先比较两艘船的吃水约束";
  const grades: Record<string, unknown>[] = [];
  const model = async (prompt: string): Promise<string> => {
    const { task, payload } = modelRequest(prompt);
    if (task === "practice-hint") {
      hintAttempts += 1;
      check(payload.baseHint === "看看水面下的部分" && !("solution" in payload), "adaptive hint missed the base hint or received the solution");
      if (hintAttempts === 1) check(payload.answer === "先看船长" && payload.thinking === "水位偏低", "adaptive hint missed the trimmed draft");
      if (hintReply instanceof Error) throw hintReply;
      return JSON.stringify({ hint: hintReply });
    }
    if (task === "grade-practice") grades.push(payload);
    return complete(prompt);
  };
  let view = await start();
  await rejects(act(dir, view, { type: "split-step", promptId: String(view.promptId) }, model), 409);
  const hint = (draft: Partial<StudyAction>) => act(dir, view, { ...draft, type: "hint", promptId: String(view.promptId) }, model);
  view = await hint({ answer: "  ", thinking: "  " });
  check(view.hint === "看看水面下的部分" && hintAttempts === 0, "empty hint request called the model");
  view = await hint({ answer: " 先看船长 ", thinking: " 水位偏低 " });
  check(view.hint === hintReply, "adaptive hint did not replace the original clue");
  for (const invalid of [SOLUTION.split("").join(" "), " ", {}, new Error("unavailable")]) {
    hintReply = invalid;
    view = await hint({ thinking: "还是没想通" });
    check(view.hint === "看看水面下的部分" && !JSON.stringify(view).includes(SOLUTION), "invalid adaptive hint did not safely fall back");
  }
  check(hintAttempts === 5, "draft thinking alone did not trigger hint adaptation");

  for (const { answer, confidence, calibration } of [
    { answer: SOLUTION, confidence: "low", calibration: "fragile" },
    { answer: "只按到达顺序", confidence: "high", calibration: "overconfident" },
    { answer: SOLUTION, confidence: "high", calibration: "calibrated" },
  ] as const) {
    const prompt = { type: "answer", promptId: String(view.promptId), answer, thinking: "  比较吃水限制。  ", confidence } as const;
    const result = await act(dir, view, prompt, model);
    const graded = grades.at(-1);
    check(graded?.thinking === "比较吃水限制。" && graded.confidence === confidence, "practice grader missed learner thinking or confidence");
    check(result.calibration === calibration && result.thinking === "比较吃水限制。" && result.confidence === confidence, "practice result lost its calibration data");
    check(result.assisted === ("hint" in view), "adaptive hint changed the assisted flag");
    check(JSON.stringify(await readStudy(dir, String(view.id))) === JSON.stringify(result), "practice calibration changed on reopen");
    const saved = (await loadGraph(dir)).practice.find((item) => item.sessionId === view.id);
    check(saved?.calibration === calibration && saved.thinking === result.thinking && saved.confidence === confidence, "practice calibration data did not reach the graph");
    if (calibration !== "calibrated") view = await start();
  }
}

async function auditEdgeCases(dir: string): Promise<void> {
  // 1. Adaptive hint must not disclose proposition text, source quote, or case-variant solution.
  const quoteSecret = "Secret Source Quote Alpha";
  const graph = emptyGraph("audit-edge");
  graph.propositions.push(
    {
      id: "prop-secret-claim",
      text: "主张-靠泊吃水规则",
      status: "learning",
      evidence: [],
      sources: [{ documentId: "doc-1", page: 1, quote: quoteSecret, annotationId: "ann-1" }],
    },
    { id: "prop-cycle-child", text: "下游依赖命题", status: "stable", evidence: [] },
    { id: "prop-cycle-parent", text: "上游目标命题", status: "unknown", evidence: [] },
    { id: "prop-reused-stable", text: "历史已掌握的前置原理", status: "stable", evidence: ["已掌握"] },
  );
  graph.dependencies.push({ id: "dep-1", prerequisiteId: "prop-cycle-parent", targetId: "prop-cycle-child" });
  await saveGraph(dir, graph);

  let leakHint = "提示里藏了 主张-靠泊吃水规则";
  const hintModel = async (prompt: string): Promise<string> => {
    const { task } = modelRequest(prompt);
    if (task === "practice-hint") return JSON.stringify({ hint: leakHint });
    return complete(prompt);
  };
  let practiceView = await startStudy(dir, { mode: "practice", propositionIds: ["prop-secret-claim"] }, { complete: hintModel });
  for (const leaky of [
    "不要忘了 主张-靠泊吃水规则",
    "不要忘了 主张\\-靠泊吃水规则",
    "[Secret Source Quote Alpha](https://example.com)",
    `参考原文 ${quoteSecret.toLowerCase()}`,
    `答案是 **${SOLUTION.toUpperCase()}**`,
  ]) {
    leakHint = leaky;
    practiceView = await act(dir, practiceView, { type: "hint", promptId: String(practiceView.promptId), thinking: "卡住了" }, hintModel);
    check(practiceView.hint === "看看水面下的部分", `adaptive hint leaked secret: ${String(practiceView.hint)}`);
  }

  // 1b. Legacy persisted practice session whose stored base hint leaks a secret must be sanitized on hint and reopen.
  const legacyPractice = await loadSession(dir, String(practiceView.id));
  if (legacyPractice.practice?.problem) {
    legacyPractice.practice.problem.hint = `旧提示泄露了 ${SOLUTION}`;
    delete (legacyPractice.practice.problem as { baseHint?: string }).baseHint;
    legacyPractice.practice.problem.hintShown = true;
    await writeFile(sessionFile(dir, legacyPractice.id), `${JSON.stringify(legacyPractice)}\n`);
  }
  const reopenedLegacy = await readStudy(dir, legacyPractice.id);
  check(typeof reopenedLegacy.hint === "string" && !String(reopenedLegacy.hint).includes(SOLUTION), "reopened legacy session disclosed leaky hint");
  const hintedLegacy = await act(dir, reopenedLegacy, { type: "hint", promptId: String(reopenedLegacy.promptId) }, hintModel);
  check(typeof hintedLegacy.hint === "string" && !String(hintedLegacy.hint).includes(SOLUTION), "legacy hint action disclosed leaky baseHint");

  // 1c. Even if a legacy problem's solution appears inside SAFE_HINT_FALLBACK itself (e.g. "关键条件"), never return it,
  //     and a first hint request that suppresses the hint must NOT mark the subsequent answer as assisted.
  const freshCollision = await startStudy(dir, { mode: "practice", propositionIds: ["prop-secret-claim"] }, { complete: hintModel });
  const collisionPractice = await loadSession(dir, String(freshCollision.id));
  if (collisionPractice.practice?.problem) {
    collisionPractice.practice.problem.solution = "关键条件";
    collisionPractice.practice.problem.hint = "旧提示包含 关键条件";
    delete (collisionPractice.practice.problem as { baseHint?: string }).baseHint;
    collisionPractice.practice.problem.hintShown = false;
    await writeFile(sessionFile(dir, collisionPractice.id), `${JSON.stringify(collisionPractice)}\n`);
  }
  const hintedCollision = await act(dir, freshCollision, { type: "hint", promptId: String(freshCollision.promptId) }, hintModel);
  check(!("hint" in hintedCollision), `fallback disclosed colliding solution on hint action: ${String(hintedCollision.hint)}`);
  const collisionAnswered = await act(
    dir,
    hintedCollision,
    { type: "answer", promptId: String(hintedCollision.promptId), answer: "关键条件", confidence: "high" },
    hintModel,
  );
  check(collisionAnswered.passed === true && collisionAnswered.assisted === false, "suppressed hint wrongly marked answer as assisted");
  const reopenCollision = await loadSession(dir, String(legacyPractice.id));
  if (reopenCollision.practice?.problem) {
    reopenCollision.practice.problem.solution = "关键条件";
    reopenCollision.practice.problem.hint = "旧提示包含 关键条件";
    delete (reopenCollision.practice.problem as { baseHint?: string }).baseHint;
    reopenCollision.practice.problem.hintShown = true;
    await writeFile(sessionFile(dir, reopenCollision.id), `${JSON.stringify(reopenCollision)}\n`);
  }
  const reopenedCollision = await readStudy(dir, reopenCollision.id);
  check(!("hint" in reopenedCollision), `fallback disclosed colliding solution on reopen: ${String(reopenedCollision.hint)}`);

  // 2. Reused stable proposition chosen as free-goal goalNodeId must NEVER be marked reused/skipped.
  const freeGoalModel = async (prompt: string): Promise<string> => {
    const { task } = modelRequest(prompt);
    if (task === "make-plan") {
      return JSON.stringify({
        changeReason: "直接复盘前置原理",
        goalNodeId: "prop-reused-stable",
        nodes: [{ id: "prop-reused-stable", label: "前置原理", text: "历史已掌握的前置原理", prerequisiteIds: [] }],
      });
    }
    return complete(prompt);
  };
  const freeLesson = await startStudy(dir, { mode: "lesson", goal: "重温历史已掌握的前置原理" }, { complete: freeGoalModel });
  const freePlanned = await act(dir, freeLesson, { type: "answer", promptId: String(freeLesson.promptId), answer: "还不太确定" }, freeGoalModel);
  const freeNodes = (freePlanned.plan as PlanView).nodes;
  check(!freeNodes.some((n) => n.id === "prop-reused-stable" && n.reused), "goalNodeId was erroneously marked reused");
  const freeStarted = await act(dir, freePlanned, { type: "continue" }, freeGoalModel);
  check(freeStarted.kind === "predict", `free-goal lesson skipped teaching: ${String(freeStarted.kind)}`);

  // 3. split-step must reject duplicate text or text that aliases an existing graph dependent (which would cause 409 cycle on save-claims).
  let splitSubText = "上游目标命题";
  const splitCycleModel = async (prompt: string): Promise<string> => {
    const { task } = modelRequest(prompt);
    if (task === "make-plan") {
      return JSON.stringify({
        changeReason: "先学上游目标命题",
        goalNodeId: "prop-cycle-parent",
        nodes: [{ id: "prop-cycle-parent", label: "上游目标", text: "上游目标命题", prerequisiteIds: [] }],
      });
    }
    if (task === "split-step") {
      return JSON.stringify({
        changeReason: "拆一步",
        subNodes: [{ id: "draft-bad-sub", label: "坏拆分", text: splitSubText }],
      });
    }
    return complete(prompt);
  };
  let cyc = await startStudy(dir, { mode: "lesson", goal: "学上游目标命题", targetId: "prop-cycle-parent" }, { complete: splitCycleModel });
  cyc = await act(dir, cyc, { type: "answer", promptId: String(cyc.promptId), answer: "不确定" }, splitCycleModel);
  cyc = await act(dir, cyc, { type: "continue" }, splitCycleModel);
  // 3a: duplicate of current node text
  splitSubText = "上游目标命题";
  await rejects(act(dir, cyc, { type: "split-step", promptId: String(cyc.promptId) }, splitCycleModel), 503);
  // 3b: aliases existing graph child that depends on prop-cycle-parent -> would cycle on save-claims
  splitSubText = "下游依赖命题";
  await rejects(act(dir, cyc, { type: "split-step", promptId: String(cyc.promptId) }, splitCycleModel), 503);
  // 3c: clean distinct split succeeds and saves cleanly
  splitSubText = "全新且无环的前置小步陈述";
  cyc = await act(dir, cyc, { type: "split-step", promptId: String(cyc.promptId) }, splitCycleModel);
  cyc = await act(dir, cyc, { type: "answer", promptId: String(cyc.promptId), answer: "预测1" }, splitCycleModel);
  cyc = await act(dir, cyc, { type: "answer", promptId: String(cyc.promptId), answer: "先靠 8 米" }, splitCycleModel);
  cyc = await act(dir, cyc, { type: "answer", promptId: String(cyc.promptId), answer: "预测2" }, splitCycleModel);
  cyc = await act(dir, cyc, { type: "answer", promptId: String(cyc.promptId), answer: "先靠 8 米" }, splitCycleModel);
  const savedCyc = await act(dir, cyc, { type: "save-claims" }, splitCycleModel);
  check(savedCyc.claimsSaved === true, "clean split-step lesson failed to save");

  // 4. installPlan across revisePlan: inserting an unheld prerequisite before reused chain must clear stale held/reused cascading;
  //    free-goal revisePlan dropping a graph goalNodeId must remap unwritten probe so dropped stable node is NOT demoted;
  //    confirming lesson.proposed succeeds even when proposed graph ID falls outside top-6; duplicate prerequisiteIds dedupe cleanly for split-step.
  const subDir = path.join(dir, "revise-edges");
  const g2 = emptyGraph("revise-edges");
  g2.propositions.push(
    { id: "prop-chain-a", text: "链式前置甲原理", status: "stable", evidence: ["独立答对"] },
    { id: "prop-chain-b", text: "链式前置乙原理", status: "stable", evidence: ["独立答对"] },
    { id: "prop-alt-learn", text: "链式替代学习命题", status: "learning", evidence: ["学习中"] },
  );
  await saveGraph(subDir, g2);
  let revMode = "prepend-unheld";
  const revModel = async (prompt: string): Promise<string> => {
    const { task } = modelRequest(prompt);
    if (task === "make-plan") {
      return JSON.stringify({
        changeReason: "复用链式前置",
        goalNodeId: "draft-chain-goal",
        nodes: [
          { id: "prop-chain-a", label: "甲", text: "链式前置甲原理", prerequisiteIds: [] },
          { id: "prop-chain-b", label: "乙", text: "链式前置乙原理", prerequisiteIds: ["prop-chain-a", "prop-chain-a"] },
          { id: "draft-chain-goal", label: "终", text: "链式终极目标结论", prerequisiteIds: ["prop-chain-b", "prop-chain-b"] },
        ],
      });
    }
    if (task === "revise-plan") {
      if (revMode === "prepend-unheld") {
        return JSON.stringify({
          changeReason: "先补前置",
          goalNodeId: "draft-chain-goal",
          nodes: [
            { id: "draft-pre", label: "更早前置", text: "链式更早前置概念", prerequisiteIds: [] },
            { id: "prop-chain-a", label: "甲", text: "链式前置甲原理", prerequisiteIds: ["draft-pre"] },
            { id: "prop-chain-b", label: "乙", text: "链式前置乙原理", prerequisiteIds: ["prop-chain-a"] },
            { id: "draft-chain-goal", label: "终", text: "链式终极目标结论", prerequisiteIds: ["prop-chain-b"] },
          ],
        });
      }
      if (revMode === "swap-to-alt") {
        return JSON.stringify({
          changeReason: "改用替代学习命题",
          goalNodeId: "draft-chain-goal",
          nodes: [
            { id: "prop-alt-learn", label: "替代", text: "链式替代学习命题", prerequisiteIds: [] },
            { id: "draft-chain-goal", label: "终", text: "链式终极目标结论", prerequisiteIds: ["prop-alt-learn"] },
          ],
        });
      }
    }
    if (task === "split-step") {
      return JSON.stringify({ changeReason: "拆出一步", subNodes: [{ id: "draft-dedup-sub", label: "拆步", text: "去重后拆出的小步" }] });
    }
    return complete(prompt);
  };
  let rv = await startStudy(subDir, { mode: "lesson", goal: "学习链式前置与链式替代命题" }, { complete: revModel });
  rv = await act(subDir, rv, { type: "answer", promptId: String(rv.promptId), answer: "不清楚" }, revModel);
  const beforeRev = (rv.plan as PlanView).nodes;
  check(
    beforeRev.some((n) => n.id === "prop-chain-a" && n.reused && n.state === "held") &&
      beforeRev.some((n) => n.id === "prop-chain-b" && n.reused && n.state === "held"),
    "initial reused chain did not mark both reused/held",
  );
  // 4a: prepend unheld draft-pre before prop-chain-a -> neither prop-chain-a nor prop-chain-b may stay held/reused!
  revMode = "prepend-unheld";
  const afterPrepend = await act(subDir, rv, { type: "revise", text: "先补前置" }, revModel);
  const prepNodes = (afterPrepend.plan as PlanView).nodes;
  check(
    prepNodes.every((n) => !n.reused && n.state === "pending"),
    `stale held/reused leaked after prepending unheld prereq: ${JSON.stringify(prepNodes)}`,
  );

  // 4b: duplicate prerequisiteIds (including legacy persisted duplicates on disk) are deduplicated so split-step succeeds
  let rv3 = await startStudy(subDir, { mode: "lesson", goal: "学习链式前置与链式替代命题" }, { complete: revModel });
  rv3 = await act(subDir, rv3, { type: "answer", promptId: String(rv3.promptId), answer: "不清楚" }, revModel);
  rv3 = await act(subDir, rv3, { type: "continue" }, revModel);
  const storedLegacyDup = await loadSession(subDir, String(rv3.id));
  const goalNode = storedLegacyDup.lesson?.nodes.find((n) => n.id === "draft-chain-goal");
  if (goalNode) {
    goalNode.prerequisiteIds = ["prop-chain-b", "prop-chain-b"];
    await writeFile(sessionFile(subDir, storedLegacyDup.id), `${JSON.stringify(storedLegacyDup)}\n`);
  }
  rv3 = await act(subDir, rv3, { type: "split-step", promptId: String(rv3.promptId) }, revModel);
  check(rv3.kind === "predict" && currentId(rv3) === "draft-dedup-sub", "split-step failed on legacy duplicate prerequisites");

  // 4c: confirm lesson.proposed after proposed graph ID falls outside top-6 of retrievePriorContext
  let rv2 = await startStudy(subDir, { mode: "lesson", goal: "学习链式前置与链式替代命题" }, { complete: revModel });
  rv2 = await act(subDir, rv2, { type: "answer", promptId: String(rv2.promptId), answer: "不清楚" }, revModel);
  revMode = "swap-to-alt";
  rv2 = await act(subDir, rv2, { type: "revise", text: "换替代命题" }, revModel);
  check(rv2.requiresPlanConfirmation === true, "dropping reused nodes did not request confirmation");
  const flooded = await loadGraph(subDir);
  for (let i = 0; i < 8; i += 1) {
    flooded.propositions.push({
      id: `prop-flood-${String(i)}`,
      text: `学习链式前置与链式替代命题高分项${String(i)}`,
      status: "stable",
      evidence: [],
    });
  }
  await saveGraph(subDir, flooded);
  rv2 = await act(subDir, rv2, { type: "revise", text: "确认" }, revModel);
  check((rv2.plan as PlanView).nodes.some((n) => n.id === "prop-alt-learn"), "confirming proposed plan failed when ID left top-6");

  // 4d: free-goal revise dropping an existing graph goalNodeId must NOT demote the dropped graph proposition on save-claims
  const dropDir = path.join(dir, "drop-goal");
  const g3 = emptyGraph("drop-goal");
  g3.propositions.push({ id: "prop-drop-stable", text: "保留稳定的既有原理", status: "stable", evidence: ["独立答对"] });
  await saveGraph(dropDir, g3);
  const dropModel = async (prompt: string): Promise<string> => {
    const { task } = modelRequest(prompt);
    if (task === "make-plan") {
      return JSON.stringify({
        changeReason: "先看既有原理",
        goalNodeId: "prop-drop-stable",
        nodes: [{ id: "prop-drop-stable", label: "既有", text: "保留稳定的既有原理", prerequisiteIds: [] }],
      });
    }
    if (task === "revise-plan") {
      return JSON.stringify({
        changeReason: "改学新主题",
        goalNodeId: "draft-fresh-goal",
        nodes: [{ id: "draft-fresh-goal", label: "新目标", text: "全新的独立学习目标", prerequisiteIds: [] }],
      });
    }
    return complete(prompt);
  };
  let dg = await startStudy(dropDir, { mode: "lesson", goal: "重温保留稳定的既有原理" }, { complete: dropModel });
  dg = await act(dropDir, dg, { type: "answer", promptId: String(dg.promptId), answer: "答偏了" }, dropModel);
  dg = await act(dropDir, dg, { type: "revise", text: "改学新主题" }, dropModel);
  dg = await act(dropDir, dg, { type: "continue" }, dropModel);
  dg = await act(dropDir, dg, { type: "answer", promptId: String(dg.promptId), answer: "预测" }, dropModel);
  dg = await act(dropDir, dg, { type: "answer", promptId: String(dg.promptId), answer: "先靠 8 米" }, dropModel);
  const dgSaved = await act(dropDir, dg, { type: "save-claims" }, dropModel);
  check(dgSaved.claimsSaved === true, "revised free-goal lesson failed to save");
  const g3After = await loadGraph(dropDir);
  check(
    g3After.propositions.find((p) => p.id === "prop-drop-stable")?.status === "stable",
    "dropped existing goalNodeId was wrongly demoted on save-claims",
  );
  check(
    Boolean(g3After.propositions.find((p) => p.text === "全新的独立学习目标")?.evidence.some((e) => e.startsWith("probe "))),
    "remapped probe did not land on the revised goal proposition",
  );
}

function nodeLabels(view: Record<string, unknown>): string[] {
  const plan = view.plan as { nodes?: Array<{ label: string }> } | undefined;
  return (plan?.nodes ?? []).map((node) => node.label);
}

function nodeState(view: Record<string, unknown>, id: string): string | undefined {
  const plan = view.plan as { nodes?: Array<{ id: string; state: string }> } | undefined;
  return plan?.nodes?.find((node) => node.id === id)?.state;
}

function currentId(view: Record<string, unknown>): string | undefined {
  const plan = view.plan as { currentNodeId?: string | null } | undefined;
  return plan?.currentNodeId ?? undefined;
}

async function gradeHintGuard(dir: string): Promise<void> {
  const spoiled = sanitizeGradeCheck({
    hint: GOAL_CLAIM.slice(0, 8),
    earliestStepId: "not-a-step",
    propositionText: GOAL_CLAIM,
    explanation: "先看解释：吃水更深的先靠。",
    stepIds: ["reason-seed"],
  });
  check(spoiled.hint === "" && spoiled.earliestStepId === "", `spoiler hint kept ${JSON.stringify(spoiled)}`);
  const explained = sanitizeGradeCheck({
    hint: "先看解释：吃水更深",
    earliestStepId: "reason-seed",
    propositionText: GOAL_CLAIM,
    explanation: "先看解释：吃水更深的先靠。",
    stepIds: ["reason-seed"],
  });
  check(explained.hint === "" && explained.earliestStepId === "reason-seed", `explanation hint kept ${JSON.stringify(explained)}`);
  const kept = sanitizeGradeCheck({
    hint: "先看限制",
    earliestStepId: "reason-seed",
    propositionText: GOAL_CLAIM,
    explanation: "先看解释：吃水更深的先靠。",
    stepIds: ["reason-seed"],
  });
  check(kept.hint === "先看限制" && kept.earliestStepId === "reason-seed", `short hint dropped ${JSON.stringify(kept)}`);
  check(sanitizeGradeCheck({
    hint: "看".repeat(121),
    earliestStepId: "reason-seed",
    propositionText: GOAL_CLAIM,
    explanation: "",
    stepIds: ["reason-seed"],
  }).hint === "", "121-character hint was kept");

  const model = async (prompt: string): Promise<string> => {
    const { task, payload } = modelRequest(prompt);
    if (task === "grade-check") {
      const answer = typeof payload.answer === "string" ? payload.answer : "";
      const steps = Array.isArray(payload.steps) ? payload.steps as Array<{ id?: string }> : [];
      if (answer === "剧透回答") {
        return JSON.stringify({
          passed: false,
          reason: "内部日志不回页面",
          missingPrerequisiteId: "draft-prereq-port",
          earliestStepId: "not-a-step",
          hint: GOAL_CLAIM.slice(0, 8),
        });
      }
      if (answer === "短提示回答") {
        return JSON.stringify({
          passed: false,
          reason: "内部日志不回页面",
          missingPrerequisiteId: "draft-prereq-port",
          earliestStepId: typeof steps[0]?.id === "string" ? steps[0].id : "",
          hint: "先看限制",
        });
      }
    }
    return complete(prompt);
  };

  async function reachCheck(home: string): Promise<Record<string, unknown>> {
    await mkdir(home, { recursive: true });
    let view = await startStudy(home, { mode: "lesson", goal: "空图开课" }, { complete: model });
    view = await act(home, view, {
      type: "answer",
      promptId: String(view.promptId),
      answer: "要看船的深浅",
      thinking: "因为航道水深有限",
      confidence: "low",
    }, model);
    view = await act(home, view, { type: "revise", text: "已会 draft-prereq-port" }, model);
    view = await act(home, view, { type: "continue" }, model);
    view = await act(home, view, { type: "answer", promptId: String(view.promptId), answer: "我猜错了" }, model);
    check(view.kind === "check", `grade setup kind=${String(view.kind)}`);
    const graph = await loadGraph(home);
    graph.propositions.push({ id: "prop-seed", text: "种子命题不出现在提示里", status: "learning", evidence: [] });
    graph.reasoning.push({ id: "reason-seed", propositionId: "prop-seed", because: "种子理由不进提示", source: "teach" });
    await saveGraph(home, graph);
    return view;
  }

  let spoilerView = await reachCheck(path.join(dir, "spoiler"));
  spoilerView = await act(spoilerViewDir(dir), spoilerView, {
    type: "answer",
    promptId: String(spoilerView.promptId),
    answer: "剧透回答",
  }, model);
  check(spoilerView.kind === "repair" && currentId(spoilerView) === "draft-prereq-port", `spoiler route kind=${String(spoilerView.kind)} node=${String(currentId(spoilerView))}`);
  check(!("hint" in spoilerView) && !("earliestStepId" in spoilerView), "spoiler hint or bad step id was returned");
  check(!JSON.stringify(spoilerView).includes("内部日志不回页面"), "grade reason was returned to the page");

  const keepHome = path.join(dir, "keep");
  let keepView = await reachCheck(keepHome);
  keepView = await act(keepHome, keepView, { type: "answer", promptId: String(keepView.promptId), answer: "短提示回答" }, model);
  check(keepView.kind === "repair" && currentId(keepView) === "draft-prereq-port", `short hint route kind=${String(keepView.kind)}`);
  check(keepView.hint === "先看限制" && keepView.earliestStepId === "reason-seed", `saved hint=${String(keepView.hint)} step=${String(keepView.earliestStepId)}`);
  check(!JSON.stringify(keepView).includes("内部日志不回页面"), "short-hint reason was returned to the page");
  const savedSession = await loadSession(keepHome, String(keepView.id));
  check(savedSession.lesson?.gradeHint === "先看限制" && savedSession.lesson.earliestStepId === "reason-seed", "hint was not stored on the lesson");

  const storeHome = path.join(dir, "practice");
  await mkdir(storeHome, { recursive: true });
  const hint = "独特提示甲乙丙丁戊己";
  await commitStudyBatch(storeHome, {
    id: "batch-hint",
    sessionId: "sess-hint",
    operations: [
      { kind: "claim", id: "prop-hint-save", text: "潮位决定安全靠泊窗口。" },
      {
        kind: "practice",
        propositionId: "prop-hint-save",
        prompt: "什么决定窗口？",
        answer: "不知道",
        passed: false,
        assisted: false,
        reason: "未说明",
        hint,
        earliestStepId: "reason-seed",
      },
    ],
  });
  const stored = await loadGraph(storeHome);
  const row = stored.practice.find((item) => item.propositionId === "prop-hint-save");
  check(row?.hint === hint && row.earliestStepId === "reason-seed", `practice hint was not stored ${JSON.stringify(row)}`);
  check(row !== undefined && !("mastery" in row) && !("score" in row), "practice row gained a mastery score");
  const evidence = stored.propositions.find((item) => item.id === "prop-hint-save")?.evidence.join("\n") ?? "";
  check(!evidence.includes(hint), "hint was copied into evidence");
  const prior = retrievePriorContext(stored, { goal: "潮位决定安全靠泊窗口" });
  check(!JSON.stringify(prior).includes(hint), "hint was copied into the next prior context");
}

function spoilerViewDir(dir: string): string {
  return path.join(dir, "spoiler");
}

async function act(
  dir: string,
  view: Record<string, unknown>,
  action: Omit<StudyAction, "requestId" | "revision"> & { requestId?: string },
  model = complete,
  apply = actStudy,
): Promise<Record<string, unknown>> {
  return apply(
    dir,
    String(view.id),
    {
      requestId: action.requestId ?? `req-${Math.random().toString(16).slice(2)}`,
      revision: view.revision as number,
      ...action,
    },
    { complete: model },
  );
}

async function rejects(run: Promise<unknown>, status: number, message?: string): Promise<void> {
  try {
    await run;
    reasons.push(`expected ${String(status)}`);
  } catch (error) {
    const actual = error instanceof StudyError ? error.status : 0;
    if (actual !== status || (message !== undefined && (error as Error).message !== message)) {
      reasons.push(`expected ${String(status)} got ${String(actual)} ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

await main();
