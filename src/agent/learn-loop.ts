import type { SessionMessage, ToolContract } from "@ppeng/agent-loop";

const MISSING_KEY = "OPENAI_API_KEY is missing. Set the OPENAI_API_KEY environment variable.";
const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_MODEL = "gpt-4o-mini";

export async function completeWithLearnLoop(
  prompt: string,
  options?: { complete?: (prompt: string) => Promise<string>; usage?: unknown },
): Promise<string> {
  if (!prompt.trim()) throw new Error("prompt is empty");
  if (options?.complete) {
    const answer = await options.complete(prompt);
    emitEvalCost(options.usage);
    return requireAnswer(answer);
  }
  return runFullPresetTurn({ title: "learn", prompt, maxTurns: 1 });
}

export async function runFullPresetTurn(input: {
  title: string;
  prompt: string;
  maxTurns: number;
  tools?: ToolContract<Record<string, unknown>>[];
}): Promise<string> {
  const apiKey = process.env.OPENAI_API_KEY?.trim() ?? "";
  if (!apiKey) throw new Error(MISSING_KEY);
  const baseUrl = process.env.OPENAI_BASE_URL?.trim() || DEFAULT_BASE_URL;
  const model = process.env.OPENAI_MODEL?.trim() || DEFAULT_MODEL;
  const [{ createAssembledLoop, OpenAICompatibleAdapter }, { createDefaultMemoryStore, DEFAULT_EMBED_AGENT }] =
    await Promise.all([import("@ppeng/agent-loop"), import("@ppeng/agent-loop/mini")]);
  const { store, surface } = createDefaultMemoryStore({ agent: DEFAULT_EMBED_AGENT });
  const session = surface.createSession({
    title: input.title,
    mode: "chat",
    agentId: DEFAULT_EMBED_AGENT.id,
  });
  surface.appendMessage(session.id, "user", [{ type: "text", text: input.prompt }]);
  const loop = await createAssembledLoop({
    preset: "full",
    io: {
      store,
      maxTurns: input.maxTurns,
      model: new OpenAICompatibleAdapter({
        apiKey,
        baseUrl,
        model,
        useJsonMode: false,
      }),
      ...(input.tools ? { tools: input.tools } : {}),
    },
  });
  try {
    if (!loop.createHandle) throw new Error("createHandle requires preset full or max");
    const handle = loop.createHandle(session.id);
    await handle.run();
    const folded = await handle.fold();
    emitEvalCost(usageSignal(surface.getSession(session.id)?.metadata));
    return lastAssistantText(folded);
  } finally {
    await loop.close?.();
  }
}

function usageSignal(metadata: unknown): unknown {
  if (!metadata || typeof metadata !== "object") return undefined;
  const record = metadata as Record<string, unknown>;
  const totals = record.usageTotals;
  const cost = record.usageCostUsd;
  if (totals == null && typeof cost !== "number") return undefined;
  if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) return { usageCostUsd: cost };
  return totals ?? true;
}

function pricedCost(usage: unknown): number | undefined {
  if (typeof usage === "number" && Number.isFinite(usage) && usage >= 0) return usage;
  if (!usage || typeof usage !== "object") return undefined;
  const record = usage as Record<string, unknown>;
  for (const key of ["usageCostUsd", "cost", "total_cost"]) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  }
  return undefined;
}

/** Record model cost on stderr. Missing usage is cost 0 and `usage: "absent"`; never invent a price. */
export function emitEvalCost(usage: unknown): void {
  if (usage == null) {
    process.stderr.write("AEP_EVAL_COST=0\n");
    process.stderr.write('AEP_EVAL_USAGE={"usage":"absent"}\n');
    return;
  }
  const cost = pricedCost(usage);
  process.stderr.write(`AEP_EVAL_COST=${cost ?? 0}\n`);
}

function requireAnswer(text: string): string {
  const answer = text.trim();
  if (!answer) throw new Error("assistant answer is empty");
  return answer;
}

function lastAssistantText(messages: readonly SessionMessage[]): string {
  const message = [...messages].reverse().find((item) => item.role === "assistant");
  const text =
    message?.parts
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n") ?? "";
  return requireAnswer(text);
}
