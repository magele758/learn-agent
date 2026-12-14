import type { SessionMessage, ToolContract } from "@ppeng/agent-loop";

const MISSING_KEY = "OPENAI_API_KEY is missing. Set the OPENAI_API_KEY environment variable.";
const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_MODEL = "gpt-4o-mini";

export async function completeWithLearnLoop(
  prompt: string,
  options?: { complete?: (prompt: string) => Promise<string> },
): Promise<string> {
  if (!prompt.trim()) throw new Error("prompt is empty");
  if (options?.complete) return requireAnswer(await options.complete(prompt));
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
    return lastAssistantText(await handle.fold());
  } finally {
    await loop.close?.();
  }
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
