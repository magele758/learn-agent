import { readFile } from "node:fs/promises";
import path from "node:path";
import { completeWithLearnLoop } from "../agent/learn-loop.ts";
import { taskReply } from "./lesson-model.ts";
import { keepPrerequisiteId, sanitizeGradeCheck } from "./lesson.ts";

export interface LessonSchemaResult {
  dataset: string;
  runner: string;
  pass_rate: number;
  cases: Array<{ id: string; pass: boolean; score: number; cost: number; latency_ms: number; error?: string }>;
  cost: { total: number; unit: string };
  latency: { p50_ms: number; p95_ms: number };
  usage: "absent";
}

interface SchemaRow {
  id: string;
  input: {
    task?: string;
    payload?: {
      prerequisites?: Array<{ id?: string; text?: string }>;
      steps?: Array<{ id?: string }>;
      claim?: string;
      explanation?: string;
      missingPrerequisiteId?: unknown;
      earliestStepId?: unknown;
      hint?: unknown;
      answer?: string;
    };
  };
  expected: Record<string, unknown>;
  criteria: string | { match?: string };
}

function datasetName(file: string): string {
  const relative = path.relative(process.cwd(), path.resolve(file)).split(path.sep).join("/");
  return relative.startsWith("..") ? file.split(path.sep).join("/") : relative;
}

function criteriaMatch(criteria: SchemaRow["criteria"]): string {
  if (typeof criteria === "string") return criteria;
  return typeof criteria.match === "string" ? criteria.match : "";
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(sortValue(left)) === JSON.stringify(sortValue(right));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) sorted[key] = sortValue(record[key]);
    return sorted;
  }
  return value;
}

function structuralActual(row: SchemaRow): Record<string, unknown> {
  const task = row.input.task ?? "";
  const payload = row.input.payload ?? {};
  const reply = taskReply(task);
  const shapeOk = reply.includes("earliestStepId") && reply.includes("hint") && !reply.includes("hintKept");
  const prerequisiteIds = (payload.prerequisites ?? [])
    .map((item) => item.id)
    .filter((id): id is string => typeof id === "string" && id.trim() !== "");
  const stepIds = (payload.steps ?? [])
    .map((item) => item.id)
    .filter((id): id is string => typeof id === "string" && id.trim() !== "");
  const sanitized = sanitizeGradeCheck({
    hint: payload.hint,
    earliestStepId: payload.earliestStepId,
    propositionText: typeof payload.claim === "string" ? payload.claim : "",
    explanation: typeof payload.explanation === "string" ? payload.explanation : "",
    stepIds,
  });
  return {
    task,
    missingPrerequisiteId: keepPrerequisiteId(payload.missingPrerequisiteId, prerequisiteIds),
    earliestStepId: sanitized.earliestStepId,
    hintKept: sanitized.hint.length > 0,
    shapeOk,
  };
}

function finish(dataset: string, cases: LessonSchemaResult["cases"]): LessonSchemaResult {
  const passed = cases.filter((item) => item.pass).length;
  process.stderr.write("AEP_EVAL_COST=0\n");
  process.stderr.write('AEP_EVAL_USAGE={"usage":"absent"}\n');
  return {
    dataset,
    runner: "scripts/eval-lesson-schema.ts",
    pass_rate: cases.length === 0 ? 0 : passed / cases.length,
    cases,
    cost: { total: 0, unit: "USD" },
    latency: { p50_ms: 0, p95_ms: 0 },
    usage: "absent",
  };
}

async function readRows(file: string): Promise<SchemaRow[]> {
  const raw = await readFile(file, "utf8");
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as SchemaRow);
}

function skippedLive(dataset: string, rows: SchemaRow[]): LessonSchemaResult {
  return finish(
    dataset,
    rows.map((row) => ({
      id: row.id,
      pass: false,
      score: 0,
      cost: 0,
      latency_ms: 0,
      error: "manual only; set AEP_EVAL_LIVE=1",
    })),
  );
}

async function runLive(dataset: string, rows: SchemaRow[]): Promise<LessonSchemaResult> {
  const cases: LessonSchemaResult["cases"] = [];
  for (const row of rows) {
    const task = row.input.task ?? "";
    const payload = row.input.payload ?? {};
    const started = Date.now();
    try {
      const raw = await completeWithLearnLoop(`TASK ${task}\n${JSON.stringify({ ...payload, reply: taskReply(task) })}`);
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const stepIds = (payload.steps ?? [])
        .map((item) => item.id)
        .filter((id): id is string => typeof id === "string");
      const prerequisiteIds = (payload.prerequisites ?? [])
        .map((item) => item.id)
        .filter((id): id is string => typeof id === "string");
      const sanitized = sanitizeGradeCheck({
        hint: parsed.hint,
        earliestStepId: parsed.earliestStepId,
        propositionText: typeof payload.claim === "string" ? payload.claim : "",
        explanation: typeof payload.explanation === "string" ? payload.explanation : "",
        stepIds,
      });
      const missing = keepPrerequisiteId(parsed.missingPrerequisiteId, prerequisiteIds);
      const shapeOk = typeof parsed.passed === "boolean" || task !== "grade-check";
      const pass = shapeOk && (parsed.missingPrerequisiteId === undefined || missing === (typeof parsed.missingPrerequisiteId === "string" ? parsed.missingPrerequisiteId.trim() : missing));
      cases.push({
        id: row.id,
        pass,
        score: pass ? 1 : 0,
        cost: 0,
        latency_ms: Date.now() - started,
        ...(pass ? {} : { error: "live response failed the structural check" }),
      });
      void sanitized;
    } catch (error) {
      cases.push({
        id: row.id,
        pass: false,
        score: 0,
        cost: 0,
        latency_ms: Date.now() - started,
        error: error instanceof Error ? error.message : "live eval failed",
      });
    }
  }
  return finish(dataset, cases);
}

export async function runLessonSchemaFile(file: string): Promise<LessonSchemaResult> {
  const dataset = datasetName(file);
  const rows = await readRows(file);
  if (path.basename(file) === "lesson-live.jsonl" && process.env.AEP_EVAL_LIVE !== "1") {
    process.stderr.write("lesson-live is manual; set AEP_EVAL_LIVE=1 to call a model\n");
    return skippedLive(dataset, rows);
  }
  if (path.basename(file) === "lesson-live.jsonl") return runLive(dataset, rows);
  const cases = rows.map((row) => {
    if (criteriaMatch(row.criteria) !== "json") {
      return { id: row.id, pass: false, score: 0, cost: 0, latency_ms: 0, error: "criteria must be json" };
    }
    const actual = structuralActual(row);
    const pass = sameJson(actual, row.expected);
    return {
      id: row.id,
      pass,
      score: pass ? 1 : 0,
      cost: 0,
      latency_ms: 0,
      ...(pass ? {} : { error: `expected ${JSON.stringify(row.expected)} got ${JSON.stringify(actual)}` }),
    };
  });
  return finish(dataset, cases);
}
