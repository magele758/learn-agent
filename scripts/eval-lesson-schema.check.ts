import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { taskReply } from "../src/session/lesson-model.ts";

const reasons: string[] = [];

function check(ok: boolean, reason: string): void {
  if (!ok) reasons.push(reason);
}

function run(command: string, args: string[], env: NodeJS.ProcessEnv): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(command, args, { cwd: process.cwd(), env, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

const baseline = JSON.parse(await readFile("evals/baseline.json", "utf8")) as {
  datasets?: Record<string, { pass_rate?: number }>;
};
check(baseline.datasets !== undefined && Object.keys(baseline.datasets).length > 0, "baseline datasets is empty");
const schemaKey = "evals/datasets/lesson-schema.jsonl";
check(baseline.datasets?.[schemaKey]?.pass_rate === 1, "lesson-schema baseline pass rate is not 1");
check(!Object.keys(baseline.datasets ?? {}).some((key) => key.includes("lesson-live")), "lesson-live is in the fast baseline");

const gradeReply = taskReply("grade-check");
const probeReply = taskReply("judge-probe");
check(gradeReply.includes("earliestStepId") && gradeReply.includes("hint") && gradeReply.includes("missingPrerequisiteId"), "grade-check contract lost its fields");
check(probeReply.includes("earliestStepId") && probeReply.includes("hint"), "judge-probe contract lost its fields");
check(!gradeReply.includes("hintKept") && !gradeReply.includes("可用水深随潮位变化"), "grade-check prompt contains a fixture answer");

const childEnv = { ...process.env };
delete childEnv.AEP_EVAL_LIVE;
delete childEnv.OPENAI_API_KEY;
delete childEnv.OPENAI_BASE_URL;
const schema = run(process.execPath, ["--experimental-strip-types", "scripts/eval-lesson-schema.ts", schemaKey], childEnv);
check(schema.status === 0, `schema runner status=${String(schema.status)} ${schema.stderr}`);
const schemaResult = JSON.parse(schema.stdout) as {
  pass_rate: number;
  usage?: string;
  cost?: { total?: number };
  cases?: Array<{ id: string; pass: boolean }>;
};
check(schemaResult.pass_rate === 1, `schema pass_rate=${String(schemaResult.pass_rate)} ${schema.stdout}`);
check(schemaResult.usage === "absent" && schemaResult.cost?.total === 0, "schema runner invented a model cost");
check(schema.stderr.includes("AEP_EVAL_COST=0") && schema.stderr.includes('"usage":"absent"'), "schema runner did not mark absent usage");
check((schemaResult.cases ?? []).every((item) => item.pass), `schema cases failed ${schema.stdout}`);

const compareEnv = { ...childEnv, EVAL_MAX_DROP: "0.05", EVAL_ON_BUDGET: "fail" };
const dir = await mkdtemp(path.join(os.tmpdir(), "lesson-schema-eval-"));
try {
  const currentPath = path.join(dir, "current.json");
  await writeFile(currentPath, schema.stdout);
  const okCompare = run("perl", ["scripts/lib/eval.pl", "compare", currentPath, "evals/baseline.json"], compareEnv);
  check(okCompare.status === 0, `baseline compare failed: ${okCompare.stdout}${okCompare.stderr}`);

  const dropped = JSON.parse(schema.stdout) as { pass_rate: number };
  dropped.pass_rate = 0.94;
  const dropPath = path.join(dir, "drop.json");
  await writeFile(dropPath, JSON.stringify(dropped));
  const dropCompare = run("perl", ["scripts/lib/eval.pl", "compare", dropPath, "evals/baseline.json"], compareEnv);
  check(dropCompare.status === 1, `drop > 0.05 did not fail (status=${String(dropCompare.status)})`);
  check(dropCompare.stdout.includes("eval_max_pass_rate_drop"), "drop failure did not name the threshold");

  const near = JSON.parse(schema.stdout) as { pass_rate: number };
  near.pass_rate = 0.96;
  const nearPath = path.join(dir, "near.json");
  await writeFile(nearPath, JSON.stringify(near));
  const nearCompare = run("perl", ["scripts/lib/eval.pl", "compare", nearPath, "evals/baseline.json"], compareEnv);
  check(nearCompare.status === 0, `drop of 0.04 failed: ${nearCompare.stdout}`);
} finally {
  await rm(dir, { recursive: true, force: true });
}

const live = run(process.execPath, ["--experimental-strip-types", "scripts/eval-lesson-schema.ts", "evals/datasets/lesson-live.jsonl"], childEnv);
check(live.status === 0, `live skip status=${String(live.status)} ${live.stderr}`);
check(live.stderr.includes("AEP_EVAL_LIVE=1"), "live dataset did not say it is manual");
check(!live.stderr.includes("OPENAI_API_KEY is missing"), "live dataset called the model without AEP_EVAL_LIVE");
const liveResult = JSON.parse(live.stdout) as { cases?: Array<{ pass: boolean; error?: string }> };
check((liveResult.cases ?? []).length > 0 && (liveResult.cases ?? []).every((item) => item.pass === false && item.error?.includes("AEP_EVAL_LIVE=1")), "live dataset was scored as a model run");

if (reasons.length > 0) {
  for (const reason of reasons) console.log(reason);
  process.exitCode = 1;
} else {
  console.log("ok");
}
