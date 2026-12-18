import { buildReviewQueue, type ReviewQueueItem } from "./review-schedule.ts";
import type { Graph, PracticeResult, Proposition, PropositionStatus, ReasoningStep } from "./types.ts";

const reasons: string[] = [];
const NOW = new Date("2026-06-15T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;

function check(ok: boolean, reason: string): void {
  if (!ok) reasons.push(reason);
}

function shift(days: number, extraMs = 0): string {
  return new Date(NOW.getTime() + days * DAY_MS + extraMs).toISOString();
}

function proposition(
  id: string,
  status: PropositionStatus,
  extra?: Partial<Proposition>,
): Proposition {
  return { id, text: extra?.text ?? id, status, evidence: [], ...extra };
}

function practice(partial: Omit<PracticeResult, "prompt" | "answer"> & { prompt?: string; answer?: string }): PracticeResult {
  return { prompt: "p", answer: "a", ...partial };
}

function graphOf(
  propositions: Proposition[],
  practiceRows: PracticeResult[] = [],
  extra?: Partial<Pick<Graph, "topic" | "reasoning">>,
): Graph {
  return {
    topic: extra?.topic ?? "systems",
    propositions,
    dependencies: [],
    reasoning: extra?.reasoning ?? [],
    practice: practiceRows,
  };
}

function item(summary: ReturnType<typeof buildReviewQueue>, id: string): ReviewQueueItem | undefined {
  return summary.items.find((row) => row.propositionId === id);
}

function run(): void {
  const empty = buildReviewQueue(graphOf([]), NOW);
  check(empty.generatedAt === NOW.toISOString(), `generatedAt=${empty.generatedAt}`);
  check(empty.dueCount === 0 && empty.urgentCount === 0 && empty.items.length === 0, "empty graph was not an empty queue");

  const fresh = buildReviewQueue(graphOf([
    proposition("learned", "learning"),
    proposition("unread", "unknown"),
    proposition("noted", "unknown", { evidence: ["", "有一条证据"] }),
    proposition("reasoned", "unknown"),
    proposition("stable-bare", "stable"),
    proposition("stable-noted", "stable", { evidence: ["已有依据"] }),
  ], [], {
    reasoning: [{ id: "r1", propositionId: "reasoned", because: "因为学过", source: "teach" }],
  }), NOW);
  const learned = item(fresh, "learned");
  check(learned?.priority === "fresh-check" && learned.isDue && learned.dueAt === NOW.toISOString(), "learning without practice was not due");
  check(learned?.intervalDays === 0 && learned.reason === "已学过但尚未独立练习，建议检验", `learned reason=${learned?.reason ?? "missing"}`);
  check(learned?.practiceCount === 0 && learned.lastPracticedAt === null && learned.calibration === undefined, "fresh item kept practice metadata");
  const unread = item(fresh, "unread");
  check(unread?.priority === "fresh-check" && !unread.isDue && unread.dueAt === null, "unknown item was due");
  check(unread?.reason === "尚未开始练习", `unread reason=${unread?.reason ?? "missing"}`);
  check(item(fresh, "noted")?.isDue === true && item(fresh, "noted")?.reason === "已学过但尚未独立练习，建议检验", "unknown with evidence was treated as unstarted");
  check(item(fresh, "reasoned")?.isDue === true, "unknown with reasoning was treated as unstarted");
  const stableBare = item(fresh, "stable-bare");
  check(stableBare?.priority === "stable" && !stableBare.isDue && stableBare.dueAt === null && stableBare.intervalDays === 0, "bare stable item was due");
  check(stableBare?.reason === "当前掌握较稳，暂未到期", `bare stable reason=${stableBare?.reason ?? "missing"}`);
  check(item(fresh, "stable-noted")?.priority === "fresh-check" && item(fresh, "stable-noted")?.isDue === true, "stable item with evidence skipped the fresh check");

  const failed = buildReviewQueue(graphOf([
    proposition("over", "stable"),
    proposition("missed", "learning"),
    proposition("other", "learning"),
  ], [
    practice({ id: "o1", propositionId: "over", passed: false, confidence: "high", practicedAt: shift(-2) }),
    practice({ id: "m1", propositionId: "missed", passed: false, confidence: "medium", practicedAt: shift(-1) }),
    practice({ id: "x1", propositionId: "other", passed: true, confidence: "high", practicedAt: shift(0) }),
  ]), NOW);
  const over = item(failed, "over");
  check(over?.priority === "urgent-repair" && over.isDue && over.intervalDays === 0, "high-confidence miss was not urgent");
  check(over?.dueAt === NOW.toISOString() && over.reason === "高把握答错，优先纠偏", `over reason=${over?.reason ?? "missing"}`);
  check(over?.calibration === "overconfident" && over.lastConfidence === "high" && over.lastPracticedAt === shift(-2), "overconfident metadata mismatch");
  const missed = item(failed, "missed");
  check(missed?.priority === "urgent-repair" && missed.reason === "上次作答未通过，建议尽快重练", `missed reason=${missed?.reason ?? "missing"}`);
  check(missed?.calibration === "calibrated", "medium-confidence miss was marked overconfident");

  const assisted = buildReviewQueue(graphOf([
    proposition("hint", "learning"),
    proposition("hint-legacy", "learning"),
  ], [
    practice({ id: "h1", propositionId: "hint", passed: true, assisted: true, confidence: "high", practicedAt: shift(-3) }),
    practice({ id: "h2", propositionId: "hint-legacy", passed: true, assisted: true, confidence: "low" }),
  ]), NOW);
  const hint = item(assisted, "hint");
  check(hint?.priority === "assisted-retest" && hint.isDue && hint.intervalDays === 1, "assisted pass was not a retest");
  check(hint?.dueAt === shift(-2) && hint.reason === "上次借助提示通过，待独立验证", `hint due=${hint?.dueAt ?? "missing"} ${hint?.reason ?? ""}`);
  const hintLegacy = item(assisted, "hint-legacy");
  check(hintLegacy?.dueAt === NOW.toISOString() && hintLegacy.isDue && hintLegacy.lastPracticedAt === null, "undated assisted pass was not due now");
  check(hintLegacy?.calibration === "fragile" && hintLegacy.priority === "assisted-retest", "assisted fragile pass left the assisted branch");

  const fragile = buildReviewQueue(graphOf([
    proposition("soft", "stable"),
    proposition("soft-old", "stable"),
    proposition("soft-legacy", "learning"),
  ], [
    practice({ id: "f1", propositionId: "soft", passed: true, confidence: "low", practicedAt: shift(0) }),
    practice({ id: "f2", propositionId: "soft-old", passed: true, confidence: "low", practicedAt: shift(-2) }),
    practice({ id: "f3", propositionId: "soft-legacy", passed: true, confidence: "low" }),
  ]), NOW);
  for (const id of ["soft", "soft-old", "soft-legacy"]) {
    const row = item(fragile, id);
    check(row?.priority === "assisted-retest" && row.isDue && row.intervalDays === 1, `${id} fragile pass was not due`);
    check(row?.reason === "低把握通过，理解尚不牢固，建议巩固", `${id} reason=${row?.reason ?? "missing"}`);
    check(row?.calibration === "fragile", `${id} calibration=${row?.calibration ?? "missing"}`);
  }
  check(item(fragile, "soft")?.dueAt === shift(1), `fresh fragile dueAt=${item(fragile, "soft")?.dueAt ?? "missing"}`);
  check(item(fragile, "soft-old")?.dueAt === shift(-1), `old fragile dueAt=${item(fragile, "soft-old")?.dueAt ?? "missing"}`);
  check(item(fragile, "soft-legacy")?.dueAt === NOW.toISOString(), "undated fragile dueAt was not now");

  const spacedProps: Proposition[] = [];
  const spacedRows: PracticeResult[] = [];
  const expectedIntervals = [1, 3, 7, 14, 30, 60, 60];
  for (let count = 1; count <= 7; count += 1) {
    const id = `streak-${String(count)}`;
    spacedProps.push(proposition(id, "learning"));
    for (let index = 0; index < count; index += 1) {
      spacedRows.push(practice({
        id: `${id}-${String(index)}`,
        propositionId: id,
        passed: true,
        confidence: "high",
        practicedAt: shift(0),
      }));
    }
  }
  const spaced = buildReviewQueue(graphOf(spacedProps, spacedRows), NOW);
  expectedIntervals.forEach((interval, index) => {
    const row = item(spaced, `streak-${String(index + 1)}`);
    check(row?.intervalDays === interval, `streak ${String(index + 1)} interval=${String(row?.intervalDays)}`);
    check(row?.priority === "stable" && row.isDue === false, `fresh streak ${String(index + 1)} was due`);
    check(row?.dueAt === shift(interval), `streak ${String(index + 1)} dueAt=${row?.dueAt ?? "missing"}`);
    check(row?.reason === "当前掌握较稳，暂未到期", `streak reason=${row?.reason ?? "missing"}`);
    check(row?.practiceCount === index + 1, `streak ${String(index + 1)} count=${String(row?.practiceCount)}`);
  });

  const boundaries = buildReviewQueue(graphOf([
    proposition("exact", "learning"),
    proposition("early", "learning"),
    proposition("broken", "learning"),
    proposition("after-hint", "learning"),
    proposition("hint-latest", "learning"),
    proposition("fragile-latest", "stable"),
  ], [
    practice({ id: "e1", propositionId: "exact", passed: true, confidence: "medium", practicedAt: shift(-1) }),
    practice({ id: "y1", propositionId: "early", passed: true, confidence: "high", practicedAt: shift(-1, 1) }),
    practice({ id: "b1", propositionId: "broken", passed: true, confidence: "high", practicedAt: shift(-4) }),
    practice({ id: "b2", propositionId: "broken", passed: false, confidence: "low", practicedAt: shift(-3) }),
    practice({ id: "b3", propositionId: "broken", passed: true, confidence: "high", practicedAt: shift(-2) }),
    practice({ id: "b4", propositionId: "broken", passed: true, confidence: "high", practicedAt: shift(0) }),
    practice({ id: "a1", propositionId: "after-hint", passed: true, confidence: "high", practicedAt: shift(-2) }),
    practice({ id: "a2", propositionId: "after-hint", passed: true, assisted: true, confidence: "high", practicedAt: shift(-1) }),
    practice({ id: "a3", propositionId: "after-hint", passed: true, confidence: "high", practicedAt: shift(0) }),
    practice({ id: "hl1", propositionId: "hint-latest", passed: true, confidence: "high", practicedAt: shift(-2) }),
    practice({ id: "hl2", propositionId: "hint-latest", passed: true, confidence: "high", practicedAt: shift(-1) }),
    practice({ id: "hl3", propositionId: "hint-latest", passed: true, assisted: true, confidence: "medium", practicedAt: shift(0) }),
    practice({ id: "fl1", propositionId: "fragile-latest", passed: true, confidence: "high", practicedAt: shift(-1) }),
    practice({ id: "fl2", propositionId: "fragile-latest", passed: true, confidence: "low", practicedAt: shift(0) }),
  ]), NOW);
  const exact = item(boundaries, "exact");
  check(exact?.priority === "due-review" && exact.isDue && exact.dueAt === NOW.toISOString() && exact.intervalDays === 1, "exact interval boundary was not due");
  check(exact?.reason === "距上次独立通过已满间隔，建议复练", `exact reason=${exact?.reason ?? "missing"}`);
  const early = item(boundaries, "early");
  check(early?.priority === "stable" && early.isDue === false && early.dueAt === shift(0, 1), `early dueAt=${early?.dueAt ?? "missing"} isDue=${String(early?.isDue)}`);
  check(item(boundaries, "broken")?.intervalDays === 3 && item(boundaries, "broken")?.priority === "stable", "failure in the middle did not reset the streak");
  check(item(boundaries, "after-hint")?.intervalDays === 1 && item(boundaries, "after-hint")?.priority === "stable", "assisted row stayed inside the independent streak");
  check(item(boundaries, "hint-latest")?.priority === "assisted-retest" && item(boundaries, "hint-latest")?.isDue === true, "latest hint followed the spaced schedule");
  check(item(boundaries, "fragile-latest")?.priority === "assisted-retest" && item(boundaries, "fragile-latest")?.intervalDays === 1, "latest fragile pass used the longer streak interval");

  const legacy = buildReviewQueue(graphOf([
    proposition("legacy-stable", "stable"),
    proposition("legacy-learning", "learning"),
    proposition("legacy-unknown", "unknown"),
  ], [
    practice({ id: "ls", propositionId: "legacy-stable", passed: true, confidence: "high", practicedAt: "not-a-date" }),
    practice({ id: "ll", propositionId: "legacy-learning", passed: true, confidence: "medium" }),
    practice({ id: "lu", propositionId: "legacy-unknown", passed: true, practicedAt: "2026/06/01" }),
  ]), NOW);
  const legacyStable = item(legacy, "legacy-stable");
  check(legacyStable?.priority === "stable" && legacyStable.isDue === false && legacyStable.dueAt === null, "undated stable pass was due");
  check(legacyStable?.intervalDays === 1 && legacyStable.lastPracticedAt === null && legacyStable.reason === "当前掌握较稳，暂未到期", "legacy stable interval/reason mismatch");
  for (const id of ["legacy-learning", "legacy-unknown"]) {
    const row = item(legacy, id);
    check(row?.priority === "due-review" && row.isDue && row.dueAt === null && row.intervalDays === 1, `${id} legacy pass was not due`);
    check(row?.reason === "距上次独立通过已满间隔，建议复练", `${id} reason=${row?.reason ?? "missing"}`);
  }

  const chrono = buildReviewQueue(graphOf([
    proposition("reordered", "learning"),
    proposition("sequence", "learning"),
  ], [
    practice({ id: "c-new", propositionId: "reordered", passed: true, confidence: "high", practicedAt: shift(-1) }),
    practice({ id: "c-old", propositionId: "reordered", passed: false, confidence: "high", practicedAt: shift(-5) }),
    practice({ id: "s-dated", propositionId: "sequence", passed: true, confidence: "high", practicedAt: shift(-1) }),
    practice({ id: "s-undated", propositionId: "sequence", passed: false, confidence: "low" }),
  ]), NOW);
  check(item(chrono, "reordered")?.priority === "due-review" && item(chrono, "reordered")?.lastPracticedAt === shift(-1), "dated history followed array order");
  check(item(chrono, "sequence")?.priority === "urgent-repair" && item(chrono, "sequence")?.lastPracticedAt === null, "mixed history ignored record order");
  check(item(chrono, "sequence")?.reason === "上次作答未通过，建议尽快重练", "undated latest failure used the overconfident reason");

  const ordering = buildReviewQueue(graphOf([
    proposition("urgent-b", "learning"),
    proposition("urgent-a", "learning"),
    proposition("assist-z", "learning"),
    proposition("assist-a", "learning"),
    proposition("frag", "learning"),
    proposition("due-z", "learning"),
    proposition("due-a", "learning"),
    proposition("fresh-b", "learning"),
    proposition("fresh-a", "learning"),
    proposition("wait-b", "unknown"),
    proposition("wait-a", "unknown"),
    proposition("s-a", "stable"),
    proposition("s-b", "stable"),
    proposition("s-soon", "stable"),
    proposition("s-legacy", "stable"),
    proposition("example-urgent", "learning", { isExample: true, text: "demo miss" }),
    proposition("prior", "stable", { text: "A definition used by the next claim" }),
  ], [
    practice({ id: "ub", propositionId: "urgent-b", passed: false, confidence: "low", practicedAt: shift(-1) }),
    practice({ id: "ua", propositionId: "urgent-a", passed: false, confidence: "high", practicedAt: shift(-2) }),
    practice({ id: "az", propositionId: "assist-z", passed: true, assisted: true, confidence: "high", practicedAt: shift(-5) }),
    practice({ id: "aa", propositionId: "assist-a", passed: true, assisted: true, confidence: "high", practicedAt: shift(-1) }),
    practice({ id: "fg", propositionId: "frag", passed: true, confidence: "low", practicedAt: shift(0) }),
    practice({ id: "dz", propositionId: "due-z", passed: true, confidence: "high", practicedAt: shift(-5) }),
    practice({ id: "da", propositionId: "due-a", passed: true, confidence: "high", practicedAt: shift(-1) }),
    practice({ id: "sa", propositionId: "s-a", passed: true, confidence: "high", practicedAt: shift(0) }),
    practice({ id: "sb", propositionId: "s-b", passed: true, confidence: "high", practicedAt: shift(0) }),
    practice({ id: "ss", propositionId: "s-soon", passed: true, confidence: "high", practicedAt: shift(0) }),
    practice({ id: "sl", propositionId: "s-legacy", passed: true, confidence: "medium" }),
    practice({ id: "ex", propositionId: "example-urgent", passed: false, confidence: "high", practicedAt: shift(-1) }),
    practice({ id: "demo", propositionId: "prior", passed: false, confidence: "high", practicedAt: shift(-1) }),
  ], { topic: "local-demo" }), NOW);
  const expectedOrder = [
    "urgent-a", "urgent-b",
    "assist-z", "assist-a", "frag",
    "due-z", "due-a",
    "fresh-a", "fresh-b",
    "wait-a", "wait-b",
    "s-a", "s-b", "s-soon", "s-legacy",
  ];
  check(
    ordering.items.map((row) => row.propositionId).join(",") === expectedOrder.join(","),
    `queue order=${ordering.items.map((row) => row.propositionId).join(",")}`,
  );
  check(!ordering.items.some((row) => row.propositionId === "example-urgent" || row.propositionId === "prior"), "example proposition entered the queue");
  const dueCount = ordering.items.filter((row) => row.isDue).length;
  const urgentCount = ordering.items.filter((row) => row.priority === "urgent-repair" || row.priority === "assisted-retest").length;
  check(ordering.dueCount === dueCount && ordering.dueCount === 9, `dueCount=${String(ordering.dueCount)}`);
  check(ordering.urgentCount === urgentCount && ordering.urgentCount === 5, `urgentCount=${String(ordering.urgentCount)}`);
  check(ordering.generatedAt === NOW.toISOString(), "ordering queue did not stamp generatedAt");

  const ignored: ReasoningStep = { id: "other-why", propositionId: "elsewhere", because: "无关", source: "teach" };
  const isolated = buildReviewQueue(graphOf([
    proposition("solo", "unknown"),
  ], [
    practice({ id: "foreign", propositionId: "elsewhere", passed: false, confidence: "high", practicedAt: shift(-1) }),
  ], { reasoning: [ignored] }), NOW);
  check(item(isolated, "solo")?.priority === "fresh-check" && item(isolated, "solo")?.isDue === false, "another proposition's practice changed this item");

  const fragileReset = buildReviewQueue(graphOf([
    proposition("fragile-streak", "stable"),
    proposition("fragile-tag-only", "stable"),
  ], [
    practice({ id: "fs1", propositionId: "fragile-streak", passed: true, confidence: "low", practicedAt: shift(-2) }),
    practice({ id: "fs2", propositionId: "fragile-streak", passed: true, confidence: "low", practicedAt: shift(-1) }),
    practice({ id: "fs3", propositionId: "fragile-streak", passed: true, confidence: "medium", practicedAt: shift(0) }),
    practice({ id: "ft1", propositionId: "fragile-tag-only", passed: true, calibration: "fragile", practicedAt: shift(-2) }),
    practice({ id: "ft2", propositionId: "fragile-tag-only", passed: true, practicedAt: shift(0) }),
  ]), NOW);
  check(item(fragileReset, "fragile-streak")?.intervalDays === 1, `fragile passes inflated streak: intervalDays=${String(item(fragileReset, "fragile-streak")?.intervalDays)}`);
  check(item(fragileReset, "fragile-tag-only")?.intervalDays === 1, `calibration-only fragile pass inflated streak: intervalDays=${String(item(fragileReset, "fragile-tag-only")?.intervalDays)}`);
  const fragileLatest = buildReviewQueue(graphOf([
    proposition("fragile-latest", "stable"),
  ], [
    practice({ id: "fl1", propositionId: "fragile-latest", passed: true, calibration: "fragile", practicedAt: shift(0) }),
  ]), NOW);
  check(item(fragileLatest, "fragile-latest")?.priority === "assisted-retest" && item(fragileLatest, "fragile-latest")?.calibration === "fragile", "persisted fragile calibration without confidence was ignored");

  const labeled = buildReviewQueue(graphOf([
    proposition("prop-chapter-1", "learning", {
      text: "潮位决定安全靠泊窗口的长短与余量。",
      sources: [{ documentId: "doc-1", page: 1, quote: "摘录", annotationId: "ann-1", chapterTitle: "潮汐与靠泊" }],
    }),
    proposition("abcdefghij", "learning", { text: "另一条完全不同的命题正文。" }),
    proposition("learned", "learning"),
  ]), NOW);
  const chapterItem = item(labeled, "prop-chapter-1");
  check(chapterItem?.promptLabel === "潮汐与靠泊" && chapterItem.text.includes("潮位决定"), "chapter promptLabel was not kept beside the statement");
  check(!chapterItem?.promptLabel.includes("潮位决定安全靠泊窗口的长短与余量"), "chapter promptLabel included the statement");
  const shortItem = item(labeled, "abcdefghij");
  check(shortItem?.promptLabel === "命题 #abcdefgh", `short promptLabel=${shortItem?.promptLabel ?? "missing"}`);
  check(Boolean(shortItem?.text) && !shortItem?.promptLabel.includes(shortItem.text), "short promptLabel included the statement");
  const collided = item(labeled, "learned");
  check(Boolean(collided?.promptLabel.startsWith("命题 #")) && !collided?.promptLabel.includes("learned"), `id promptLabel leaked the statement: ${collided?.promptLabel ?? "missing"}`);
}

try {
  run();
} catch (error) {
  reasons.push(error instanceof Error ? error.stack ?? error.message : String(error));
}

if (reasons.length > 0) {
  for (const reason of reasons) console.log(reason);
  process.exitCode = 1;
} else {
  console.log("ok");
}
