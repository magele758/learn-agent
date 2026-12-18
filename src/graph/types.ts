export type PropositionStatus = "unknown" | "learning" | "stable";
export type ConfidenceLevel = "low" | "medium" | "high";
export type CalibrationTag = "calibrated" | "overconfident" | "fragile";

export interface PropositionSource {
  chapterTitle?: string;
  documentId: string;
  page: number;
  quote: string;
  annotationId: string;
}

export interface Proposition {
  id: string;
  text: string;
  status: PropositionStatus;
  evidence: string[];
  sources?: PropositionSource[];
  isExample?: boolean;
}

export const DEMO_PROPOSITIONS = [
  { id: "prior", text: "A definition used by the next claim" },
  { id: "claim", text: "The claim that depends on the definition" },
] as const;

export function isExampleProposition(topic: string, item: Proposition): boolean {
  if (item.isExample !== undefined) return item.isExample;
  return topic === "local-demo" && DEMO_PROPOSITIONS.some((seed) => seed.id === item.id && seed.text === item.text);
}

export interface Dependency {
  id: string;
  prerequisiteId: string;
  targetId: string;
}

export interface ReasoningStep {
  id: string;
  propositionId: string;
  because: string;
  source: "teach" | "practice";
  /** Canonical prerequisite ids. An empty array means the step stated none. */
  prerequisiteIds?: string[];
  thinking?: string;
  confidence?: ConfidenceLevel;
}

export interface PracticeResult {
  id: string;
  propositionId: string;
  prompt: string;
  answer: string;
  passed: boolean;
  assisted?: boolean;
  reason?: string;
  sessionId?: string;
  practicedAt?: string;
  thinking?: string;
  confidence?: ConfidenceLevel;
  calibration?: CalibrationTag;
  /** Non-spoiling nudge. Not copied into prior-context text or evidence. */
  hint?: string;
  /** Earliest wrong reasoning step, when it was one of the graded step ids. */
  earliestStepId?: string;
}

/** Idempotency receipt for one commitStudyBatch id. */
export interface StudyCommit {
  fingerprint: string;
  aliases: Record<string, string>;
}

export interface Graph {
  topic: string;
  propositions: Proposition[];
  dependencies: Dependency[];
  reasoning: ReasoningStep[];
  practice: PracticeResult[];
  studyCommits?: Record<string, StudyCommit>;
}

export function emptyGraph(topic: string): Graph {
  return { topic, propositions: [], dependencies: [], reasoning: [], practice: [] };
}
