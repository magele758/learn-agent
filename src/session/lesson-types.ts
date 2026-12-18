import type { StudyBatch } from "../graph/study-write.ts";
import type { CalibrationTag, ConfidenceLevel, PropositionSource, PropositionStatus } from "../graph/types.ts";

export class StudyError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "StudyError";
    this.status = status;
  }
}

export type LessonKind = "probe" | "plan" | "predict" | "check" | "repair" | "lesson-end";
export type PracticeKind = "problem" | "practice-result" | "practice-end";
export type ViewKind = LessonKind | PracticeKind;
export type PlanState = "held" | "pending" | "current" | "checked";
export type Verdict = "held" | "gap" | "unclear";
export type Confidence = ConfidenceLevel;
export type { CalibrationTag };

export interface PriorContextItem {
  id: string;
  text: string;
  status: PropositionStatus;
  evidenceSummary: string;
  relation: "prerequisite" | "related";
}

export interface Origin {
  documentId: string;
  page: number;
  annotationId?: string;
}

export interface TranscriptItem {
  id: string;
  role: "learner" | "tutor";
  text: string;
}

export interface PlanNode {
  id: string;
  label: string;
  prerequisiteIds: string[];
  state: PlanState;
  reused?: boolean;
}

export interface PlanView {
  version: number;
  goalNodeId: string;
  currentNodeId: string | null;
  changeReason: string;
  nodes: PlanNode[];
}

export interface DraftNode {
  id: string;
  label: string;
  text: string;
  prerequisiteIds: string[];
}

export interface ProbeRecord {
  kind: "probe";
  propositionId: string;
  question: string;
  answer: string;
  thinking?: string;
  confidence?: Confidence;
  verdict: Verdict;
  reason: string;
  written: boolean;
}

export interface StepRecord {
  kind: "checked-step";
  propositionId: string;
  prerequisiteIds: string[];
  because: string;
  checkAnswer: string;
  checkReason: string;
  thinking?: string;
  confidence?: Confidence;
  calibration?: CalibrationTag;
  hint?: string;
  earliestStepId?: string;
  written: boolean;
}

export type LessonRecord = ProbeRecord | StepRecord;

export interface LessonState {
  phase: LessonKind;
  promptId: string;
  prompt: string;
  explanation: string;
  changeReason: string;
  planVersion: number;
  goalNodeId: string;
  currentId: string | null;
  nodes: DraftNode[];
  heldIds: string[];
  checkedIds: string[];
  blockedStepId: string | null;
  proposed: { changeReason: string; goalNodeId: string; nodes: DraftNode[] } | null;
  gradeHint?: string;
  earliestStepId?: string;
  priorContext?: PriorContextItem[];
  reusedIds?: string[];
  records: LessonRecord[];
  sources: PropositionSource[];
}

export interface PracticeProblem {
  promptId: string;
  prompt: string;
  solution: string;
  rubric: string;
  propositionId: string;
  hint: string;
  hintShown: boolean;
  sources: PropositionSource[];
}

export interface PracticeResultBody {
  promptId: string;
  prompt: string;
  answer: string;
  passed: boolean;
  assisted: boolean;
  feedback: string;
  solution: string;
  propositionId: string;
  thinking?: string;
  confidence?: Confidence;
  calibration?: CalibrationTag;
  sources: PropositionSource[];
}

export interface PracticeState {
  phase: PracticeKind;
  propositionIds: string[];
  usedIds: string[];
  askedPrompts: string[];
  problem: PracticeProblem | null;
  result: PracticeResultBody | null;
}

/** Intermediate graph write. Not part of the learner-facing view. */
export interface PendingWrite {
  requestId: string;
  fingerprint: string;
  batch: StudyBatch;
  practiceResult?: PracticeResultBody;
  saveClaims?: boolean;
}

export interface StudySession {
  chapter?: { title: string; book: string; excerpt: string };
  topicId?: string;
  id: string;
  updatedAt?: string;
  mode: "lesson" | "practice";
  revision: number;
  goal: string;
  origin?: Origin;
  targetId?: string;
  transcript: TranscriptItem[];
  requests: Record<string, string>;
  pending: PendingWrite | null;
  lesson: LessonState | null;
  practice: PracticeState | null;
}

export interface LessonRequest {
  mode: "lesson";
  goal: string;
  targetId?: string;
  topicId?: string;
  origin?: Origin;
}

export interface PracticeRequest {
  mode: "practice";
  propositionIds: string[];
  origin?: Origin;
}

export type StudyRequest = LessonRequest | PracticeRequest;

export interface StudyAction {
  requestId: string;
  revision: number;
  type: "answer" | "hint" | "continue" | "revise" | "split-step" | "save-claims" | "next" | "abandon";
  promptId?: string;
  answer?: string;
  thinking?: string;
  confidence?: Confidence;
  text?: string;
}

export interface StudyOptions {
  complete?: (prompt: string) => Promise<string>;
}

export interface ViewHead {
  id: string;
  mode: "lesson" | "practice";
  revision: number;
  kind: ViewKind;
}

export interface StudyListItem {
  id: string;
  mode: "lesson" | "practice";
  title: string;
  kind: ViewKind;
  updatedAt: string;
  completed: boolean;
}
