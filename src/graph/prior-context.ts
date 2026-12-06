import type { CalibrationTag, ConfidenceLevel, Graph, PropositionStatus } from "./types.ts";

export interface PriorContextItem {
  id: string;
  text: string;
  status: PropositionStatus;
  evidenceSummary: string;
  relation: "prerequisite" | "related";
}

export interface PriorContextQuery {
  goal: string;
  targetId?: string;
  chapterTitle?: string;
  chapterExcerpt?: string;
  limit?: number;
}

export interface PriorContextResult {
  items: PriorContextItem[];
  allowedExistingIds: string[];
  reusedStableIds: string[];
}

export function classifyCalibration(passed: boolean, confidence?: ConfidenceLevel): CalibrationTag {
  if (!passed && confidence === "high") return "overconfident";
  if (passed && confidence === "low") return "fragile";
  return "calibrated";
}

/** Contract stub: Wave 1 Shard 1 replaces this with full graph prerequisite & lexical retrieval. */
export function retrievePriorContext(_graph: Graph, _query: PriorContextQuery): PriorContextResult {
  return { items: [], allowedExistingIds: [], reusedStableIds: [] };
}
