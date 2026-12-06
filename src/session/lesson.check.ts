import { GRAPH_FILE } from "../graph/store.ts";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadGraph, saveGraph } from "../graph/store.ts";
import { emptyGraph } from "../graph/types.ts";
import { actStudy, listStudy, readStudy, startStudy } from "./lesson.ts";
import { loadSession, sessionFile } from "./lesson-store.ts";
import { StudyError } from "./lesson-types.ts";
import type { StudyAction } from "./lesson-types.ts";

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

async function complete(prompt: string): Promise<string> {
  const line = prompt.split("\n", 1)[0] ?? "";
  const task = line.replace(/^TASK /, "");
  const payload = JSON.parse(prompt.slice(line.length + 1)) as Record<string, unknown>;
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
  const first = await startStudy(dir, { mode: "lesson", goal: "结论一样，理由甲" }, { complete });
  const second = await startStudy(dir, { mode: "lesson", goal: "结论一样，理由乙" }, { complete });
  check(first.kind === "probe" && first.prompt === "测量甲：这条理由哪里不够？", `reason A prompt=${String(first.prompt)}`);
  check(second.kind === "probe" && second.prompt === "测量乙：另一条理由哪里不够？", `reason B prompt=${String(second.prompt)}`);
  check(!("plan" in first) && !("sources" in first), "probe view leaked plan or sources");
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

async function act(
  dir: string,
  view: Record<string, unknown>,
  action: Omit<StudyAction, "requestId" | "revision"> & { requestId?: string },
): Promise<Record<string, unknown>> {
  return actStudy(
    dir,
    String(view.id),
    {
      requestId: action.requestId ?? `req-${Math.random().toString(16).slice(2)}`,
      revision: view.revision as number,
      ...action,
    },
    { complete },
  );
}

async function rejects(run: Promise<unknown>, status: number): Promise<void> {
  try {
    await run;
    reasons.push(`expected ${String(status)}`);
  } catch (error) {
    const actual = error instanceof StudyError ? error.status : 0;
    if (actual !== status) {
      reasons.push(`expected ${String(status)} got ${String(actual)} ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

await main();
