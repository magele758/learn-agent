import { classifyCalibration } from "./prior-context.ts";
import {
  isExampleProposition,
  type CalibrationTag,
  type ConfidenceLevel,
  type Graph,
  type PracticeResult,
  type Proposition,
  type PropositionStatus,
} from "./types.ts";

export type ReviewPriority = "urgent-repair" | "assisted-retest" | "due-review" | "fresh-check" | "stable";

export interface ReviewQueueItem {
  propositionId: string;
  /** Internal statement. List APIs and the review strip must not show this before practice starts. */
  text: string;
  /** Chapter title, or `命题 #<短id>`. Never includes `text`. */
  promptLabel: string;
  status: PropositionStatus;
  priority: ReviewPriority;
  isDue: boolean;
  dueAt: string | null;
  intervalDays: number;
  lastPracticedAt: string | null;
  lastConfidence?: ConfidenceLevel;
  calibration?: CalibrationTag;
  reason: string;
  practiceCount: number;
}

export type ReviewQueuePublicItem = Omit<ReviewQueueItem, "text">;

export interface ReviewQueueSummary {
  generatedAt: string;
  dueCount: number;
  urgentCount: number;
  items: ReviewQueueItem[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const REVIEW_INTERVALS = [1, 3, 7, 14, 30, 60] as const;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2}))?$/;

const REASON_OVERCONFIDENT = "高把握答错，优先纠偏";
const REASON_FAILED = "上次作答未通过，建议尽快重练";
const REASON_ASSISTED = "上次借助提示通过，待独立验证";
const REASON_FRAGILE = "低把握通过，理解尚不牢固，建议巩固";
const REASON_DUE = "距上次独立通过已满间隔，建议复练";
const REASON_STABLE = "当前掌握较稳，暂未到期";
const REASON_FRESH = "已学过但尚未独立练习，建议检验";
const REASON_UNSTARTED = "尚未开始练习";

interface TimedPractice {
  row: PracticeResult;
  at: number | null;
}

function validTime(value: string | undefined): number | null {
  if (!value || !ISO_TIME.test(value)) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
}

function plusDays(ms: number, days: number): string {
  return new Date(ms + days * DAY_MS).toISOString();
}

function compareId(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function dueSortKey(dueAt: string | null): number {
  if (!dueAt) return Number.POSITIVE_INFINITY;
  const time = Date.parse(dueAt);
  return Number.isNaN(time) ? Number.POSITIVE_INFINITY : time;
}

/** Fully dated logs follow the clock. A missing timestamp falls back to record order. */
function practiceHistory(graph: Graph, propositionId: string): TimedPractice[] {
  const matched = graph.practice
    .map((row, index) => ({ row, index, at: validTime(row.practicedAt) }))
    .filter((item) => item.row.propositionId === propositionId);
  if (matched.length > 0 && matched.every((item) => item.at !== null)) {
    matched.sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || a.index - b.index);
  }
  return matched.map(({ row, at }) => ({ row, at }));
}

function rowCalibration(row: PracticeResult): CalibrationTag {
  return row.calibration ?? classifyCalibration(row.passed, row.confidence);
}

function trailingIndependentPasses(history: TimedPractice[]): number {
  let streak = 0;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const row = history[index]?.row;
    if (!row || !row.passed || row.assisted === true || rowCalibration(row) === "fragile") break;
    streak += 1;
  }
  return streak;
}

function intervalForStreak(streak: number): number {
  const index = Math.min(Math.max(streak - 1, 0), REVIEW_INTERVALS.length - 1);
  return REVIEW_INTERVALS[index] ?? REVIEW_INTERVALS[0];
}

function hash8(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0").slice(0, 8);
}

/** Display label for the due list. Chapter title wins; otherwise a short id that is not the statement. */
export function promptLabelFor(proposition: Proposition): string {
  const text = proposition.text.trim();
  const chapter = proposition.sources
    ?.map((source) => source.chapterTitle?.trim() ?? "")
    .find((title) => title !== "" && (text === "" || !title.includes(text)));
  if (chapter) return chapter;
  const direct = proposition.id.length <= 8 ? proposition.id : proposition.id.slice(0, 8);
  const labeled = `命题 #${direct}`;
  if (text !== "" && labeled.includes(text)) return `命题 #${hash8(proposition.id)}`;
  return labeled;
}

function hasStudyTrace(graph: Graph, proposition: Proposition): boolean {
  if (proposition.evidence.some((entry) => entry.trim().length > 0)) return true;
  return graph.reasoning.some((step) => step.propositionId === proposition.id);
}

function sortRank(item: ReviewQueueItem): number {
  switch (item.priority) {
    case "urgent-repair":
      return 0;
    case "assisted-retest":
      return 1;
    case "due-review":
      return 2;
    case "fresh-check":
      return item.isDue ? 3 : 4;
    case "stable":
      return 5;
  }
}

function compareDue(a: string | null, b: string | null): number {
  const left = dueSortKey(a);
  const right = dueSortKey(b);
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function compareItems(a: ReviewQueueItem, b: ReviewQueueItem): number {
  return sortRank(a) - sortRank(b) || compareDue(a.dueAt, b.dueAt) || compareId(a.propositionId, b.propositionId);
}

function scheduleProposition(graph: Graph, proposition: Proposition, now: Date): ReviewQueueItem {
  const history = practiceHistory(graph, proposition.id);
  const latest = history[history.length - 1];
  let priority: ReviewPriority;
  let isDue: boolean;
  let dueAt: string | null;
  let intervalDays: number;
  let reason: string;
  let calibration: CalibrationTag | undefined;
  if (!latest) {
    const studied = proposition.status === "learning" || hasStudyTrace(graph, proposition);
    intervalDays = 0;
    if (studied) {
      priority = "fresh-check";
      isDue = true;
      dueAt = now.toISOString();
      reason = REASON_FRESH;
    } else if (proposition.status === "unknown") {
      priority = "fresh-check";
      isDue = false;
      dueAt = null;
      reason = REASON_UNSTARTED;
    } else {
      priority = "stable";
      isDue = false;
      dueAt = null;
      intervalDays = 0;
      reason = REASON_STABLE;
    }
  } else {
    calibration = rowCalibration(latest.row);
    if (!latest.row.passed) {
      priority = "urgent-repair";
      intervalDays = 0;
      isDue = true;
      dueAt = now.toISOString();
      reason = calibration === "overconfident" ? REASON_OVERCONFIDENT : REASON_FAILED;
    } else if (latest.row.assisted === true) {
      priority = "assisted-retest";
      intervalDays = 1;
      isDue = true;
      dueAt = latest.at === null ? now.toISOString() : plusDays(latest.at, 1);
      reason = REASON_ASSISTED;
    } else if (calibration === "fragile") {
      // A fresh low-confidence pass stays due so the weak spot is visible immediately.
      priority = "assisted-retest";
      intervalDays = 1;
      isDue = true;
      dueAt = latest.at === null ? now.toISOString() : plusDays(latest.at, 1);
      reason = REASON_FRAGILE;
    } else {
      intervalDays = intervalForStreak(trailingIndependentPasses(history));
      if (latest.at === null) {
        dueAt = null;
        isDue = proposition.status !== "stable";
      } else {
        const dueMs = latest.at + intervalDays * DAY_MS;
        dueAt = new Date(dueMs).toISOString();
        isDue = now.getTime() >= dueMs;
      }
      if (isDue) {
        priority = "due-review";
        reason = REASON_DUE;
      } else {
        priority = "stable";
        reason = REASON_STABLE;
      }
    }
  }
  const item: ReviewQueueItem = {
    propositionId: proposition.id,
    text: proposition.text,
    promptLabel: promptLabelFor(proposition),
    status: proposition.status,
    priority,
    isDue,
    dueAt,
    intervalDays,
    lastPracticedAt: latest?.at == null ? null : latest.row.practicedAt ?? null,
    reason,
    practiceCount: history.length,
  };
  if (latest?.row.confidence) item.lastConfidence = latest.row.confidence;
  if (calibration) item.calibration = calibration;
  return item;
}

/** Fields the review list may show. `text` stays on the in-memory queue for later question generation. */
export function reviewQueueForClient(summary: ReviewQueueSummary): Omit<ReviewQueueSummary, "items"> & {
  items: ReviewQueuePublicItem[];
} {
  return {
    generatedAt: summary.generatedAt,
    dueCount: summary.dueCount,
    urgentCount: summary.urgentCount,
    items: summary.items.map((item) => {
      const { text: _statement, ...publicItem } = item;
      return publicItem;
    }),
  };
}

export function buildReviewQueue(graph: Graph, now: Date = new Date()): ReviewQueueSummary {
  const items = graph.propositions
    .filter((proposition) => !isExampleProposition(graph.topic, proposition))
    .map((proposition) => scheduleProposition(graph, proposition, now))
    .sort(compareItems);
  return {
    generatedAt: now.toISOString(),
    dueCount: items.filter((item) => item.isDue).length,
    urgentCount: items.filter((item) => item.priority === "urgent-repair" || item.priority === "assisted-retest").length,
    items,
  };
}
