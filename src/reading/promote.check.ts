import { access, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { GRAPH_FILE, loadGraph, updateGraph } from "../graph/store.ts";
import { commitStudyBatch, type StudyBatch } from "../graph/study-write.ts";
import { addAnnotation, recordTurn, setPinnedNote } from "./annotations.ts";
import { promoteAnnotation } from "./promote.ts";
import type { ReadingDocument } from "./types.ts";

const reasons: string[] = [];

function check(ok: boolean, reason: string): void {
  if (!ok) reasons.push(reason);
}

async function rejects(run: () => Promise<unknown>, reason: string): Promise<void> {
  try {
    await run();
    reasons.push(reason);
  } catch (error) {
    check(error instanceof Error, `${reason} threw a non-Error`);
  }
}

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function graphFile(dir: string): string {
  return path.join(dir, GRAPH_FILE);
}

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), "slice-a-"));
}

async function putGraph(dir: string, graph: unknown): Promise<string> {
  const file = graphFile(dir);
  await mkdir(path.dirname(file), { recursive: true });
  const raw = `${JSON.stringify(graph, null, 2)}\n`;
  await writeFile(file, raw);
  return raw;
}

async function readRaw(dir: string): Promise<string> {
  return readFile(graphFile(dir), "utf8");
}

async function expectMissing(dir: string, reason: string): Promise<void> {
  try {
    await access(graphFile(dir));
    reasons.push(reason);
  } catch (error) {
    if (!isEnoent(error)) reasons.push(`${reason} ${String(error)}`);
  }
}

async function rejectMessage(run: () => Promise<unknown>, includes: string, reason: string): Promise<void> {
  try {
    await run();
    reasons.push(reason);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    check(message.includes(includes), `${reason} message=${message}`);
  }
}

function readingDoc(id: string, pages: { page: number; text: string }[]): ReadingDocument {
  return {
    id,
    title: id,
    sourcePath: `${id}.pdf`,
    importedAt: "2026-01-01T00:00:00.000Z",
    pages,
  };
}

async function sliceAChecks(): Promise<void> {
  const legacyDir = await tempDir();
  const legacy = {
    topic: "old",
    propositions: [{ id: "prop-old", text: "old claim", status: "learning", evidence: ["kept"] }],
    dependencies: [],
    reasoning: [{ id: "reason-1", propositionId: "prop-old", because: "old because", source: "teach" }],
    practice: [{ id: "practice-1", propositionId: "prop-old", prompt: "old prompt", answer: "old answer", passed: true }],
  };
  const legacyRaw = await putGraph(legacyDir, legacy);
  const loaded = await loadGraph(legacyDir, "unused-topic");
  check(loaded.topic === "old", `legacy topic=${loaded.topic}`);
  check((loaded.propositions[0]?.sources ?? []).length === 0, "legacy sources were not read as empty");
  check(!Object.hasOwn(loaded.propositions[0] ?? {}, "sources"), "load injected sources");
  check(await readRaw(legacyDir) === legacyRaw, "load rewrote legacy graph");
  await updateGraph(legacyDir, () => undefined);
  check(await readRaw(legacyDir) === legacyRaw, "no-op update rewrote legacy graph");
  await commitStudyBatch(legacyDir, {
    id: "legacy-add",
    sessionId: "sess-old",
    operations: [{ kind: "claim", id: "prop-new", text: "fresh claim" }],
  });
  const legacyParsed = JSON.parse(await readRaw(legacyDir)) as {
    propositions: Array<Record<string, unknown>>;
    reasoning: Array<Record<string, unknown>>;
    practice: Array<Record<string, unknown>>;
  };
  const oldNode = legacyParsed.propositions.find((item) => item.id === "prop-old");
  const newNode = legacyParsed.propositions.find((item) => item.id === "prop-new");
  check(Boolean(oldNode) && !Object.hasOwn(oldNode ?? {}, "sources"), "later write backfilled sources");
  check(oldNode?.status === "learning" && Array.isArray(oldNode.evidence) && oldNode.evidence[0] === "kept", "legacy proposition changed");
  check(!Object.hasOwn(legacyParsed.reasoning[0] ?? {}, "prerequisiteIds"), "legacy reasoning gained prerequisiteIds");
  check(!Object.hasOwn(legacyParsed.practice[0] ?? {}, "assisted"), "legacy practice gained assisted");
  check(!Object.hasOwn(legacyParsed.practice[0] ?? {}, "reason"), "legacy practice gained reason");
  check(!Object.hasOwn(legacyParsed.practice[0] ?? {}, "sessionId"), "legacy practice gained sessionId");
  check(Array.isArray(newNode?.sources) && newNode.sources.length === 0, "new claim missed empty sources");
  check(newNode?.status === "unknown", `new claim status=${String(newNode?.status)}`);

  const shared = "shared claim wording";
  const pagesDir = await tempDir();
  const docA = readingDoc("doc-a", [
    { page: 1, text: `start ${shared} end` },
    { page: 2, text: `page2 ${shared} tail` },
  ]);
  const docB = readingDoc("doc-b", [{ page: 1, text: `other ${shared} stop` }]);
  const pageOne = await addAnnotation(pagesDir, { documentId: docA.id, page: 1, quote: shared, document: docA });
  await recordTurn(pagesDir, pageOne.id, "why shared?", "sidechat-slice-a-secret");
  const pageTwo = await addAnnotation(pagesDir, {
    documentId: docA.id,
    page: 2,
    quote: shared,
    note: "note-not-distilled-token",
    document: docA,
  });
  const otherDoc = await addAnnotation(pagesDir, { documentId: docB.id, page: 1, quote: shared, document: docB });
  const firstPage = await promoteAnnotation(pagesDir, pageOne.id);
  const secondPage = await promoteAnnotation(pagesDir, pageTwo.id);
  const thirdPage = await promoteAnnotation(pagesDir, otherDoc.id);
  check(firstPage.id === secondPage.id && secondPage.id === thirdPage.id, "same wording split across pages");
  const paged = await loadGraph(pagesDir);
  check(paged.propositions.length === 1, `paged propositions=${String(paged.propositions.length)}`);
  const pagedSources = paged.propositions[0]?.sources ?? [];
  check(pagedSources.length === 3, `paged sources=${String(pagedSources.length)}`);
  check(pagedSources[0]?.page === 1 && pagedSources[0]?.documentId === "doc-a", "first page source mismatch");
  check(pagedSources[1]?.page === 2 && pagedSources[1]?.documentId === "doc-a", "second page source mismatch");
  check(pagedSources[2]?.page === 1 && pagedSources[2]?.documentId === "doc-b", "other document source mismatch");
  check(pagedSources.every((item) => item.quote === shared), "paged quote was rewritten");
  check(paged.propositions[0]?.evidence.length === 0, "merge copied a note into evidence");
  const pagedRaw = await readRaw(pagesDir);
  check(!pagedRaw.includes("sidechat-slice-a-secret"), "graph contains side chat");
  check(!pagedRaw.includes("note-not-distilled-token"), "graph contains an undistilled note");

  const joinDir = await tempDir();
  const joinDoc = readingDoc("doc-join", [{ page: 1, text: "alpha wording versus beta wording" }]);
  const alpha = await addAnnotation(joinDir, { documentId: joinDoc.id, page: 1, quote: "alpha wording", document: joinDoc });
  const beta = await addAnnotation(joinDir, { documentId: joinDoc.id, page: 1, quote: "beta wording", document: joinDoc });
  const nodeA = await promoteAnnotation(joinDir, alpha.id);
  const nodeB = await promoteAnnotation(joinDir, beta.id);
  const join = await addAnnotation(joinDir, {
    documentId: joinDoc.id,
    page: 1,
    quote: "beta wording",
    note: "explicit-note-token",
    document: joinDoc,
  });
  const joined = await promoteAnnotation(joinDir, join.id, { propositionId: nodeA.id });
  const joinedGraph = await loadGraph(joinDir);
  const storedA = joinedGraph.propositions.find((item) => item.id === nodeA.id);
  const storedB = joinedGraph.propositions.find((item) => item.id === nodeB.id);
  check(joined.id === nodeA.id, `explicit join id=${joined.id}`);
  check(joinedGraph.propositions.length === 2, `explicit join propositions=${String(joinedGraph.propositions.length)}`);
  check(storedA?.text === "alpha wording" && storedA.status === "unknown", "explicit join changed the target");
  check(storedA?.evidence.length === 0, `explicit join evidence=${storedA?.evidence.join("|") ?? ""}`);
  check(storedA?.sources?.length === 2, `explicit join sources=${String(storedA?.sources?.length ?? "missing")}`);
  check(storedA?.sources?.[1]?.annotationId === join.id, "explicit source missing");
  check(storedB?.sources?.length === 1, "explicit join also attached the text match");
  check(!(await readRaw(joinDir)).includes("explicit-note-token"), "explicit join copied the note");
  const joinedRaw = await readRaw(joinDir);
  const joinedAgain = await promoteAnnotation(joinDir, join.id, { propositionId: nodeA.id });
  check(joinedAgain.sources?.length === 2, "explicit retry duplicated a source");
  check(await readRaw(joinDir) === joinedRaw, "explicit retry rewrote the graph");
  await rejectMessage(
    () => promoteAnnotation(joinDir, join.id, { propositionId: nodeB.id }),
    `annotation already belongs to ${nodeA.id}`,
    "explicit reassignment",
  );
  check(await readRaw(joinDir) === joinedRaw, "reassignment rewrote the graph");
  const badOptions = { page: 4 } as { propositionId?: string };
  await rejectMessage(
    () => promoteAnnotation(joinDir, "ann-missing", badOptions),
    "unexpected promote option: page",
    "unknown promote option",
  );
  check(await readRaw(joinDir) === joinedRaw, "unknown option rewrote the graph");
  await rejectMessage(
    () => promoteAnnotation(joinDir, join.id, { propositionId: "   " }),
    "propositionId is empty",
    "empty propositionId",
  );
  check(await readRaw(joinDir) === joinedRaw, "empty propositionId rewrote the graph");
  const unbound = await addAnnotation(joinDir, { documentId: joinDoc.id, page: 1, quote: "alpha wording", document: joinDoc });
  await rejectMessage(
    () => promoteAnnotation(joinDir, unbound.id, { propositionId: "prop-missing" }),
    "proposition not found: prop-missing",
    "missing explicit proposition",
  );
  check(await readRaw(joinDir) === joinedRaw, "missing proposition rewrote the graph");
  const optionDir = await tempDir();
  await rejectMessage(
    () => promoteAnnotation(optionDir, "ann-missing", badOptions),
    "unexpected promote option: page",
    "unknown option before a missing annotation",
  );
  await expectMissing(optionDir, "unknown option created a graph");

  const condDir = await tempDir();
  const condDoc = readingDoc("doc-cond", [{ page: 1, text: "if rain then wet and if sun then dry" }]);
  const rain = await addAnnotation(condDir, { documentId: condDoc.id, page: 1, quote: "if rain then wet", document: condDoc });
  const sun = await addAnnotation(condDir, { documentId: condDoc.id, page: 1, quote: "if sun then dry", document: condDoc });
  const rainNode = await promoteAnnotation(condDir, rain.id);
  const sunNode = await promoteAnnotation(condDir, sun.id);
  check(rainNode.id !== sunNode.id, "different conditions merged on the default path");
  check((await loadGraph(condDir)).propositions.length === 2, "different conditions did not both persist");

  const raceDir = await tempDir();
  const raceDoc = readingDoc("doc-race", [{ page: 1, text: "race alpha text and race beta text and race gamma text" }]);
  const raceAlpha = await addAnnotation(raceDir, { documentId: raceDoc.id, page: 1, quote: "race alpha text", document: raceDoc });
  const raceBeta = await addAnnotation(raceDir, { documentId: raceDoc.id, page: 1, quote: "race beta text", document: raceDoc });
  const [raceA, raceB] = await Promise.all([promoteAnnotation(raceDir, raceAlpha.id), promoteAnnotation(raceDir, raceBeta.id)]);
  check(raceA.id !== raceB.id, "parallel promotes collapsed different claims");
  check((await loadGraph(raceDir)).propositions.length === 2, "parallel promotes lost a claim");
  const raceGamma = await addAnnotation(raceDir, { documentId: raceDoc.id, page: 1, quote: "race gamma text", document: raceDoc });
  const [racePromoted, raceReceipt] = await Promise.all([
    promoteAnnotation(raceDir, raceGamma.id),
    commitStudyBatch(raceDir, {
      id: "parallel-practice",
      sessionId: "sess-par",
      operations: [
        { kind: "claim", id: "prop-par", text: "parallel practice claim" },
        {
          kind: "practice",
          propositionId: "prop-par",
          prompt: "par-prompt",
          answer: "par-answer",
          passed: true,
          assisted: false,
          reason: "par-reason",
        },
      ],
    }),
  ]);
  const raced = await loadGraph(raceDir);
  check(raced.propositions.some((item) => item.id === racePromoted.id), "parallel promote lost");
  check(raced.propositions.some((item) => item.id === "prop-par"), "parallel claim lost");
  check(raced.practice.length === 1 && raced.practice[0]?.propositionId === "prop-par", "parallel practice lost");
  check(raced.practice[0]?.sessionId === "sess-par" && raced.practice[0]?.passed === true, "parallel practice record mismatch");
  check(raceReceipt.aliases["prop-par"] === "prop-par", "parallel alias mismatch");
  check(raced.propositions.find((item) => item.id === "prop-par")?.status === "stable", "unassisted pass did not reach stable");

  const mergeRaceDir = await tempDir();
  const mergeDoc = readingDoc("doc-merge-race", [{ page: 1, text: "merge race wording here" }]);
  const mergeOne = await addAnnotation(mergeRaceDir, { documentId: mergeDoc.id, page: 1, quote: "merge race wording", document: mergeDoc });
  const mergeTwo = await addAnnotation(mergeRaceDir, { documentId: mergeDoc.id, page: 1, quote: "merge race wording", document: mergeDoc });
  const [mergedA, mergedB] = await Promise.all([
    promoteAnnotation(mergeRaceDir, mergeOne.id),
    promoteAnnotation(mergeRaceDir, mergeTwo.id),
  ]);
  check(mergedA.id === mergedB.id, "parallel same wording split");
  const mergedRace = await loadGraph(mergeRaceDir);
  check(mergedRace.propositions.length === 1, `parallel merge propositions=${String(mergedRace.propositions.length)}`);
  check(mergedRace.propositions[0]?.sources?.length === 2, "parallel merge lost a source");

  const dupDir = await tempDir();
  const dupBatch: StudyBatch = {
    id: "dup-batch",
    sessionId: "sess-dup",
    operations: [
      { kind: "claim", id: "prop-dup", text: "dup claim" },
      {
        kind: "practice",
        propositionId: "prop-dup",
        prompt: "dup-prompt",
        answer: "dup-answer",
        passed: false,
        assisted: false,
        reason: "dup-reason",
      },
    ],
  };
  const [dupA, dupB] = await Promise.all([commitStudyBatch(dupDir, dupBatch), commitStudyBatch(dupDir, dupBatch)]);
  const dupGraph = await loadGraph(dupDir);
  check(dupGraph.practice.length === 1, `duplicate batch practices=${String(dupGraph.practice.length)}`);
  check(dupA.aliases["prop-dup"] === "prop-dup" && dupB.aliases["prop-dup"] === "prop-dup", "duplicate batch aliases diverged");
  const dupRaw = await readRaw(dupDir);
  dupA.aliases["prop-dup"] = "tampered";
  const dupReplay = await commitStudyBatch(dupDir, dupBatch);
  check(dupReplay.aliases["prop-dup"] === "prop-dup", "replay returned a live alias map");
  check(await readRaw(dupDir) === dupRaw, "replay rewrote the graph");

  const conflictDir = await tempDir();
  const conflictClaim = { kind: "claim" as const, id: "prop-conflict", text: "conflict claim" };
  const leftBatch: StudyBatch = {
    id: "conflict-batch",
    sessionId: "sess-conflict",
    operations: [
      conflictClaim,
      {
        kind: "practice",
        propositionId: "prop-conflict",
        prompt: "c-prompt",
        answer: "answer-left",
        passed: true,
        assisted: false,
        reason: "c-reason",
      },
    ],
  };
  const rightBatch: StudyBatch = {
    id: "conflict-batch",
    sessionId: "sess-conflict",
    operations: [
      conflictClaim,
      {
        kind: "practice",
        propositionId: "prop-conflict",
        prompt: "c-prompt",
        answer: "answer-right",
        passed: true,
        assisted: false,
        reason: "c-reason",
      },
    ],
  };
  const conflictSettled = await Promise.allSettled([commitStudyBatch(conflictDir, leftBatch), commitStudyBatch(conflictDir, rightBatch)]);
  const conflictOk = conflictSettled.filter((item) => item.status === "fulfilled");
  const conflictBad = conflictSettled.filter((item) => item.status === "rejected");
  check(conflictOk.length === 1 && conflictBad.length === 1, `conflict outcomes ok=${String(conflictOk.length)} bad=${String(conflictBad.length)}`);
  const conflictReason = conflictBad[0]?.status === "rejected" ? conflictBad[0].reason : undefined;
  const conflictMessage = conflictReason instanceof Error ? conflictReason.message : String(conflictReason);
  check(conflictMessage.includes("study batch conflict: conflict-batch"), `conflict message=${conflictMessage}`);
  const conflictGraph = await loadGraph(conflictDir);
  check(conflictGraph.practice.length === 1, `conflict practices=${String(conflictGraph.practice.length)}`);
  check(conflictGraph.propositions.length === 1, `conflict propositions=${String(conflictGraph.propositions.length)}`);
  const conflictRaw = await readRaw(conflictDir);
  const leftLanded = conflictRaw.includes("answer-left");
  const rightLanded = conflictRaw.includes("answer-right");
  check(leftLanded !== rightLanded, "conflict kept both practice answers");

  const probeDir = await tempDir();
  const probeBatch: StudyBatch = {
    id: "probe-batch",
    sessionId: "sess-probe",
    operations: [
      { kind: "claim", id: "prop-probe", text: "probe target" },
      {
        kind: "probe",
        propositionId: "prop-probe",
        question: "QUESTION-TOKEN",
        answer: "probe-answer",
        thinking: "THINKING-TOKEN",
        confidence: "high",
        verdict: "gap",
        reason: "probe-reason",
      },
      {
        kind: "practice",
        propositionId: "prop-probe",
        prompt: "probe-prompt",
        answer: "probe-practice-answer",
        passed: false,
        assisted: true,
        reason: "probe-practice-reason",
      },
    ],
  };
  const probeReceipt = await commitStudyBatch(probeDir, probeBatch);
  const probeRaw = await readRaw(probeDir);
  check(probeRaw.includes("probe gap high: probe-answer (probe-reason)"), "probe evidence missing confidence");
  check(!probeRaw.includes("QUESTION-TOKEN"), "probe question entered the graph");
  check(!probeRaw.includes("THINKING-TOKEN"), "probe thinking entered the graph");
  check(probeRaw.includes("probe-reason"), "probe reason missing");
  check((await loadGraph(probeDir)).practice.length === 1, "probe batch practice missing");
  check(probeReceipt.aliases["prop-probe"] === "prop-probe", "probe alias missing");
  await rejectMessage(
    () =>
      commitStudyBatch(probeDir, {
        ...probeBatch,
        operations: probeBatch.operations.map((operation) =>
          operation.kind === "probe" ? { ...operation, thinking: "THINKING-OTHER" } : operation,
        ),
      }),
    "study batch conflict: probe-batch",
    "thinking replay conflict",
  );
  check(await readRaw(probeDir) === probeRaw, "thinking conflict rewrote the graph");
  check(!(await readRaw(probeDir)).includes("THINKING-OTHER"), "conflicting thinking entered the graph");
  const probeReplay = await commitStudyBatch(probeDir, probeBatch);
  check(probeReplay.aliases["prop-probe"] === probeReceipt.aliases["prop-probe"], "probe replay aliases changed");
  check(await readRaw(probeDir) === probeRaw, "probe replay rewrote the graph");

  const shapeDir = await tempDir();
  await rejectMessage(
    () => commitStudyBatch(shapeDir, { id: "shape", sessionId: "s", operations: [{ kind: "nope" }] } as unknown as StudyBatch),
    "unexpected operation: nope",
    "unknown operation",
  );
  await rejectMessage(
    () => commitStudyBatch(shapeDir, { id: "shape", sessionId: "s", operations: [{ kind: "claim", id: "prop-e", text: "   " }] }),
    "claim text is empty",
    "empty claim text",
  );
  await rejectMessage(
    () =>
      commitStudyBatch(shapeDir, {
        id: "shape",
        sessionId: "s",
        operations: [{ kind: "claim", id: "prop-e", text: "ok", extra: true } as unknown as StudyBatch["operations"][number]],
      }),
    "unexpected field: extra",
    "unexpected field",
  );
  await rejectMessage(
    () => commitStudyBatch(shapeDir, { id: "   ", sessionId: "s", operations: [] }),
    "batch id is empty",
    "empty batch id",
  );
  await expectMissing(shapeDir, "shape error created a graph");

  const rollbackDir = await tempDir();
  await rejectMessage(
    () =>
      commitStudyBatch(rollbackDir, {
        id: "self-cycle",
        sessionId: "s",
        operations: [
          { kind: "claim", id: "prop-self", text: "self node" },
          {
            kind: "practice",
            propositionId: "prop-self",
            prompt: "self-prompt",
            answer: "self-answer",
            passed: true,
            assisted: false,
            reason: "self-reason",
          },
          {
            kind: "checked-step",
            propositionId: "prop-self",
            prerequisiteIds: ["prop-self"],
            because: "itself",
            checkAnswer: "no",
            checkReason: "loop",
          },
        ],
      }),
    "dependency cycle: prop-self -> prop-self",
    "self cycle",
  );
  await expectMissing(rollbackDir, "rolled-back batch created a graph");
  await rejectMessage(
    () =>
      commitStudyBatch(rollbackDir, {
        id: "missing-prereq",
        sessionId: "s",
        operations: [
          { kind: "claim", id: "prop-target", text: "target node" },
          {
            kind: "checked-step",
            propositionId: "prop-target",
            prerequisiteIds: ["prop-missing"],
            because: "needs missing",
            checkAnswer: "no",
            checkReason: "absent",
          },
        ],
      }),
    "missing proposition prop-missing",
    "missing prerequisite",
  );
  await expectMissing(rollbackDir, "missing prerequisite created a graph");

  const idConflictDir = await tempDir();
  const idConflictRaw = await putGraph(idConflictDir, {
    topic: "seed",
    propositions: [
      { id: "prop-x", text: "alpha", status: "unknown", evidence: ["keep-x"] },
      { id: "prop-keep", text: "other", status: "stable", evidence: ["keep-other"] },
    ],
    dependencies: [],
    reasoning: [],
    practice: [],
  });
  await rejectMessage(
    () =>
      commitStudyBatch(idConflictDir, {
        id: "id-conflict",
        sessionId: "s",
        operations: [
          { kind: "claim", id: "prop-x", text: "beta" },
          {
            kind: "practice",
            propositionId: "prop-keep",
            prompt: "should-not",
            answer: "should-not-land",
            passed: false,
            assisted: false,
            reason: "nope",
          },
        ],
      }),
    "proposition id conflict: prop-x",
    "claim id conflict",
  );
  check(await readRaw(idConflictDir) === idConflictRaw, "id conflict rewrote the graph");

  const statusDir = await tempDir();
  await putGraph(statusDir, {
    topic: "status",
    propositions: [
      { id: "prop-fail", text: "fail", status: "unknown", evidence: [] },
      { id: "prop-other", text: "other", status: "stable", evidence: ["kept-other"] },
      { id: "prop-assist", text: "assist", status: "unknown", evidence: [] },
      { id: "prop-solo", text: "solo", status: "unknown", evidence: [] },
      { id: "prop-stable", text: "stable", status: "stable", evidence: [] },
      { id: "prop-assist-fail", text: "assist fail", status: "stable", evidence: [] },
      { id: "prop-gap", text: "gap", status: "stable", evidence: [] },
      { id: "prop-held", text: "held", status: "stable", evidence: [] },
      { id: "prop-unclear", text: "unclear", status: "learning", evidence: [] },
    ],
    dependencies: [],
    reasoning: [],
    practice: [],
  });
  await commitStudyBatch(statusDir, {
    id: "status-batch",
    sessionId: "sess-status",
    operations: [
      {
        kind: "practice",
        propositionId: "prop-fail",
        prompt: "fail-prompt",
        answer: "fail-answer",
        passed: false,
        assisted: false,
        reason: "fail-reason",
      },
      {
        kind: "practice",
        propositionId: "prop-assist",
        prompt: "assist-prompt",
        answer: "assist-answer",
        passed: true,
        assisted: true,
        reason: "assist-reason",
      },
      {
        kind: "practice",
        propositionId: "prop-solo",
        prompt: "solo-prompt",
        answer: "solo-answer",
        passed: true,
        assisted: false,
        reason: "solo-reason",
      },
      {
        kind: "practice",
        propositionId: "prop-stable",
        prompt: "stable-prompt",
        answer: "stable-answer",
        passed: true,
        assisted: true,
        reason: "stable-reason",
      },
      {
        kind: "practice",
        propositionId: "prop-assist-fail",
        prompt: "assist-fail-prompt",
        answer: "assist-fail-answer",
        passed: false,
        assisted: true,
        reason: "assist-fail-reason",
      },
      {
        kind: "probe",
        propositionId: "prop-gap",
        question: "STATUS-QUESTION-TOKEN",
        answer: "gap-answer",
        thinking: "STATUS-THINKING-TOKEN",
        confidence: "high",
        verdict: "gap",
        reason: "gap-reason",
      },
      {
        kind: "probe",
        propositionId: "prop-held",
        question: "STATUS-QUESTION-TOKEN",
        answer: "held-answer",
        verdict: "held",
        reason: "held-reason",
      },
      {
        kind: "probe",
        propositionId: "prop-unclear",
        question: "STATUS-QUESTION-TOKEN",
        answer: "unclear-answer",
        verdict: "unclear",
        reason: "unclear-reason",
      },
    ],
  });
  const statusGraph = await loadGraph(statusDir);
  const statusOf = (id: string) => statusGraph.propositions.find((item) => item.id === id);
  check(statusOf("prop-fail")?.status === "learning", "failed practice did not enter learning");
  check(statusOf("prop-other")?.status === "stable", "untargeted proposition changed status");
  check(JSON.stringify(statusOf("prop-other")?.evidence) === JSON.stringify(["kept-other"]), "untargeted evidence changed");
  check(statusOf("prop-assist")?.status === "learning", "assisted pass left unknown");
  check(statusOf("prop-solo")?.status === "stable", "unassisted pass stayed below stable");
  check(statusOf("prop-stable")?.status === "stable", "assisted pass demoted stable");
  check(statusOf("prop-assist-fail")?.status === "learning", "assisted failure left stable");
  check(statusOf("prop-gap")?.status === "learning", "gap left stable in place");
  check(statusOf("prop-held")?.status === "stable", "held demoted stable");
  check(statusOf("prop-unclear")?.status === "learning", "unclear changed status");
  check(statusGraph.practice.length === 5, `status practices=${String(statusGraph.practice.length)}`);
  check(statusGraph.practice.every((item) => item.sessionId === "sess-status"), "practice missed the batch session");
  const statusRaw = await readRaw(statusDir);
  check(statusRaw.includes("probe gap high: gap-answer (gap-reason)"), "gap evidence mismatch");
  check(statusRaw.includes("probe held: held-answer (held-reason)"), "held evidence mismatch");
  check(statusRaw.includes("probe unclear: unclear-answer (unclear-reason)"), "unclear evidence mismatch");
  check(statusRaw.includes("practice missed: fail-prompt; fail-reason"), "fail evidence mismatch");
  check(!statusRaw.includes("STATUS-QUESTION-TOKEN") && !statusRaw.includes("STATUS-THINKING-TOKEN"), "status probe stored dialogue");
  const statusParsed = JSON.parse(statusRaw) as { propositions: Array<Record<string, unknown>> };
  check(statusParsed.propositions.every((item) => !Object.hasOwn(item, "sources")), "status batch backfilled sources");

  const sharedDir = await tempDir();
  const sharedReceipt = await commitStudyBatch(sharedDir, {
    id: "shared-prereq",
    sessionId: "sess-shared",
    operations: [
      { kind: "claim", id: "prop-p", text: "prereq text" },
      { kind: "claim", id: "prop-p-ws", text: "prereq   text" },
      { kind: "claim", id: "prop-s1", text: "step one" },
      { kind: "claim", id: "prop-s1-again", text: "step   one" },
      { kind: "claim", id: "prop-s2", text: "step two" },
      { kind: "claim", id: "prop-free", text: "free node" },
      {
        kind: "checked-step",
        propositionId: "prop-s1",
        prerequisiteIds: ["prop-p", "prop-p-ws"],
        because: "s1 because",
        checkAnswer: "s1 answer",
        checkReason: "s1 reason",
      },
      {
        kind: "checked-step",
        propositionId: "prop-s2",
        prerequisiteIds: ["prop-p-ws"],
        because: "s2 because",
        checkAnswer: "s2 answer",
        checkReason: "s2 reason",
      },
      {
        kind: "checked-step",
        propositionId: "prop-free",
        prerequisiteIds: [],
        because: "free because",
        checkAnswer: "free answer",
        checkReason: "free reason",
      },
    ],
  });
  check(sharedReceipt.aliases["prop-p"] === "prop-p", "identity alias missing");
  check(sharedReceipt.aliases["prop-p-ws"] === "prop-p", `whitespace alias=${sharedReceipt.aliases["prop-p-ws"] ?? "missing"}`);
  check(sharedReceipt.aliases["prop-s1-again"] === "prop-s1", "within-batch alias missing");
  const sharedGraph = await loadGraph(sharedDir);
  check(sharedGraph.propositions.length === 4, `shared propositions=${String(sharedGraph.propositions.length)}`);
  check(sharedGraph.propositions.find((item) => item.id === "prop-p")?.text === "prereq text", "merged claim rewrote text");
  check(sharedGraph.propositions.find((item) => item.id === "prop-p")?.status === "unknown", "prerequisite status changed");
  check(sharedGraph.dependencies.length === 2, `shared dependencies=${String(sharedGraph.dependencies.length)}`);
  check(
    sharedGraph.dependencies.every((edge) => edge.prerequisiteId === "prop-p" && edge.prerequisiteId !== edge.targetId),
    `dependency direction=${JSON.stringify(sharedGraph.dependencies)}`,
  );
  check(new Set(sharedGraph.dependencies.map((edge) => edge.targetId)).size === 2, "shared prerequisite collapsed targets");
  const stepOne = sharedGraph.reasoning.find((step) => step.propositionId === "prop-s1");
  const stepTwo = sharedGraph.reasoning.find((step) => step.propositionId === "prop-s2");
  const stepFree = sharedGraph.reasoning.find((step) => step.propositionId === "prop-free");
  check(JSON.stringify(stepOne?.prerequisiteIds) === JSON.stringify(["prop-p"]), "step one prerequisites were not deduped");
  check(JSON.stringify(stepTwo?.prerequisiteIds) === JSON.stringify(["prop-p"]), "step two lost the shared prerequisite");
  check(Array.isArray(stepFree?.prerequisiteIds) && stepFree.prerequisiteIds.length === 0, "empty prerequisites were omitted");
  check(stepOne?.source === "teach" && stepTwo?.source === "teach", "checked step source mismatch");
  check(sharedGraph.propositions.find((item) => item.id === "prop-s1")?.status === "learning", "checked step left unknown");
  check(sharedGraph.propositions.find((item) => item.id === "prop-free")?.status === "learning", "empty step left unknown");
  check(
    sharedGraph.propositions.find((item) => item.id === "prop-s1")?.evidence[0] === "check passed: s1 answer (s1 reason)",
    "check evidence mismatch",
  );
  const sharedParsed = JSON.parse(await readRaw(sharedDir)) as { dependencies: Array<Record<string, unknown>> };
  check(JSON.stringify(sharedParsed.dependencies).includes("prop-p-ws") === false, "alias id was stored on an edge");
  sharedReceipt.aliases["prop-p"] = "tampered";
  const sharedReplay = await commitStudyBatch(sharedDir, {
    id: "shared-prereq",
    sessionId: "sess-shared",
    operations: [
      { kind: "claim", id: "prop-p", text: "prereq text" },
      { kind: "claim", id: "prop-p-ws", text: "prereq   text" },
      { kind: "claim", id: "prop-s1", text: "step one" },
      { kind: "claim", id: "prop-s1-again", text: "step   one" },
      { kind: "claim", id: "prop-s2", text: "step two" },
      { kind: "claim", id: "prop-free", text: "free node" },
      {
        kind: "checked-step",
        propositionId: "prop-s1",
        prerequisiteIds: ["prop-p", "prop-p-ws"],
        because: "s1 because",
        checkAnswer: "s1 answer",
        checkReason: "s1 reason",
      },
      {
        kind: "checked-step",
        propositionId: "prop-s2",
        prerequisiteIds: ["prop-p-ws"],
        because: "s2 because",
        checkAnswer: "s2 answer",
        checkReason: "s2 reason",
      },
      {
        kind: "checked-step",
        propositionId: "prop-free",
        prerequisiteIds: [],
        because: "free because",
        checkAnswer: "free answer",
        checkReason: "free reason",
      },
    ],
  });
  check(sharedReplay.aliases["prop-p"] === "prop-p" && sharedReplay.aliases["prop-p-ws"] === "prop-p", "shared replay aliases changed");
  check(sharedGraph.dependencies.length === 2, "replay added a dependency");

  const reverseDir = await tempDir();
  await commitStudyBatch(reverseDir, {
    id: "forward-edge",
    sessionId: "s",
    operations: [
      { kind: "claim", id: "prop-a", text: "node a" },
      { kind: "claim", id: "prop-b", text: "node b" },
      {
        kind: "checked-step",
        propositionId: "prop-a",
        prerequisiteIds: ["prop-b"],
        because: "a needs b",
        checkAnswer: "yes",
        checkReason: "shown",
      },
    ],
  });
  const forward = await loadGraph(reverseDir);
  check(
    forward.dependencies.length === 1 &&
      forward.dependencies[0]?.prerequisiteId === "prop-b" &&
      forward.dependencies[0]?.targetId === "prop-a",
    `forward edge=${JSON.stringify(forward.dependencies[0])}`,
  );
  const forwardRaw = await readRaw(reverseDir);
  await rejectMessage(
    () =>
      commitStudyBatch(reverseDir, {
        id: "reverse-edge",
        sessionId: "s",
        operations: [
          {
            kind: "checked-step",
            propositionId: "prop-b",
            prerequisiteIds: ["prop-a"],
            because: "back",
            checkAnswer: "no",
            checkReason: "cycle",
          },
        ],
      }),
    "dependency cycle: prop-a -> prop-b",
    "reverse edge",
  );
  check(await readRaw(reverseDir) === forwardRaw, "reverse edge rewrote the graph");
  check((await loadGraph(reverseDir)).dependencies.length === 1, "reverse edge persisted");

  const cycleDir = await tempDir();
  await rejectMessage(
    () =>
      commitStudyBatch(cycleDir, {
        id: "three-cycle",
        sessionId: "s",
        operations: [
          { kind: "claim", id: "prop-a", text: "cycle a" },
          { kind: "claim", id: "prop-b", text: "cycle b" },
          { kind: "claim", id: "prop-c", text: "cycle c" },
          {
            kind: "checked-step",
            propositionId: "prop-a",
            prerequisiteIds: ["prop-b"],
            because: "a",
            checkAnswer: "a",
            checkReason: "a",
          },
          {
            kind: "checked-step",
            propositionId: "prop-b",
            prerequisiteIds: ["prop-c"],
            because: "b",
            checkAnswer: "b",
            checkReason: "b",
          },
          {
            kind: "checked-step",
            propositionId: "prop-c",
            prerequisiteIds: ["prop-a"],
            because: "c",
            checkAnswer: "c",
            checkReason: "c",
          },
        ],
      }),
    "dependency cycle: prop-a -> prop-c",
    "three-cycle",
  );
  await expectMissing(cycleDir, "three-cycle created a graph");
}

const quote = "The quick brown fox";
const otherQuote = "lazy dog";
const longQuote = "n".repeat(320);
const document: ReadingDocument = {
  id: "doc-promote",
  title: "Sample",
  sourcePath: "sample.pdf",
  importedAt: "2026-01-01T00:00:00.000Z",
  pages: [
    {
      page: 1,
      text: `${quote} jumps over the ${otherQuote}. alpha beta sits ${longQuote}`,
    },
  ],
};

try {
  const dir = await mkdtemp(path.join(os.tmpdir(), "promote-"));
  const graphFile = path.join(dir, GRAPH_FILE);
  if (!graphFile.startsWith(`${dir}${path.sep}`)) {
    throw new Error(`graph file is outside the temp dir: ${graphFile}`);
  }

  try {
    await promoteAnnotation(dir, "ann-missing");
    reasons.push("missing annotation was promoted");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    check(message === "annotation not found: ann-missing", `missing id error=${message}`);
  }
  try {
    await access(graphFile);
    reasons.push("graph file exists after a missing annotation");
  } catch (error) {
    if (!isEnoent(error)) reasons.push(`expected missing graph, got ${String(error)}`);
  }

  const first = await addAnnotation(dir, {
    documentId: document.id,
    page: 1,
    quote,
    document,
  });
  await recordTurn(dir, first.id, "why this line?", "secret-turn-answer");
  const created = await promoteAnnotation(dir, first.id);
  check(created.id.startsWith("prop-"), `id=${created.id}`);
  check(created.status === "unknown", `status=${created.status}`);
  check(created.text === quote, `text=${JSON.stringify(created.text)}`);
  check(created.evidence.length === 0, `evidence=${created.evidence.join("|")}`);
  check(created.sources?.length === 1, `sources=${String(created.sources?.length ?? "missing")}`);
  const source = created.sources?.[0];
  check(source?.documentId === document.id, `documentId=${source?.documentId ?? "missing"}`);
  check(source?.page === 1, `page=${String(source?.page ?? "missing")}`);
  check(source?.quote === quote, `source quote=${JSON.stringify(source?.quote)}`);
  check(source?.annotationId === first.id, `annotationId=${source?.annotationId ?? "missing"}`);

  const again = await promoteAnnotation(dir, first.id);
  const graph = await loadGraph(dir);
  check(graph.propositions.length === 1, `propositions=${String(graph.propositions.length)}`);
  check(again.id === created.id, `second id=${again.id}`);
  check(again.text === quote, `second text=${JSON.stringify(again.text)}`);
  check(again.status === "unknown", `second status=${again.status}`);
  check(again.sources?.length === 1, `second sources=${String(again.sources?.length ?? "missing")}`);
  check(graph.reasoning.length === 0, `reasoning=${String(graph.reasoning.length)}`);
  check(graph.practice.length === 0, `practice=${String(graph.practice.length)}`);
  check(graph.dependencies.length === 0, `dependencies=${String(graph.dependencies.length)}`);
  const raw = await readFile(graphFile, "utf8");
  check(!raw.includes("secret-turn-answer"), "graph file contains the side chat answer");

  const same = await addAnnotation(dir, {
    documentId: document.id,
    page: 1,
    quote,
    note: "旁注不进图",
    document,
  });
  const merged = await promoteAnnotation(dir, same.id);
  check(merged.id === created.id, `merged id=${merged.id}`);
  check(merged.text === quote, `merged text=${JSON.stringify(merged.text)}`);
  check(merged.evidence.length === 0, `merged evidence=${merged.evidence.join("|")}`);
  check(merged.sources?.length === 2, `merged sources=${String(merged.sources?.length ?? "missing")}`);
  check(merged.sources?.[0]?.annotationId === first.id, "first source was replaced");
  check(merged.sources?.[1]?.annotationId === same.id, `second source=${merged.sources?.[1]?.annotationId ?? "missing"}`);
  check(merged.sources?.[1]?.quote === quote, `second source quote=${JSON.stringify(merged.sources?.[1]?.quote)}`);
  const afterMerge = await loadGraph(dir);
  check(afterMerge.propositions.length === 1, `after merge propositions=${String(afterMerge.propositions.length)}`);
  check(!JSON.stringify(afterMerge).includes("旁注不进图"), "merge copied the annotation note into the graph");

  const compact = await addAnnotation(dir, {
    documentId: document.id,
    page: 1,
    quote: "Thequickbrownfox",
    document,
  });
  const compactMerged = await promoteAnnotation(dir, compact.id);
  check(compactMerged.id === created.id, `compact id=${compactMerged.id}`);
  check(compactMerged.text === quote, `compact text=${JSON.stringify(compactMerged.text)}`);
  check(compactMerged.sources?.length === 3, `compact sources=${String(compactMerged.sources?.length ?? "missing")}`);
  check(
    compactMerged.sources?.[2]?.quote === "Thequickbrownfox",
    `compact source quote=${JSON.stringify(compactMerged.sources?.[2]?.quote)}`,
  );

  const other = await addAnnotation(dir, {
    documentId: document.id,
    page: 1,
    quote: otherQuote,
    document,
  });
  const second = await promoteAnnotation(dir, other.id);
  const two = await loadGraph(dir);
  check(two.propositions.length === 2, `two propositions=${String(two.propositions.length)}`);
  check(second.id !== created.id, "different quote reused the first proposition");
  check(second.text === otherQuote, `other text=${JSON.stringify(second.text)}`);
  check(second.status === "unknown", `other status=${second.status}`);
  check(second.evidence.length === 0, `other evidence=${second.evidence.join("|")}`);
  check(second.sources?.length === 1, `other sources=${String(second.sources?.length ?? "missing")}`);
  check(two.propositions[0]?.sources?.length === 3, "different quote appended to the first proposition");
  check(two.reasoning.length === 0 && two.practice.length === 0, "different quote wrote reasoning or practice");

  const distilled = await addAnnotation(dir, {
    documentId: document.id,
    page: 1,
    quote: "sits",
    note: "  我的笔记  ",
    document,
  });
  await setPinnedNote(dir, distilled.id, "  凝练主张  ");
  const claim = await promoteAnnotation(dir, distilled.id);
  check(claim.text === "凝练主张", `claim text=${JSON.stringify(claim.text)}`);
  check(claim.status === "unknown", `claim status=${claim.status}`);
  check(claim.evidence.length === 1 && claim.evidence[0] === "笔记：我的笔记", `claim evidence=${claim.evidence.join("|")}`);
  check(claim.sources?.length === 1, `claim sources=${String(claim.sources?.length ?? "missing")}`);
  check(claim.sources?.[0]?.quote === "sits", `claim quote=${JSON.stringify(claim.sources?.[0]?.quote)}`);
  check(claim.sources?.[0]?.annotationId === distilled.id, "claim source is not the distilled annotation");
  const claimAgain = await promoteAnnotation(dir, distilled.id);
  check(claimAgain.id === claim.id, `claim again id=${claimAgain.id}`);
  check(claimAgain.text === "凝练主张", `claim again text=${JSON.stringify(claimAgain.text)}`);
  check(
    claimAgain.evidence.length === 1 && claimAgain.evidence[0] === "笔记：我的笔记",
    `claim again evidence=${claimAgain.evidence.join("|")}`,
  );
  check(claimAgain.sources?.length === 1, `claim again sources=${String(claimAgain.sources?.length ?? "missing")}`);

  const wrapped = await addAnnotation(dir, {
    documentId: document.id,
    page: 1,
    quote: "alpha\nbeta",
    document,
  });
  const collapsed = await promoteAnnotation(dir, wrapped.id);
  check(collapsed.text === "alpha beta", `collapsed text=${JSON.stringify(collapsed.text)}`);
  check(collapsed.sources?.[0]?.quote === "alpha\nbeta", `collapsed quote=${JSON.stringify(collapsed.sources?.[0]?.quote)}`);

  const long = await addAnnotation(dir, {
    documentId: document.id,
    page: 1,
    quote: longQuote,
    document,
  });
  const sliced = await promoteAnnotation(dir, long.id);
  check(sliced.text === "n".repeat(300), `sliced text=${JSON.stringify(sliced.text)}`);
  check(sliced.sources?.[0]?.quote === longQuote, "sliced source quote was shortened");

  const finalGraph = await loadGraph(dir);
  check(finalGraph.propositions.length === 5, `final propositions=${String(finalGraph.propositions.length)}`);
  check(finalGraph.reasoning.length === 0, `final reasoning=${String(finalGraph.reasoning.length)}`);
  check(finalGraph.practice.length === 0, `final practice=${String(finalGraph.practice.length)}`);
  check(finalGraph.dependencies.length === 0, `final dependencies=${String(finalGraph.dependencies.length)}`);
  const finalRaw = await readFile(graphFile, "utf8");
  check(!finalRaw.includes("secret-turn-answer"), "final graph file contains the side chat answer");
  await rejects(() => promoteAnnotation(dir, "ann-missing"), "missing annotation was promoted after writes");
} catch (error) {
  reasons.push(error instanceof Error ? error.message : String(error));
}

try {
  await sliceAChecks();
} catch (error) {
  reasons.push(error instanceof Error ? error.stack ?? error.message : String(error));
}

if (reasons.length > 0) {
  for (const reason of reasons) console.log(reason);
  process.exitCode = 1;
} else {
  console.log("ok");
}
