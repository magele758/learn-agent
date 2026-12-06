import { completeWithLearnLoop } from "../agent/learn-loop.ts";
import {
  AgentHomeError,
  buildAgentHomeSidePrompt,
  chatWithAgentHomeBotStream,
  listAgentHomeBots,
  resolveAgentHomeConfig,
  resolveAgentHomeContext,
  type AgentHomeConfig,
} from "./agent-home.ts";
import { getAnnotation, recordTurn, setAnnotationStatus, setPinnedNote } from "./annotations.ts";
import { clipPlainText, loadClip } from "./clips.ts";
import { loadDocument } from "./import-pdf.ts";
import type { Annotation, AnnotationTurn } from "./types.ts";
import { extractQuoteContext, readCachedWebOriginalText } from "./web-original.ts";

export type SideSkill = "ask" | "analogy" | "example" | "principle" | "distill";

export interface SideSkillMeta {
  botId?: string;
  botName: string;
  source: "override" | "document" | "topic" | "default" | "local";
  topicId?: string;
  topicTitle?: string;
}

export interface SideSkillOptions {
  complete?: (prompt: string) => Promise<string>;
  botId?: string;
  mode?: "agent-home" | "local";
  agentHome?: Partial<AgentHomeConfig> | null;
  signal?: AbortSignal;
  onMeta?: (meta: SideSkillMeta) => void;
  onStatus?: (message: string) => void;
  onDelta?: (delta: string, fullText: string) => void;
  onReset?: () => void;
}

const SKILLS: readonly SideSkill[] = ["ask", "analogy", "example", "principle", "distill"];

const STORED_QUESTION: Record<Exclude<SideSkill, "ask" | "distill">, string> = {
  analogy: "通俗类比",
  example: "举个例子",
  principle: "深挖原理",
};

const INSTRUCTION: Record<Exclude<SideSkill, "ask" | "distill">, string> = {
  analogy: "用一个生活类比解释这段划线。只围绕划线，不展开别的话题。",
  example: "给这段划线举一个具体例子。只围绕划线。",
  principle: "分步骤讲清这段划线背后的原理。只围绕划线。",
};

export async function runSideSkill(
  dir: string,
  annotationId: string,
  skill: SideSkill,
  question?: string,
  options?: SideSkillOptions,
): Promise<Annotation> {
  if (!SKILLS.includes(skill)) throw new Error(`unknown side skill: ${skill}`);
  const annotation = await getAnnotation(dir, annotationId);
  if (skill === "distill") return distill(dir, annotation, options);
  return discuss(dir, annotation, skill, question, options);
}

export async function markSideStatus(
  dir: string,
  id: string,
  status: "thinking" | "mastered",
): Promise<Annotation> {
  if (status !== "thinking" && status !== "mastered") {
    throw new Error("status must be thinking or mastered");
  }
  return setAnnotationStatus(dir, id, status);
}

interface LoadedDocContext {
  title: string;
  locationLabel: string;
  text: string;
}

async function loadDocContext(dir: string, annotation: Annotation): Promise<LoadedDocContext> {
  try {
    if (annotation.documentId.startsWith("clip-")) {
      const clip = await loadClip(dir, annotation.documentId);
      return {
        title: clip?.title ?? annotation.documentId,
        locationLabel: "网页摘录",
        text: clip ? clipPlainText(clip) : "",
      };
    }
    const document = await loadDocument(dir, annotation.documentId);
    if (document.kind === "markdown") {
      return {
        title: document.title,
        locationLabel: `Markdown 文档 · ${document.sourceName || document.id}`,
        text: document.markdown || document.pages[0]?.text || "",
      };
    }
    if (document.kind === "web") {
      const page = document.pages.find((item) => item.page === annotation.page);
      if (!page) return { title: document.title, locationLabel: `第 ${String(annotation.page)} 章`, text: "" };
      let text = page.text;
      const compactQuote = annotation.quote.replace(/[\s\u00a0\u200b\u200c\u200d\ufeff\u00ad]+/g, "");
      const compactPage = page.text.replace(/[\s\u00a0\u200b\u200c\u200d\ufeff\u00ad]+/g, "");
      if (compactQuote && !compactPage.includes(compactQuote)) {
        const originalText = await readCachedWebOriginalText(dir, document, page);
        const excerpt = originalText ? extractQuoteContext(originalText, annotation.quote) : undefined;
        if (excerpt) text = page.text ? `${page.text}\n\n${excerpt}` : excerpt;
      }
      return {
        title: document.title,
        locationLabel: page.title || `第 ${String(annotation.page)} 章`,
        text,
      };
    }
    return {
      title: document.title,
      locationLabel: `第 ${String(annotation.page)} 页`,
      text: document.pages.find((item) => item.page === annotation.page)?.text ?? "",
    };
  } catch {
    return {
      title: annotation.documentId,
      locationLabel: `第 ${String(annotation.page)} 页`,
      text: "",
    };
  }
}

async function resolveBotForTurn(
  dir: string,
  documentId: string,
  config: AgentHomeConfig,
  explicitBotId?: string,
): Promise<{
  botId: string;
  botName: string;
  source: "override" | "document" | "topic" | "default";
  topicId?: string;
  topicTitle?: string;
}> {
  const ctx = await resolveAgentHomeContext(dir, {
    documentId,
    config,
    ensureDefault: !explicitBotId,
  });
  if (!ctx.online) {
    throw new AgentHomeError(ctx.error || `无法连接 Agent Home（${config.baseUrl}）`, {
      status: 503,
      offline: true,
    });
  }
  const wantedId = explicitBotId?.trim();
  if (wantedId) {
    const live =
      ctx.bots.find((b) => b.id === wantedId) ??
      (await listAgentHomeBots(config)).find((b) => b.id === wantedId);
    if (!live) {
      throw new AgentHomeError(`指定的 Bot（${wantedId}）在 Agent Home 中不存在或已隐藏。`, {
        status: 404,
        offline: false,
      });
    }
    return {
      botId: live.id,
      botName: live.name,
      source: "override",
      ...(ctx.documentTopics[0]
        ? { topicId: ctx.documentTopics[0].id, topicTitle: ctx.documentTopics[0].title }
        : {}),
    };
  }
  if (!ctx.active) {
    throw new AgentHomeError("未找到可用的 Agent Home Bot，请在侧栏选择或创建一个 Bot。", {
      status: 502,
      offline: false,
    });
  }
  if (ctx.active.missingInAgentHome) {
    throw new AgentHomeError(
      `当前绑定的 Bot「${ctx.active.botName}」在 Agent Home 中已不存在，请重新选择或切回默认老师 Bot。`,
      { status: 404, offline: false },
    );
  }
  return {
    botId: ctx.active.botId,
    botName: ctx.active.botName,
    source: ctx.active.source,
    ...(ctx.active.topicId ? { topicId: ctx.active.topicId } : {}),
    ...(ctx.active.topicTitle ? { topicTitle: ctx.active.topicTitle } : {}),
  };
}

async function discuss(
  dir: string,
  annotation: Annotation,
  skill: Exclude<SideSkill, "distill">,
  question: string | undefined,
  options?: SideSkillOptions,
): Promise<Annotation> {
  const asked = skill === "ask" ? (question ?? "").trim() : STORED_QUESTION[skill];
  if (skill === "ask" && asked.length === 0) throw new Error("question is empty");
  const docCtx = await loadDocContext(dir, annotation);

  // Explicit custom completer (unit tests) keeps exact legacy behavior.
  if (options?.complete) {
    const instruction = skill === "ask" ? asked : INSTRUCTION[skill];
    const prompt = buildPrompt(annotation, docCtx.text, instruction);
    const answer = await completeWithLearnLoop(prompt, options);
    let updated = await recordTurn(dir, annotation.id, asked, answer);
    if (updated.status !== "mastered") {
      updated = await setAnnotationStatus(dir, annotation.id, "thinking");
    }
    return updated;
  }

  const agentHomeConfig =
    options?.mode === "local" ? null : resolveAgentHomeConfig(options?.agentHome);

  if (agentHomeConfig) {
    const target = await resolveBotForTurn(dir, annotation.documentId, agentHomeConfig, options?.botId);
    options?.onMeta?.({
      botId: target.botId,
      botName: target.botName,
      source: target.source,
      topicId: target.topicId,
      topicTitle: target.topicTitle,
    });
    options?.onStatus?.(`正在发送给「${target.botName}」…`);
    const prompt = buildAgentHomeSidePrompt({
      documentTitle: docCtx.title,
      locationLabel: docCtx.locationLabel,
      topicTitle: target.topicTitle,
      quote: annotation.quote,
      note: annotation.note,
      pageText: docCtx.text,
      priorTurns: annotation.turns,
      skill,
      question: asked,
      targetBotId: target.botId,
    });
    const result = await chatWithAgentHomeBotStream(agentHomeConfig, {
      botId: target.botId,
      message: prompt,
      signal: options?.signal,
      callbacks: {
        onStatus: options?.onStatus,
        onDelta: options?.onDelta,
        onReset: options?.onReset,
      },
    });
    let updated = await recordTurn(dir, annotation.id, asked, result.answer, {
      botId: target.botId,
      botName: target.botName,
    });
    if (updated.status !== "mastered") {
      updated = await setAnnotationStatus(dir, annotation.id, "thinking");
    }
    return updated;
  }

  options?.onMeta?.({ botName: "本地模型", source: "local" });
  options?.onStatus?.("正在结合原文回答…");
  const instruction = skill === "ask" ? asked : INSTRUCTION[skill];
  const prompt = buildPrompt(annotation, docCtx.text, instruction);
  const answer = await completeWithLearnLoop(prompt);
  options?.onDelta?.(answer, answer);
  let updated = await recordTurn(dir, annotation.id, asked, answer, {
    botId: "local",
    botName: "本地模型",
  });
  if (updated.status !== "mastered") {
    updated = await setAnnotationStatus(dir, annotation.id, "thinking");
  }
  return updated;
}

async function distill(
  dir: string,
  annotation: Annotation,
  options?: SideSkillOptions,
): Promise<Annotation> {
  if (annotation.turns.length === 0) {
    throw new Error("请先在旁注里至少完成一轮问答后再凝练批注");
  }
  const docCtx = await loadDocContext(dir, annotation);
  const prompt = [
    "只输出一句中文，作为可以钉在划线上的批注。不要列表，不要第二句。",
    "结合划线与下面的讨论提炼核心结论。",
    "",
    contextBlock(annotation, docCtx.text.slice(0, 6000)),
  ].join("\n");

  let rawAnswer: string;
  if (options?.complete || process.env.OPENAI_API_KEY?.trim() || options?.mode === "local") {
    rawAnswer = await completeWithLearnLoop(prompt, options?.complete ? { complete: options.complete } : undefined);
  } else {
    const agentHomeConfig = resolveAgentHomeConfig(options?.agentHome);
    if (!agentHomeConfig) {
      rawAnswer = await completeWithLearnLoop(prompt);
    } else {
      const target = await resolveBotForTurn(dir, annotation.documentId, agentHomeConfig, options?.botId);
      const result = await chatWithAgentHomeBotStream(agentHomeConfig, {
        botId: target.botId,
        message: prompt,
        signal: options?.signal,
      });
      rawAnswer = result.answer;
    }
  }
  const line = oneLine(rawAnswer);
  if (!line) throw new Error("assistant answer is empty");
  await setPinnedNote(dir, annotation.id, line);
  return setAnnotationStatus(dir, annotation.id, "distilled");
}

function buildPrompt(annotation: Annotation, pageText: string, instruction: string): string {
  return [
    "只根据划线和这一页正文回答。划线和正文里没有的内容，就说不知道。",
    "",
    contextBlock(annotation, pageText),
    "这次要做的事：",
    instruction,
  ].join("\n");
}

function contextBlock(annotation: Annotation, pageText: string): string {
  return [
    "划线原文：",
    annotation.quote,
    "用户批注：",
    annotation.note.trim() || "（无）",
    "这一页正文：",
    pageText.trim() || "（无）",
    "过往问答：",
    history(annotation.turns),
  ].join("\n");
}

function history(turns: AnnotationTurn[]): string {
  if (turns.length === 0) return "（无）";
  return turns.map((turn) => `问：${turn.question}\n答：${turn.answer}`).join("\n");
}

function oneLine(text: string): string {
  return text
    .trim()
    .replace(/^["「『]+|["」』]+$/g, "")
    .replace(/\r\n|[\r\n]+/g, " ")
    .trim()
    .slice(0, 300);
}
