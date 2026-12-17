import { GRAPH_FILE } from "../graph/store.ts";
import { access, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { completeWithLearnLoop } from "./learn-loop.ts";
import { applyStudyTool, runStudyTurn } from "./study.ts";
import {
  agentLoopEntrypoint,
  completeWithLearnLoop as reexported,
  loadAgentLoop,
} from "../session/agent-loop.ts";

const reasons: string[] = [];

function fail(reason: string): void {
  reasons.push(reason);
}

function check(ok: boolean, reason: string): void {
  if (!ok) reasons.push(reason);
}

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseObject(raw: string): Record<string, unknown> {
  const value: unknown = JSON.parse(raw);
  if (!isRecord(value)) throw new Error(`expected object, got ${raw}`);
  return value;
}

function propositionField(
  body: Record<string, unknown>,
  id: string,
  key: "status" | "text",
): string | undefined {
  const propositions = body.propositions;
  if (!Array.isArray(propositions)) return undefined;
  for (const item of propositions) {
    if (!isRecord(item) || item.id !== id) continue;
    const field = item[key];
    return typeof field === "string" ? field : undefined;
  }
  return undefined;
}

delete process.env.OPENAI_API_KEY;
delete process.env.OPENAI_BASE_URL;
delete process.env.OPENAI_MODEL;

check(agentLoopEntrypoint() === "createAssembledLoop", "entrypoint is not createAssembledLoop");
check(reexported === completeWithLearnLoop, "session re-export is not completeWithLearnLoop");

{
  const loaded = await loadAgentLoop();
  if (!loaded.ok) fail(`loadAgentLoop ${loaded.reason}`);
}

try {
  const stderr: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;
  try {
    const answer = await completeWithLearnLoop("问题", {
      complete: async (prompt) => `答:${prompt}`,
    });
    if (answer !== "答:问题") fail(`injected answer=${JSON.stringify(answer)}`);
    const logged = stderr.join("");
    if (!logged.includes("AEP_EVAL_COST=0") || !logged.includes('"usage":"absent"')) {
      fail(`missing absent usage mark: ${logged}`);
    }
    stderr.length = 0;
    const priced = await completeWithLearnLoop("问题", {
      complete: async () => "有用量",
      usage: { usageCostUsd: 0.02 },
    });
    if (priced !== "有用量") fail(`priced answer=${JSON.stringify(priced)}`);
    const pricedLog = stderr.join("");
    if (!pricedLog.includes("AEP_EVAL_COST=0.02") || pricedLog.includes('"usage":"absent"')) {
      fail(`priced usage log=${pricedLog}`);
    }
  } finally {
    process.stderr.write = write;
  }
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

try {
  const answer = await completeWithLearnLoop("x", { complete: async () => "  " });
  fail(`blank answer returned ${JSON.stringify(answer)}`);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  if (message !== "assistant answer is empty") fail(`blank answer: ${message}`);
  if (message.includes("OPENAI_API_KEY")) fail(`blank answer reached the model: ${message}`);
}

{
  let called = false;
  try {
    await completeWithLearnLoop("  ", {
      complete: async () => {
        called = true;
        return "x";
      },
    });
    fail("empty prompt did not throw");
  } catch (error) {
    if (called) fail("empty prompt called complete");
    const message = error instanceof Error ? error.message : String(error);
    if (message !== "prompt is empty") fail(`empty prompt: ${message}`);
    if (message.includes("OPENAI_API_KEY")) fail(`empty prompt reached the model: ${message}`);
  }
}

{
  const dir = await mkdtemp(path.join(os.tmpdir(), "learn-inject-"));
  let captured = "";
  try {
    const result = await runStudyTurn(dir, "  我想学杠杆  ", {
      complete: async (prompt) => {
        captured = prompt;
        return "先测一下";
      },
    });
    if (result.reply !== "先测一下") fail(`study reply=${JSON.stringify(result.reply)}`);
    if (!captured.includes("我想学杠杆")) fail("study prompt missing learner message");
    try {
      await access(path.join(dir, GRAPH_FILE));
      fail("injected study wrote the personal graph");
    } catch (error) {
      if (!isEnoent(error)) fail(`injected graph check: ${error instanceof Error ? error.message : String(error)}`);
    }
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

{
  const dir = await mkdtemp(path.join(os.tmpdir(), "learn-empty-"));
  let called = false;
  try {
    await runStudyTurn(dir, " \n\t ", {
      complete: async () => {
        called = true;
        return "先测一下";
      },
    });
    fail("empty learner message did not throw");
  } catch (error) {
    if (called) fail("empty learner message called complete");
    const message = error instanceof Error ? error.message : String(error);
    if (message !== "learner message is empty") fail(`empty learner: ${message}`);
  }
}

try {
  const answer = await runStudyTurn(await mkdtemp(path.join(os.tmpdir(), "learn-blank-")), "学", {
    complete: async () => "  \n",
  });
  fail(`blank study reply returned ${JSON.stringify(answer)}`);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  if (message !== "assistant answer is empty") fail(`blank study reply: ${message}`);
}

try {
  const dir = await mkdtemp(path.join(os.tmpdir(), "learn-tool-"));
  const learning = parseObject(
    await applyStudyTool(dir, "set_proposition_status", {
      id: "prior",
      text: "杠杆",
      status: "learning",
    }),
  );
  check(learning.id === "prior" && learning.status === "learning", `set learning=${JSON.stringify(learning)}`);

  const afterLearning = parseObject(await applyStudyTool(dir, "read_graph", {}));
  check(propositionField(afterLearning, "prior", "status") === "learning", "read_graph status is not learning");
  check(propositionField(afterLearning, "prior", "text") === "杠杆", "read_graph text is not 杠杆");

  const held = parseObject(
    await applyStudyTool(dir, "set_proposition_status", {
      id: "prior",
      text: "杠杆",
      status: "unknown",
    }),
  );
  check(held.status === "learning", `unknown downgraded prior to ${String(held.status)}`);

  const fresh = parseObject(
    await applyStudyTool(dir, "set_proposition_status", {
      id: "note",
      text: "新命题",
      status: "unknown",
    }),
  );
  check(fresh.status === "unknown", `new unknown status=${String(fresh.status)}`);

  const reasoning = parseObject(
    await applyStudyTool(dir, "add_reasoning", { id: "prior", because: "力臂更长" }),
  );
  check(typeof reasoning.id === "string" && reasoning.id !== "", "add_reasoning returned no id");

  const practiced = parseObject(
    await applyStudyTool(dir, "add_practice", {
      id: "prior",
      prompt: "杠杆",
      answer: "省力",
      passed: true,
    }),
  );
  check(practiced.status === "stable", `add_practice status=${String(practiced.status)}`);

  const afterPractice = parseObject(await applyStudyTool(dir, "read_graph", {}));
  check(propositionField(afterPractice, "prior", "status") === "stable", "read_graph status is not stable");
  check(propositionField(afterPractice, "note", "status") === "unknown", "new proposition did not stay unknown");
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

if (reasons.length > 0) {
  for (const reason of reasons) console.log(reason);
  process.exitCode = 1;
} else {
  console.log("ok");
}
