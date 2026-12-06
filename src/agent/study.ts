import type { ToolContract } from "@ppeng/agent-loop";
import type { Graph, PropositionStatus } from "../graph/types.ts";
import { loadGraph, updateGraph } from "../graph/store.ts";
import { ensureProposition, measure, practice, teach } from "../session/runner.ts";
import { runFullPresetTurn } from "./learn-loop.ts";

export type StudyToolName =
  | "read_graph"
  | "set_proposition_status"
  | "add_reasoning"
  | "add_practice";

type StudyCommand =
  | { name: "read_graph" }
  | {
      name: "set_proposition_status";
      id: string;
      text: string;
      status: PropositionStatus;
      evidence: string;
    }
  | { name: "add_reasoning"; id: string; because: string }
  | { name: "add_practice"; id: string; prompt: string; answer: string; passed: boolean };

export async function runStudyTurn(
  dir: string,
  learnerMessage: string,
  options?: { complete?: (prompt: string) => Promise<string> },
): Promise<{ reply: string }> {
  const message = learnerMessage.trim();
  if (!message) throw new Error("learner message is empty");
  const prompt = studyPrompt(message);
  if (options?.complete) return { reply: requireAnswer(await options.complete(prompt)) };
  return {
    reply: await runFullPresetTurn({
      title: "study",
      prompt,
      maxTurns: 6,
      tools: studyTools(dir),
    }),
  };
}

export async function applyStudyTool(
  dir: string,
  name: StudyToolName,
  args: Record<string, unknown>,
): Promise<string> {
  const command = parseStudyCommand(name, args);
  if (command.name === "read_graph") return JSON.stringify(graphView(await loadGraph(dir)));
  let body = "";
  await updateGraph(dir, (graph) => {
    body = mutateGraph(graph, command);
  });
  return body;
}

function studyPrompt(learnerMessage: string): string {
  return `你可以用工具读取和更新本地命题图，然后用中文回答。\n\n${learnerMessage}`;
}

function requireAnswer(text: string): string {
  const answer = text.trim();
  if (!answer) throw new Error("assistant answer is empty");
  return answer;
}

function studyTools(dir: string): ToolContract<Record<string, unknown>>[] {
  // SideEffectLevel has no "low". workspace is the lowest write level.
  return [
    studyTool(dir, {
      name: "read_graph",
      description: "读取本地命题图。无参数。返回主题、命题和依赖。",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      sideEffectLevel: "none",
    }),
    studyTool(dir, {
      name: "set_proposition_status",
      description: "写入命题状态。unknown 不降级已有状态。learning 记为学习中。stable 记为已掌握。",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          text: { type: "string" },
          status: { type: "string", enum: ["unknown", "learning", "stable"] },
          evidence: { type: "string" },
        },
        required: ["id", "text", "status"],
      },
      sideEffectLevel: "workspace",
    }),
    studyTool(dir, {
      name: "add_reasoning",
      description: "给已有命题追加一条因为。返回新推理 id。",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          because: { type: "string" },
        },
        required: ["id", "because"],
      },
      sideEffectLevel: "workspace",
    }),
    studyTool(dir, {
      name: "add_practice",
      description: "给已有命题追加一次练习，并返回命题状态。passed 为 true 时变为 stable。",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          prompt: { type: "string" },
          answer: { type: "string" },
          passed: { type: "boolean" },
        },
        required: ["id", "prompt", "answer", "passed"],
      },
      sideEffectLevel: "workspace",
    }),
  ];
}

function studyTool(
  dir: string,
  spec: {
    name: StudyToolName;
    description: string;
    inputSchema: Record<string, unknown>;
    sideEffectLevel: "none" | "workspace";
  },
): ToolContract<Record<string, unknown>> {
  return {
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema,
    approvalMode: "never",
    sideEffectLevel: spec.sideEffectLevel,
    execute: async (_context, args) => ({
      ok: true,
      content: await applyStudyTool(dir, spec.name, args),
    }),
  };
}

function parseStudyCommand(name: StudyToolName, args: Record<string, unknown>): StudyCommand {
  switch (name) {
    case "read_graph":
      return { name };
    case "set_proposition_status":
      return {
        name,
        id: requiredString(args, "id"),
        text: requiredString(args, "text"),
        status: requiredStatus(args.status),
        evidence: optionalString(args, "evidence"),
      };
    case "add_reasoning":
      return { name, id: requiredString(args, "id"), because: requiredString(args, "because") };
    case "add_practice":
      return {
        name,
        id: requiredString(args, "id"),
        prompt: requiredString(args, "prompt"),
        answer: requiredString(args, "answer"),
        passed: requiredBoolean(args.passed),
      };
    default: {
      const _exhaustive: never = name;
      throw new Error(`unknown study tool ${String(_exhaustive)}`);
    }
  }
}

function mutateGraph(graph: Graph, command: Exclude<StudyCommand, { name: "read_graph" }>): string {
  switch (command.name) {
    case "set_proposition_status": {
      const item = ensureProposition(graph, command.id, command.text);
      if (command.status === "learning") {
        measure(graph, command.id, command.evidence || "study");
      } else if (command.status === "stable") {
        practice(graph, command.id, "study", command.evidence || "marked stable", true);
      }
      return JSON.stringify({ id: item.id, status: item.status });
    }
    case "add_reasoning": {
      teach(graph, command.id, command.because);
      const step = graph.reasoning.at(-1);
      if (!step) throw new Error("reasoning was not recorded");
      return JSON.stringify({ id: step.id });
    }
    case "add_practice": {
      practice(graph, command.id, command.prompt, command.answer, command.passed);
      const record = graph.practice.at(-1);
      const item = graph.propositions.find((row) => row.id === command.id);
      if (!record || !item) throw new Error("practice was not recorded");
      return JSON.stringify({ id: record.id, status: item.status });
    }
    default: {
      const _exhaustive: never = command;
      throw new Error(`unknown study command ${String(_exhaustive)}`);
    }
  }
}

function graphView(graph: Graph): {
  topic: string;
  propositions: { id: string; text: string; status: PropositionStatus }[];
  dependencies: Graph["dependencies"];
} {
  return {
    topic: graph.topic,
    propositions: graph.propositions.map((item) => ({
      id: item.id,
      text: item.text,
      status: item.status,
    })),
    dependencies: graph.dependencies,
  };
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${key} is empty`);
  return value.trim();
}

function optionalString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (value == null) return "";
  if (typeof value !== "string") throw new Error(`${key} is empty`);
  return value.trim();
}

function requiredStatus(value: unknown): PropositionStatus {
  if (value === "unknown" || value === "learning" || value === "stable") return value;
  throw new Error("status is invalid");
}

function requiredBoolean(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error("passed must be a boolean");
  return value;
}
