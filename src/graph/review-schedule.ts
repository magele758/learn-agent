import type { CalibrationTag, ConfidenceLevel, Graph, PropositionStatus } from "./types.ts";

export type ReviewPriority = "urgent-repair" | "assisted-retest" | "due-review" | "fresh-check" | "stable";

export interface ReviewQueueItem {
  propositionId: string;
  text: string;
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

export interface ReviewQueueSummary {
  generatedAt: string;
  dueCount: number;
  urgentCount: number;
  items: ReviewQueueItem[];
}

/** Contract stub: Wave 1 Shard 1 replaces this with proposition-level spaced-review scheduling. */
export function buildReviewQueue(_graph: Graph, now: Date = new Date()): ReviewQueueSummary {
  return { generatedAt: now.toISOString(), dueCount: 0, urgentCount: 0, items: [] };
}
