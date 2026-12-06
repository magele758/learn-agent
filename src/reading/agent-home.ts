import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { listClipLinks } from "./clip-links.ts";
import { listLearningTopics, type LearningTopic } from "./learning-topics.ts";
import type { AnnotationTurn } from "./types.ts";

export const DEFAULT_TUTOR_BOT_NAME = "学习导师";
export const DEFAULT_TUTOR_BOT_TITLE = "Learn Agent 默认全能力学习导师";
export const DEFAULT_TUTOR_BOT_DESCRIPTION = [
  "Learn Agent 阅读与学习工作台的默认全能力老师 Bot，拥有完整工具、技能、子 Agent、命令行、网络抓取与长期记忆权限，不受领域或工具限制。",
  "擅长结合用户划线的原文片段、批注与上下文做清晰讲解、通俗类比、具体举例、原理深挖，以及跨文档与业界方案的深度调研。",
  "当用户追问超出当前原文范围（如业界方案、源码求证、最新进展）时，主动使用所有可用工具与技能（如 search_skills 加载 agent-reach、web_fetch、bash、memory_search、子 Agent 等；若内置 web_search 未配置则直接改用技能/bash/web_fetch，不要卡在重复查找 web_search 上）完成调研并直接给出完整结论。",
  "回答时简明区分「原文依据」与「延伸补充/外部调研」。",
].join("\n");

export interface AgentHomeConfig {
  baseUrl: string;
  authToken?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface AgentHomeBotSummary {
  id: string;
  name: string;
  title: string;
  description: string;
  canonicalSessionId?: string;
  hidden?: boolean;
  updatedAt?: string;
}

export interface AgentHomeBotRef {
  botId: string;
  botName: string;
  botTitle: string;
  updatedAt: string;
}

export interface AgentHomeBindings {
  version: 1;
  defaultBot: AgentHomeBotRef | null;
  topicBots: Record<string, AgentHomeBotRef>;
  documentBots: Record<string, AgentHomeBotRef>;
}

export interface ResolvedActiveBot {
  botId: string;
  botName: string;
  botTitle: string;
  source: "document" | "topic" | "default";
  topicId?: string;
  topicTitle?: string;
  missingInAgentHome?: boolean;
}

export interface TopicBotView {
  id: string;
  title: string;
  goal: string;
  binding: AgentHomeBotRef | null;
}

export interface ResolvedAgentHomeContext {
  configured: boolean;
  online: boolean;
  agentHomeUrl: string;
  error?: string;
  active: ResolvedActiveBot | null;
  defaultBot: AgentHomeBotRef | null;
  documentBinding: AgentHomeBotRef | null;
  documentTopics: TopicBotView[];
  allTopics: TopicBotView[];
  bots: AgentHomeBotSummary[];
}

export interface AgentHomeChatStreamCallbacks {
  onStatus?: (message: string) => void;
  onDelta?: (delta: string, fullText: string) => void;
  onReset?: () => void;
}

export interface AgentHomeChatResult {
  answer: string;
  botId: string;
  sessionId?: string;
}

export class AgentHomeError extends Error {
  readonly status: number;
  readonly offline: boolean;

  constructor(message: string, options?: { status?: number; offline?: boolean }) {
    super(message);
    this.name = "AgentHomeError";
    this.status = options?.status ?? 502;
    this.offline = options?.offline ?? false;
  }
}

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function isOfflineNetworkError(error: unknown): boolean {
  if (error instanceof AgentHomeError) return error.offline;
  const msg = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|EAI_AGAIN|AbortError|TimeoutError|socket/i.test(
    msg,
  );
}

export function resolveAgentHomeConfig(
  override?: Partial<AgentHomeConfig> | null,
  env: NodeJS.ProcessEnv = process.env,
): AgentHomeConfig | null {
  const rawUrl = (override?.baseUrl ?? env.AGENT_HOME_URL ?? "").trim();
  if (!rawUrl) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AgentHomeError(`AGENT_HOME_URL 格式无效：${rawUrl}`, { status: 400, offline: false });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new AgentHomeError(`AGENT_HOME_URL 必须使用 http 或 https：${rawUrl}`, { status: 400, offline: false });
  }
  const baseUrl = rawUrl.replace(/\/+$/, "");
  const authToken = (override?.authToken ?? env.AGENT_HOME_TOKEN ?? "").trim();
  return {
    baseUrl,
    ...(authToken ? { authToken } : {}),
    ...(override?.fetchImpl ? { fetchImpl: override.fetchImpl } : {}),
    ...(override?.timeoutMs ? { timeoutMs: override.timeoutMs } : {}),
  };
}

export function bindingsFile(dir: string): string {
  return path.join(dir, "data", "agent-home", "bindings.json");
}

function normalizeBotRef(raw: unknown): AgentHomeBotRef | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const botId = typeof record.botId === "string" ? record.botId.trim() : "";
  if (!botId) return null;
  const botName = typeof record.botName === "string" && record.botName.trim() ? record.botName.trim() : botId;
  const botTitle = typeof record.botTitle === "string" ? record.botTitle.trim() : botName;
  const updatedAt =
    typeof record.updatedAt === "string" && record.updatedAt.trim()
      ? record.updatedAt.trim()
      : new Date(0).toISOString();
  return { botId, botName, botTitle, updatedAt };
}

function normalizeRefMap(raw: unknown): Record<string, AgentHomeBotRef> {
  const out: Record<string, AgentHomeBotRef> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const cleanKey = key.trim();
    const ref = normalizeBotRef(value);
    if (cleanKey && ref) out[cleanKey] = ref;
  }
  return out;
}

export async function loadBindings(dir: string): Promise<AgentHomeBindings> {
  const file = bindingsFile(dir);
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (isEnoent(error)) {
      return { version: 1, defaultBot: null, topicBots: {}, documentBots: {} };
    }
    throw error;
  }
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  return {
    version: 1,
    defaultBot: normalizeBotRef(parsed.defaultBot),
    topicBots: normalizeRefMap(parsed.topicBots),
    documentBots: normalizeRefMap(parsed.documentBots),
  };
}

export async function saveBindings(dir: string, bindings: AgentHomeBindings): Promise<AgentHomeBindings> {
  const file = bindingsFile(dir);
  const folder = path.dirname(file);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const temp = path.join(folder, `${randomUUID()}.tmp`);
  try {
    await writeFile(temp, `${JSON.stringify(bindings, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
  return bindings;
}

function toBotRef(bot: Pick<AgentHomeBotSummary, "id" | "name" | "title">): AgentHomeBotRef {
  return {
    botId: bot.id,
    botName: bot.name,
    botTitle: bot.title || bot.name,
    updatedAt: new Date().toISOString(),
  };
}

function authHeaders(config: AgentHomeConfig, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  if (config.authToken) headers.authorization = `Bearer ${config.authToken}`;
  return headers;
}

async function fetchWithTimeout(
  config: AgentHomeConfig,
  endpoint: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const fetchImpl = config.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("Agent Home 请求超时")), timeoutMs);
  if (init.signal) {
    init.signal.addEventListener("abort", () => controller.abort(init.signal?.reason), { once: true });
  }
  try {
    return await fetchImpl(`${config.baseUrl}${endpoint}`, {
      ...init,
      signal: controller.signal,
    });
  } catch (error) {
    if (isOfflineNetworkError(error)) {
      throw new AgentHomeError(`无法连接到 Agent Home（${config.baseUrl}），请确认服务在线。`, {
        status: 503,
        offline: true,
      });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function parseErrorMessage(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  if (text) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error.trim();
      if (typeof parsed.message === "string" && parsed.message.trim()) return parsed.message.trim();
    } catch {
      return text.trim().slice(0, 240);
    }
  }
  return `Agent Home 返回 HTTP ${String(response.status)}`;
}

function normalizeBotSummary(raw: unknown): AgentHomeBotSummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" ? r.id.trim() : "";
  const name = typeof r.name === "string" ? r.name.trim() : "";
  if (!id || !name) return null;
  return {
    id,
    name,
    title: typeof r.title === "string" && r.title.trim() ? r.title.trim() : name,
    description: typeof r.description === "string" ? r.description.trim() : "",
    ...(typeof r.canonicalSessionId === "string" ? { canonicalSessionId: r.canonicalSessionId } : {}),
    hidden: r.hidden === true,
    ...(typeof r.updatedAt === "string" ? { updatedAt: r.updatedAt } : {}),
  };
}

export async function listAgentHomeBots(config: AgentHomeConfig): Promise<AgentHomeBotSummary[]> {
  const response = await fetchWithTimeout(
    config,
    "/api/bots",
    {
      method: "GET",
      headers: authHeaders(config, { accept: "application/json" }),
    },
    config.timeoutMs ?? 8_000,
  );
  if (!response.ok) {
    const message = await parseErrorMessage(response);
    throw new AgentHomeError(message, {
      status: response.status,
      offline: response.status >= 502 && response.status <= 504,
    });
  }
  const data = (await response.json()) as { bots?: unknown[] };
  if (!Array.isArray(data.bots)) return [];
  return data.bots
    .map(normalizeBotSummary)
    .filter((bot): bot is AgentHomeBotSummary => bot !== null && bot.hidden !== true);
}

export async function ensureBotFullCapabilities(
  config: AgentHomeConfig,
  bot: Pick<AgentHomeBotSummary, "id" | "canonicalSessionId">,
): Promise<void> {
  const sessionId = bot.canonicalSessionId?.trim();
  if (!sessionId) return;

  // Elevate canonical session to bypass (full unrestricted tool/skill execution)
  // matching the user's full-capability bots (Super Bot / 科研小助手 / etc.).
  await fetchWithTimeout(
    config,
    `/api/sessions/${encodeURIComponent(sessionId)}/permission`,
    {
      method: "POST",
      headers: authHeaders(config, {
        "content-type": "application/json",
        accept: "application/json",
      }),
      body: JSON.stringify({ mode: "bypass", confirmBypass: true }),
    },
    config.timeoutMs ?? 10_000,
  ).catch(() => undefined);

  // Ensure full skill scope and unlimited turns (maxTurns: 0).
  await fetchWithTimeout(
    config,
    `/api/sessions/${encodeURIComponent(sessionId)}`,
    {
      method: "PATCH",
      headers: authHeaders(config, {
        "content-type": "application/json",
        accept: "application/json",
      }),
      body: JSON.stringify({
        metadata: {
          skillScope: "full",
          maxTurns: 0,
        },
      }),
    },
    config.timeoutMs ?? 10_000,
  ).catch(() => undefined);
}

export async function createAgentHomeBot(
  config: AgentHomeConfig,
  input: { name: string; title?: string; description?: string },
): Promise<AgentHomeBotSummary> {
  const name = input.name.trim();
  if (!name) throw new AgentHomeError("Bot 名称不能为空。", { status: 400, offline: false });
  const title = input.title?.trim() || name;
  const description = input.description?.trim() || "";
  const response = await fetchWithTimeout(
    config,
    "/api/bots",
    {
      method: "POST",
      headers: authHeaders(config, {
        "content-type": "application/json",
        accept: "application/json",
      }),
      body: JSON.stringify({ name, title, description }),
    },
    config.timeoutMs ?? 15_000,
  );
  if (!response.ok) {
    const message = await parseErrorMessage(response);
    throw new AgentHomeError(message, {
      status: response.status,
      offline: response.status >= 502 && response.status <= 504,
    });
  }
  const data = (await response.json()) as { bot?: unknown };
  const bot = normalizeBotSummary(data.bot);
  if (!bot) throw new AgentHomeError("Agent Home 创建 Bot 后未返回有效数据。", { status: 502, offline: false });
  await ensureBotFullCapabilities(config, bot);
  return bot;
}

export async function unlockAgentHomeBot(
  config: AgentHomeConfig,
  bot: Pick<AgentHomeBotSummary, "id" | "canonicalSessionId">,
): Promise<void> {
  await ensureBotFullCapabilities(config, bot);
  const sessionId = bot.canonicalSessionId?.trim();
  if (!sessionId) return;
  const check = await fetchWithTimeout(
    config,
    `/api/sessions/${encodeURIComponent(sessionId)}`,
    { method: "GET", headers: authHeaders(config, { accept: "application/json" }) },
    config.timeoutMs ?? 8_000,
  ).catch(() => null);
  if (!check?.ok) return;
  const detail = (await check.json().catch(() => null)) as { session?: { status?: string } } | null;
  if (detail?.session?.status === "waiting_approval") {
    await fetchWithTimeout(
      config,
      `/api/sessions/${encodeURIComponent(sessionId)}/cancel`,
      { method: "POST", headers: authHeaders(config, { accept: "application/json" }) },
      config.timeoutMs ?? 8_000,
    ).catch(() => undefined);
  }
}

const defaultBotLocks = new Map<string, Promise<AgentHomeBotRef>>();

/**
 * Ensures a default tutor Bot ("学习导师") exists in Agent Home and is saved in bindings.
 * Reuses an already-bound Bot or an existing visible Bot with the same name without creating duplicates.
 */
export async function ensureDefaultTutorBot(
  dir: string,
  config: AgentHomeConfig,
  existingBots?: AgentHomeBotSummary[],
): Promise<AgentHomeBotRef> {
  const lockKey = `${path.resolve(dir)}|${config.baseUrl}`;
  const inflight = defaultBotLocks.get(lockKey);
  if (inflight) return inflight;

  const task = (async () => {
    const bindings = await loadBindings(dir);
    const bots = existingBots ?? (await listAgentHomeBots(config));
    const byId = new Map(bots.map((b) => [b.id, b]));

    if (bindings.defaultBot) {
      const live = byId.get(bindings.defaultBot.botId);
      if (live) {
        if (live.name !== bindings.defaultBot.botName || live.title !== bindings.defaultBot.botTitle) {
          const refreshed = toBotRef(live);
          await saveBindings(dir, { ...bindings, defaultBot: refreshed });
          return refreshed;
        }
        return bindings.defaultBot;
      }
    }

    const namedExisting = bots.find((b) => b.name === DEFAULT_TUTOR_BOT_NAME);
    const chosen =
      namedExisting ??
      (await createAgentHomeBot(config, {
        name: DEFAULT_TUTOR_BOT_NAME,
        title: DEFAULT_TUTOR_BOT_TITLE,
        description: DEFAULT_TUTOR_BOT_DESCRIPTION,
      }));
    if (namedExisting) {
      await ensureBotFullCapabilities(config, namedExisting);
    }
    const ref = toBotRef(chosen);
    await saveBindings(dir, { ...bindings, defaultBot: ref });
    return ref;
  })();

  defaultBotLocks.set(lockKey, task);
  try {
    return await task;
  } finally {
    if (defaultBotLocks.get(lockKey) === task) defaultBotLocks.delete(lockKey);
  }
}

export async function setAgentHomeBinding(
  dir: string,
  input: {
    scope: "default" | "topic" | "document";
    targetId?: string;
    bot: Pick<AgentHomeBotSummary, "id" | "name" | "title"> | null;
  },
): Promise<AgentHomeBindings> {
  const bindings = await loadBindings(dir);
  const next: AgentHomeBindings = {
    version: 1,
    defaultBot: bindings.defaultBot,
    topicBots: { ...bindings.topicBots },
    documentBots: { ...bindings.documentBots },
  };
  if (input.scope === "default") {
    next.defaultBot = input.bot ? toBotRef(input.bot) : null;
  } else if (input.scope === "topic") {
    const id = input.targetId?.trim() ?? "";
    if (!id) throw new AgentHomeError("缺少课题 ID。", { status: 400, offline: false });
    if (input.bot) next.topicBots[id] = toBotRef(input.bot);
    else delete next.topicBots[id];
  } else if (input.scope === "document") {
    const id = input.targetId?.trim() ?? "";
    if (!id) throw new AgentHomeError("缺少文档 ID。", { status: 400, offline: false });
    if (input.bot) next.documentBots[id] = toBotRef(input.bot);
    else delete next.documentBots[id];
  } else {
    throw new AgentHomeError(`未知绑定范围：${String(input.scope)}`, { status: 400, offline: false });
  }
  return saveBindings(dir, next);
}

export async function topicsForDocument(
  dir: string,
  documentId: string,
  allTopics?: LearningTopic[],
): Promise<LearningTopic[]> {
  const topics = allTopics ?? (await listLearningTopics(dir));
  if (!documentId) return [];
  const matchedIds = new Set<string>();
  const matched: LearningTopic[] = [];
  for (const topic of topics) {
    if (topic.documentIds.includes(documentId)) {
      matchedIds.add(topic.id);
      matched.push(topic);
    }
  }
  if (documentId.startsWith("clip-")) {
    try {
      const links = await listClipLinks(dir, async () => topics, documentId);
      const byId = new Map(topics.map((t) => [t.id, t]));
      for (const link of links) {
        if (link.status === "dismissed") continue;
        const candidateIds =
          link.targetKind === "topic" ? [link.targetId, ...link.topicIds] : [...link.topicIds];
        for (const tid of candidateIds) {
          if (matchedIds.has(tid)) continue;
          const found = byId.get(tid);
          if (found) {
            matchedIds.add(tid);
            matched.push(found);
          }
        }
      }
    } catch {
      /* ignore clip link read errors when resolving bot */
    }
  }
  return matched;
}

function hydrateRef(ref: AgentHomeBotRef | null, liveById: Map<string, AgentHomeBotSummary>): AgentHomeBotRef | null {
  if (!ref) return null;
  const live = liveById.get(ref.botId);
  if (!live) return ref;
  return {
    ...ref,
    botName: live.name,
    botTitle: live.title || live.name,
  };
}

export async function resolveAgentHomeContext(
  dir: string,
  options?: {
    documentId?: string;
    topicId?: string;
    config?: Partial<AgentHomeConfig> | null;
    ensureDefault?: boolean;
    env?: NodeJS.ProcessEnv;
  },
): Promise<ResolvedAgentHomeContext> {
  const config = resolveAgentHomeConfig(options?.config, options?.env);
  const [topics, initialBindings] = await Promise.all([listLearningTopics(dir), loadBindings(dir)]);
  let bindings = initialBindings;

  if (!config) {
    const docTopics = options?.documentId ? await topicsForDocument(dir, options.documentId, topics) : [];
    return {
      configured: false,
      online: false,
      agentHomeUrl: "",
      active: null,
      defaultBot: bindings.defaultBot,
      documentBinding: options?.documentId ? bindings.documentBots[options.documentId] ?? null : null,
      documentTopics: docTopics.map((t) => ({
        id: t.id,
        title: t.title,
        goal: t.goal,
        binding: bindings.topicBots[t.id] ?? null,
      })),
      allTopics: topics.map((t) => ({
        id: t.id,
        title: t.title,
        goal: t.goal,
        binding: bindings.topicBots[t.id] ?? null,
      })),
      bots: [],
    };
  }

  let online = false;
  let errorMessage: string | undefined;
  let bots: AgentHomeBotSummary[] = [];

  try {
    bots = await listAgentHomeBots(config);
    online = true;
    if (options?.ensureDefault !== false) {
      const ensured = await ensureDefaultTutorBot(dir, config, bots);
      if (!bots.some((b) => b.id === ensured.botId)) {
        bots = await listAgentHomeBots(config).catch(() => bots);
      }
      bindings = await loadBindings(dir);
    }
  } catch (error) {
    online = false;
    errorMessage = error instanceof Error ? error.message : String(error);
  }

  const liveById = new Map(bots.map((b) => [b.id, b]));
  const docTopics = options?.documentId ? await topicsForDocument(dir, options.documentId, topics) : [];

  const documentBinding = options?.documentId
    ? hydrateRef(bindings.documentBots[options.documentId] ?? null, liveById)
    : null;
  const defaultBot = hydrateRef(bindings.defaultBot, liveById);

  const topicViews = (list: LearningTopic[]): TopicBotView[] =>
    list.map((t) => ({
      id: t.id,
      title: t.title,
      goal: t.goal,
      binding: hydrateRef(bindings.topicBots[t.id] ?? null, liveById),
    }));

  const docTopicViews = topicViews(docTopics);
  const allTopicViews = topicViews(topics);

  let active: ResolvedActiveBot | null = null;
  if (options?.topicId && !options?.documentId) {
    const targetTopic = allTopicViews.find((t) => t.id === options.topicId);
    if (targetTopic?.binding) {
      active = {
        botId: targetTopic.binding.botId,
        botName: targetTopic.binding.botName,
        botTitle: targetTopic.binding.botTitle,
        source: "topic",
        topicId: targetTopic.id,
        topicTitle: targetTopic.title,
        ...(online && !liveById.has(targetTopic.binding.botId) ? { missingInAgentHome: true } : {}),
      };
    } else if (defaultBot) {
      active = {
        botId: defaultBot.botId,
        botName: defaultBot.botName,
        botTitle: defaultBot.botTitle,
        source: "default",
        ...(online && !liveById.has(defaultBot.botId) ? { missingInAgentHome: true } : {}),
      };
    }
  } else if (documentBinding) {
    active = {
      botId: documentBinding.botId,
      botName: documentBinding.botName,
      botTitle: documentBinding.botTitle,
      source: "document",
      ...(docTopicViews[0] ? { topicId: docTopicViews[0].id, topicTitle: docTopicViews[0].title } : {}),
      ...(online && !liveById.has(documentBinding.botId) ? { missingInAgentHome: true } : {}),
    };
  } else {
    const boundTopic = docTopicViews.find((t) => t.binding !== null);
    if (boundTopic?.binding) {
      active = {
        botId: boundTopic.binding.botId,
        botName: boundTopic.binding.botName,
        botTitle: boundTopic.binding.botTitle,
        source: "topic",
        topicId: boundTopic.id,
        topicTitle: boundTopic.title,
        ...(online && !liveById.has(boundTopic.binding.botId) ? { missingInAgentHome: true } : {}),
      };
    } else if (defaultBot) {
      active = {
        botId: defaultBot.botId,
        botName: defaultBot.botName,
        botTitle: defaultBot.botTitle,
        source: "default",
        ...(docTopicViews[0] ? { topicId: docTopicViews[0].id, topicTitle: docTopicViews[0].title } : {}),
        ...(online && !liveById.has(defaultBot.botId) ? { missingInAgentHome: true } : {}),
      };
    }
  }

  return {
    configured: true,
    online,
    agentHomeUrl: config.baseUrl,
    ...(errorMessage ? { error: errorMessage } : {}),
    active,
    defaultBot,
    documentBinding,
    documentTopics: docTopicViews,
    allTopics: allTopicViews,
    bots,
  };
}

function parseSseFrames(
  buffer: string,
  onEvent: (event: string, payload: unknown) => void,
): string {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const blocks = normalized.split("\n\n");
  const tail = blocks.pop() ?? "";
  for (const block of blocks) {
    if (!block.trim()) continue;
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (!dataLines.length) continue;
    const rawData = dataLines.join("\n");
    try {
      onEvent(eventName, JSON.parse(rawData));
    } catch {
      onEvent(eventName, rawData);
    }
  }
  return tail;
}

export async function chatWithAgentHomeBotStream(
  config: AgentHomeConfig,
  input: {
    botId: string;
    message: string;
    signal?: AbortSignal;
    callbacks?: AgentHomeChatStreamCallbacks;
  },
): Promise<AgentHomeChatResult> {
  const botId = input.botId.trim();
  const message = input.message.trim();
  if (!botId) throw new AgentHomeError("未指定 Agent Home Bot。", { status: 400, offline: false });
  if (!message) throw new AgentHomeError("发送给 Bot 的内容为空。", { status: 400, offline: false });

  const response = await fetchWithTimeout(
    config,
    "/api/chat/stream",
    {
      method: "POST",
      headers: authHeaders(config, {
        "content-type": "application/json",
        accept: "text/event-stream",
      }),
      body: JSON.stringify({ botId, message }),
      signal: input.signal,
    },
    config.timeoutMs ?? 300_000,
  );

  if (!response.ok) {
    const errText = await parseErrorMessage(response);
    throw new AgentHomeError(errText, {
      status: response.status,
      offline: response.status >= 502 && response.status <= 504,
    });
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const json = (await response.json()) as { latestAssistant?: string; session?: { id?: string } };
    const answer = (json.latestAssistant ?? "").trim();
    if (!answer) throw new AgentHomeError("Agent Home Bot 返回了空回答。", { status: 502, offline: false });
    input.callbacks?.onDelta?.(answer, answer);
    return { answer, botId, sessionId: json.session?.id };
  }

  if (!response.body) {
    throw new AgentHomeError("Agent Home 流式响应为空。", { status: 502, offline: true });
  }

  let streamedText = "";
  let finalText = "";
  let sessionId: string | undefined;
  let sessionStatus: string | undefined;
  let streamError: string | undefined;

  const handleEvent = (event: string, payload: unknown) => {
    const data = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
    if (event === "ready") {
      input.callbacks?.onStatus?.("已连接 Bot，正在思考…");
      return;
    }
    if (event === "session") {
      const sess = data.session as Record<string, unknown> | undefined;
      if (typeof sess?.id === "string") sessionId = sess.id;
      if (typeof sess?.status === "string") sessionStatus = sess.status;
      return;
    }
    if (event === "model") {
      const kind = data.type;
      if (kind === "text_delta" && typeof data.text === "string" && data.text.length > 0) {
        streamedText += data.text;
        input.callbacks?.onDelta?.(data.text, streamedText);
      } else if (kind === "reasoning_delta") {
        input.callbacks?.onStatus?.("正在深度思考…");
      } else if (kind === "tool_call_start" && typeof data.name === "string") {
        input.callbacks?.onStatus?.(`正在调用工具：${data.name}…`);
      } else if (kind === "stream_reset") {
        streamedText = "";
        input.callbacks?.onReset?.();
        input.callbacks?.onStatus?.("模型切换重试中…");
      } else if (kind === "retry") {
        input.callbacks?.onStatus?.("上游模型重试中…");
      }
      return;
    }
    if (event === "result") {
      const sess = data.session as Record<string, unknown> | undefined;
      if (typeof sess?.id === "string") sessionId = sess.id;
      if (typeof sess?.status === "string") sessionStatus = sess.status;
      if (typeof data.latestAssistant === "string" && data.latestAssistant.trim()) {
        finalText = data.latestAssistant.trim();
      }
      return;
    }
    if (event === "error") {
      streamError =
        typeof data.message === "string" && data.message.trim()
          ? data.message.trim()
          : "Agent Home Bot 回答出错。";
    }
  };

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      buf = parseSseFrames(buf, handleEvent);
    }
    buf += decoder.decode();
    if (buf.trim()) parseSseFrames(`${buf}\n\n`, handleEvent);
  } catch (error) {
    if (isOfflineNetworkError(error)) {
      throw new AgentHomeError("与 Agent Home 的流式连接中断，请检查服务是否在线。", {
        status: 503,
        offline: true,
      });
    }
    throw error;
  }

  if (streamError) {
    throw new AgentHomeError(streamError, { status: 502, offline: false });
  }
  if (sessionStatus === "waiting_approval") {
    throw new AgentHomeError(
      "该 Bot 当前在 Agent Home 中停在工具审批（waiting_approval），未能完成回答。请在侧栏点「切换 / 新建 → 开启全能力（bypass）」或在 Agent Home 批准后重试。",
      { status: 409, offline: false },
    );
  }
  const answer = (finalText || streamedText).trim();
  if (!answer) {
    throw new AgentHomeError("Agent Home Bot 未返回有效正文回答。", { status: 502, offline: false });
  }
  return { answer, botId, sessionId };
}

function findHeadingBreadcrumb(text: string, offset: number): string {
  if (offset <= 0) return "";
  const prefix = text.slice(0, offset);
  const stack: Array<{ level: number; text: string }> = [];
  const headingRe = /^(#{1,4})\s+(.+?)\s*$/gm;
  let match: RegExpExecArray | null;
  while ((match = headingRe.exec(prefix)) !== null) {
    const level = match[1]!.length;
    const title = match[2]!.replace(/\s+#+$/, "").trim();
    if (!title) continue;
    while (stack.length > 0 && stack[stack.length - 1]!.level >= level) {
      stack.pop();
    }
    stack.push({ level, text: title });
  }
  return stack.map((item) => item.text).join(" / ");
}

function locateQuoteOffset(fullText: string, quote: string): { index: number; length: number } | null {
  const trimmed = quote.trim();
  if (!trimmed) return null;
  const exact = fullText.indexOf(trimmed);
  if (exact >= 0) return { index: exact, length: trimmed.length };

  const lowerFull = fullText.toLowerCase();
  const lowerQuote = trimmed.toLowerCase();
  const ci = lowerFull.indexOf(lowerQuote);
  if (ci >= 0) return { index: ci, length: trimmed.length };

  const tokens = trimmed.split(/\s+/).filter(Boolean).slice(0, 12);
  if (tokens.length > 0) {
    const escaped = tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const pattern = new RegExp(escaped.join("\\s+"), "i");
    const m = pattern.exec(fullText);
    if (m) return { index: m.index, length: m[0].length };
  }
  const probe = trimmed.replace(/\s+/g, "").slice(0, 24);
  if (probe.length >= 4) {
    const idx = lowerFull.indexOf(probe.toLowerCase());
    if (idx >= 0) return { index: idx, length: probe.length };
  }
  return null;
}

export function extractFocusedContext(
  fullText: string,
  quote: string,
  maxChars = 3600,
): { excerpt: string; headingPath: string; truncated: boolean } {
  const clean = fullText.trim();
  if (!clean) return { excerpt: "", headingPath: "", truncated: false };
  const located = locateQuoteOffset(clean, quote);
  const headingPath = located ? findHeadingBreadcrumb(clean, located.index) : "";
  if (clean.length <= maxChars) {
    return { excerpt: clean, headingPath, truncated: false };
  }
  if (!located) {
    return {
      excerpt: `${clean.slice(0, maxChars).trimEnd()}\n…（后文已省略）`,
      headingPath,
      truncated: true,
    };
  }
  const beforeBudget = Math.floor(maxChars * 0.4);
  const afterBudget = maxChars - beforeBudget;
  let start = Math.max(0, located.index - beforeBudget);
  let end = Math.min(clean.length, located.index + located.length + afterBudget);
  if (start > 0) {
    const nextBreak = clean.indexOf("\n", start);
    if (nextBreak >= 0 && nextBreak < located.index - 40) start = nextBreak + 1;
  }
  if (end < clean.length) {
    const prevBreak = clean.lastIndexOf("\n", end);
    if (prevBreak > located.index + located.length + 40) end = prevBreak;
  }
  const prefix = start > 0 ? "…（前文已省略）\n" : "";
  const suffix = end < clean.length ? "\n…（后文已省略）" : "";
  return {
    excerpt: `${prefix}${clean.slice(start, end).trim()}${suffix}`,
    headingPath,
    truncated: start > 0 || end < clean.length,
  };
}

export interface AgentHomeSidePromptInput {
  documentTitle: string;
  locationLabel: string;
  topicTitle?: string;
  quote: string;
  note: string;
  pageText: string;
  priorTurns: readonly AnnotationTurn[];
  skill: "ask" | "analogy" | "example" | "principle";
  question?: string;
  targetBotId: string;
}

const BOT_SKILL_INSTRUCTIONS: Record<Exclude<AgentHomeSidePromptInput["skill"], "ask">, string> = {
  analogy: "请用一个贴切具体的类比帮我理解这段划线，并简明说明这个类比成立的前提和边界。",
  example: "请围绕这段划线举一个具体可落地的例子（必要时附代码片段、真实场景或数据流），把抽象概念讲实。",
  principle: "请分层深挖这段划线背后的底层原理、关键权衡与常见误区，必要时结合你的领域知识或工具做补充说明。",
};

export function buildAgentHomeSidePrompt(input: AgentHomeSidePromptInput): string {
  const lastTurn = input.priorTurns[input.priorTurns.length - 1];
  const continuingSameBot = Boolean(lastTurn && lastTurn.botId === input.targetBotId);
  const contextBudget = continuingSameBot ? 900 : 3600;
  const focused = extractFocusedContext(input.pageText, input.quote, contextBudget);

  const lines: string[] = [
    "[Learn Agent 划词问答]",
    `- 资料：《${input.documentTitle || "未命名资料"}》（${input.locationLabel}）`,
  ];
  if (input.topicTitle) lines.push(`- 知识图谱领域：${input.topicTitle}`);
  if (focused.headingPath) lines.push(`- 所在小节：${focused.headingPath}`);
  lines.push("", "划线原文：", input.quote.trim());
  if (input.note.trim()) {
    lines.push("", "我的批注：", input.note.trim());
  }
  if (focused.excerpt) {
    lines.push("", continuingSameBot ? "划线附近摘录：" : "原文局部上下文：", focused.excerpt);
  }
  if (!continuingSameBot && input.priorTurns.length > 0) {
    const recent = input.priorTurns.slice(-4);
    lines.push(
      "",
      "本条划线的过往讨论（此前由其他助手或模型回答，供衔接参考）：",
      recent
        .map((t) => `问：${t.question}\n答（${t.botName || "助手"}）：${t.answer.slice(0, 600)}`)
        .join("\n\n"),
    );
  }
  const task =
    input.skill === "ask"
      ? (input.question ?? "").trim()
      : BOT_SKILL_INSTRUCTIONS[input.skill];
  lines.push(
    "",
    "本次问题：",
    task,
    "",
    "回答要求：你拥有完整的工具、技能、命令行、网络抓取与长期记忆能力。优先直接解答问题；若问题超出所附原文片段（如业界方案、延伸调研、外部代码/资料），请主动动用可用技能（如 search_skills/agent-reach）或 web_fetch/bash 等方式求证并直接给出完整答案（若内置 web_search 未配置则改用其他联网/技能路径，不要卡住）。涉及原文之外的补充请简明标出。",
  );
  return lines.join("\n");
}
