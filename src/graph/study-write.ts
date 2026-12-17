import { createHash } from "node:crypto";
import { updateGraph } from "./store.ts";
import type { CalibrationTag, ConfidenceLevel, Graph, Proposition, PropositionStatus } from "./types.ts";

export interface ClaimOperation {
  kind: "claim";
  id: string;
  text: string;
}

export interface ProbeOperation {
  kind: "probe";
  propositionId: string;
  question: string;
  answer: string;
  thinking?: string;
  confidence?: "low" | "medium" | "high";
  verdict: "held" | "gap" | "unclear";
  reason: string;
}

export interface CheckedStepOperation {
  kind: "checked-step";
  propositionId: string;
  prerequisiteIds: string[];
  because: string;
  checkAnswer: string;
  checkReason: string;
  thinking?: string;
  confidence?: ConfidenceLevel;
  calibration?: CalibrationTag;
}

export interface PracticeOperation {
  kind: "practice";
  propositionId: string;
  prompt: string;
  answer: string;
  passed: boolean;
  assisted: boolean;
  reason: string;
  thinking?: string;
  confidence?: ConfidenceLevel;
  calibration?: CalibrationTag;
  hint?: string;
  earliestStepId?: string;
}

export type StudyOperation = ClaimOperation | ProbeOperation | CheckedStepOperation | PracticeOperation;

export interface StudyBatch {
  id: string;
  sessionId: string;
  operations: StudyOperation[];
}

const CLAIM_KEYS = ["kind", "id", "text"];
const PROBE_KEYS = ["kind", "propositionId", "question", "answer", "thinking", "confidence", "verdict", "reason"];
const STEP_KEYS = [
  "kind",
  "propositionId",
  "prerequisiteIds",
  "because",
  "checkAnswer",
  "checkReason",
  "thinking",
  "confidence",
  "calibration",
];
const PRACTICE_KEYS = [
  "kind",
  "propositionId",
  "prompt",
  "answer",
  "passed",
  "assisted",
  "reason",
  "thinking",
  "confidence",
  "calibration",
  "hint",
  "earliestStepId",
];

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} is invalid`);
  }
  return value as Record<string, unknown>;
}

function assertKeys(record: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw new Error(`unexpected field: ${key}`);
  }
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${label} is empty`);
  return value.trim();
}

function requireBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${label} must be a boolean`);
  return value;
}

function compactText(value: string): string {
  return value.replace(/\s+/g, "");
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const item = record[key];
      if (item !== undefined) sorted[key] = canonical(item);
    }
    return sorted;
  }
  return value;
}

function fingerprintOf(sessionId: string, operations: StudyOperation[]): string {
  const body = JSON.stringify(canonical({ sessionId, operations }));
  return createHash("sha256").update(body).digest("hex");
}

function normalizeBatch(batch: StudyBatch): StudyBatch {
  const record = asRecord(batch, "study batch");
  assertKeys(record, ["id", "sessionId", "operations"]);
  if (!Array.isArray(record.operations)) throw new Error("operations are invalid");
  return {
    id: requireString(record.id, "batch id"),
    sessionId: requireString(record.sessionId, "sessionId"),
    operations: record.operations.map((item, index) => normalizeOperation(item, index)),
  };
}

function normalizeOperation(value: unknown, index: number): StudyOperation {
  const record = asRecord(value, `operation ${String(index)}`);
  const kind = record.kind;
  if (kind === "claim") return normalizeClaim(record);
  if (kind === "probe") return normalizeProbe(record);
  if (kind === "checked-step") return normalizeStep(record);
  if (kind === "practice") return normalizePractice(record);
  throw new Error(`unexpected operation: ${String(kind)}`);
}

function normalizeClaim(record: Record<string, unknown>): ClaimOperation {
  assertKeys(record, CLAIM_KEYS);
  return { kind: "claim", id: requireString(record.id, "claim id"), text: requireString(record.text, "claim text") };
}

function normalizeProbe(record: Record<string, unknown>): ProbeOperation {
  assertKeys(record, PROBE_KEYS);
  const verdict = record.verdict;
  if (verdict !== "held" && verdict !== "gap" && verdict !== "unclear") throw new Error("verdict is invalid");
  const probe: ProbeOperation = {
    kind: "probe",
    propositionId: requireString(record.propositionId, "propositionId"),
    question: requireString(record.question, "question"),
    answer: requireString(record.answer, "answer"),
    verdict,
    reason: requireString(record.reason, "reason"),
  };
  if (record.confidence !== undefined) {
    if (record.confidence !== "low" && record.confidence !== "medium" && record.confidence !== "high") {
      throw new Error("confidence is invalid");
    }
    probe.confidence = record.confidence;
  }
  if (record.thinking !== undefined) {
    if (typeof record.thinking !== "string") throw new Error("thinking is invalid");
    probe.thinking = record.thinking;
  }
  return probe;
}

function normalizeOptionalMeta(
  record: Record<string, unknown>,
): { thinking?: string; confidence?: ConfidenceLevel; calibration?: CalibrationTag } {
  const out: { thinking?: string; confidence?: ConfidenceLevel; calibration?: CalibrationTag } = {};
  if (record.confidence !== undefined) {
    if (record.confidence !== "low" && record.confidence !== "medium" && record.confidence !== "high") {
      throw new Error("confidence is invalid");
    }
    out.confidence = record.confidence;
  }
  if (record.thinking !== undefined) {
    if (typeof record.thinking !== "string") throw new Error("thinking is invalid");
    out.thinking = record.thinking;
  }
  if (record.calibration !== undefined) {
    if (record.calibration !== "calibrated" && record.calibration !== "overconfident" && record.calibration !== "fragile") {
      throw new Error("calibration is invalid");
    }
    out.calibration = record.calibration;
  }
  return out;
}

function normalizeStep(record: Record<string, unknown>): CheckedStepOperation {
  assertKeys(record, STEP_KEYS);
  if (!Array.isArray(record.prerequisiteIds)) throw new Error("prerequisiteIds are invalid");
  return {
    kind: "checked-step",
    propositionId: requireString(record.propositionId, "propositionId"),
    prerequisiteIds: record.prerequisiteIds.map((item, index) => requireString(item, `prerequisiteIds[${String(index)}]`)),
    because: requireString(record.because, "because"),
    checkAnswer: requireString(record.checkAnswer, "checkAnswer"),
    checkReason: requireString(record.checkReason, "checkReason"),
    ...normalizeOptionalMeta(record),
  };
}

function optionalStoredString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${label} is invalid`);
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function normalizePractice(record: Record<string, unknown>): PracticeOperation {
  assertKeys(record, PRACTICE_KEYS);
  const hint = optionalStoredString(record.hint, "hint");
  const earliestStepId = optionalStoredString(record.earliestStepId, "earliestStepId");
  return {
    kind: "practice",
    propositionId: requireString(record.propositionId, "propositionId"),
    prompt: requireString(record.prompt, "prompt"),
    answer: requireString(record.answer, "answer"),
    passed: requireBoolean(record.passed, "passed"),
    assisted: requireBoolean(record.assisted, "assisted"),
    reason: requireString(record.reason, "reason"),
    ...normalizeOptionalMeta(record),
    ...(hint ? { hint } : {}),
    ...(earliestStepId ? { earliestStepId } : {}),
  };
}

function resolveId(id: string, aliases: Record<string, string>): string {
  return aliases[id] ?? id;
}

function findProposition(graph: Graph, id: string): Proposition | undefined {
  return graph.propositions.find((item) => item.id === id);
}

function requireProposition(graph: Graph, id: string): Proposition {
  const found = findProposition(graph, id);
  if (!found) throw new Error(`missing proposition ${id}`);
  return found;
}

function nextId(prefix: string, ids: string[]): string {
  const used = new Set(ids);
  let n = ids.length + 1;
  while (used.has(`${prefix}-${String(n)}`)) n += 1;
  return `${prefix}-${String(n)}`;
}

function applyClaim(graph: Graph, op: ClaimOperation, aliases: Record<string, string>): void {
  const compact = compactText(op.text);
  const byId = findProposition(graph, op.id);
  if (byId) {
    if (compactText(byId.text) !== compact) throw new Error(`proposition id conflict: ${op.id}`);
    aliases[op.id] = byId.id;
    return;
  }
  const byText = graph.propositions.find((item) => compactText(item.text) === compact);
  if (byText) {
    aliases[op.id] = byText.id;
    return;
  }
  graph.propositions.push({
    id: op.id,
    text: op.text,
    status: "unknown",
    evidence: [],
    sources: [],
  });
  aliases[op.id] = op.id;
}

function applyProbe(graph: Graph, op: ProbeOperation, aliases: Record<string, string>): void {
  const item = requireProposition(graph, resolveId(op.propositionId, aliases));
  const confidence = op.confidence ? ` ${op.confidence}` : "";
  item.evidence.push(`probe ${op.verdict}${confidence}: ${op.answer} (${op.reason})`);
  item.status = probeStatus(item.status, op.verdict);
}

function probeStatus(status: PropositionStatus, verdict: ProbeOperation["verdict"]): PropositionStatus {
  if (verdict === "unclear") return status;
  if (verdict === "held") return status === "unknown" ? "learning" : status;
  return "learning";
}

/** True when nodeId already depends on ancestorId, walking prerequisite links. */
function dependsOn(graph: Graph, nodeId: string, ancestorId: string): boolean {
  const seen = new Set<string>();
  const stack = [nodeId];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || seen.has(current)) continue;
    seen.add(current);
    for (const edge of graph.dependencies) {
      if (edge.targetId !== current) continue;
      if (edge.prerequisiteId === ancestorId) return true;
      stack.push(edge.prerequisiteId);
    }
  }
  return false;
}

function applyCheckedStep(graph: Graph, op: CheckedStepOperation, aliases: Record<string, string>): void {
  const propositionId = resolveId(op.propositionId, aliases);
  const item = requireProposition(graph, propositionId);
  const prerequisiteIds: string[] = [];
  const seen = new Set<string>();
  for (const raw of op.prerequisiteIds) {
    const id = resolveId(raw, aliases);
    if (seen.has(id)) continue;
    seen.add(id);
    prerequisiteIds.push(id);
  }
  for (const prerequisiteId of prerequisiteIds) {
    if (prerequisiteId === propositionId || dependsOn(graph, prerequisiteId, propositionId)) {
      throw new Error(`dependency cycle: ${prerequisiteId} -> ${propositionId}`);
    }
    requireProposition(graph, prerequisiteId);
    const exists = graph.dependencies.some(
      (edge) => edge.prerequisiteId === prerequisiteId && edge.targetId === propositionId,
    );
    if (exists) continue;
    graph.dependencies.push({
      id: nextId("dep", graph.dependencies.map((edge) => edge.id)),
      prerequisiteId,
      targetId: propositionId,
    });
  }
  graph.reasoning.push({
    id: nextId("reason", graph.reasoning.map((step) => step.id)),
    propositionId,
    because: op.because,
    source: "teach",
    prerequisiteIds,
    ...(op.thinking?.trim() ? { thinking: op.thinking.trim() } : {}),
    ...(op.confidence ? { confidence: op.confidence } : {}),
  });
  if (item.status === "unknown") item.status = "learning";
  const calNote = op.calibration === "fragile" ? " [fragile]" : "";
  item.evidence.push(`check passed${calNote}: ${op.checkAnswer} (${op.checkReason})`);
}

function applyPractice(graph: Graph, op: PracticeOperation, aliases: Record<string, string>, sessionId: string): void {
  const propositionId = resolveId(op.propositionId, aliases);
  const item = requireProposition(graph, propositionId);
  graph.practice.push({
    id: nextId("practice", graph.practice.map((row) => row.id)),
    propositionId,
    prompt: op.prompt,
    answer: op.answer,
    passed: op.passed,
    assisted: op.assisted,
    reason: op.reason,
    sessionId,
    practicedAt: new Date().toISOString(),
    ...(op.thinking?.trim() ? { thinking: op.thinking.trim() } : {}),
    ...(op.confidence ? { confidence: op.confidence } : {}),
    ...(op.calibration ? { calibration: op.calibration } : {}),
    ...(op.hint ? { hint: op.hint } : {}),
    ...(op.earliestStepId ? { earliestStepId: op.earliestStepId } : {}),
  });
  item.status = practiceStatus(item.status, op.passed, op.assisted);
  const outcome = op.passed ? "passed" : "missed";
  const calNote = op.calibration && op.calibration !== "calibrated" ? ` [${op.calibration}]` : "";
  item.evidence.push(`practice ${outcome}${calNote}: ${op.prompt}; ${op.reason}`);
}

function practiceStatus(status: PropositionStatus, passed: boolean, assisted: boolean): PropositionStatus {
  if (!passed) return "learning";
  if (assisted) return status === "unknown" ? "learning" : status;
  return "stable";
}

function applyBatch(graph: Graph, batch: StudyBatch): Record<string, string> {
  const aliases: Record<string, string> = {};
  for (const operation of batch.operations) {
    switch (operation.kind) {
      case "claim":
        applyClaim(graph, operation, aliases);
        break;
      case "probe":
        applyProbe(graph, operation, aliases);
        break;
      case "checked-step":
        applyCheckedStep(graph, operation, aliases);
        break;
      case "practice":
        applyPractice(graph, operation, aliases, batch.sessionId);
        break;
      default: {
        const unreachable: never = operation;
        throw new Error(`unexpected operation: ${String(unreachable)}`);
      }
    }
  }
  return aliases;
}

export async function commitStudyBatch(dir: string, batch: StudyBatch): Promise<{ aliases: Record<string, string> }> {
  const normalized = normalizeBatch(batch);
  const fingerprint = fingerprintOf(normalized.sessionId, normalized.operations);
  let aliases: Record<string, string> = {};
  await updateGraph(dir, (graph) => {
    const prior = graph.studyCommits?.[normalized.id];
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new Error(`study batch conflict: ${normalized.id}`);
      aliases = { ...prior.aliases };
      return;
    }
    const created = applyBatch(graph, normalized);
    aliases = { ...created };
    if (!graph.studyCommits) graph.studyCommits = {};
    graph.studyCommits[normalized.id] = { fingerprint, aliases: { ...created } };
  });
  return { aliases: { ...aliases } };
}
