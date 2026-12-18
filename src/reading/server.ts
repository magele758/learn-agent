import { createReadStream } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { addAnnotation, deleteAnnotation, getAnnotation, listAnnotations, recordTurn } from "./annotations.ts";
import {
  AgentHomeError,
  createAgentHomeBot,
  listAgentHomeBots,
  resolveAgentHomeConfig,
  resolveAgentHomeContext,
  setAgentHomeBinding,
  unlockAgentHomeBot,
  type AgentHomeConfig,
} from "./agent-home.ts";
import { askAboutHighlight } from "./ask.ts";
import {
  BatchImportError,
  importBatchItems,
  previewBatchImport,
  type BatchImportDeps,
  type BatchImportRequestItem,
} from "./batch-import.ts";
import { listDocuments, loadDocument } from "./import-pdf.ts";
import { LibraryError, libraryDocuments, uploadLibraryFile } from "./library.ts";
import { obsidianSync, requireLearningPeer, requirePairedWorkspacePeer, requireFileToken, SyncError, waitForObsidianScope } from "./obsidian-sync.ts";
import { CLIP_ID_PATTERN, clipPlainText, listClips, loadClip, saveClip } from "./clips.ts";
import { ensureClipLinks, listClipLinks, reviewClipLink } from "./clip-links.ts";
import {
  attachDocumentToLearningTopic,
  createLearningTopic,
  deleteLearningTopic,
  listLearningTopics,
  TopicError,
  updateLearningTopic,
  type TopicCreateInput,
  type TopicUpdateInput,
} from "./learning-topics.ts";
import { listDiscoveries, generateDiscovery, confirmDiscovery } from "./discoveries.ts";
import { buildReviewQueue, reviewQueueForClient } from "../graph/review-schedule.ts";
import { loadGraph } from "../graph/store.ts";
import { isExampleProposition } from "../graph/types.ts";
import { actStudy, listStudy, readStudy, startStudy } from "../session/lesson.ts";
import { StudyError, type StudyAction, type StudyRequest } from "../session/lesson-types.ts";
import { promoteAnnotation } from "./promote.ts";
import { markSideStatus, runSideSkill, type SideSkill } from "./sidechat.ts";
import type { Annotation, ReadingDocument } from "./types.ts";
import { resolveVendorFile } from "./vendor.ts";

import { previewWebsite, importWebsite, WebImportError } from "./web-import.ts";
import { extractQuoteContext, readCachedWebOriginalText, webOriginalHtml } from "./web-original.ts";
import { webReaderHtml, readerNotesHtml } from "./web-reader.ts";
import { markdownReaderHtml } from "./markdown-reader.ts";
import { learnHtml } from "./workspace.ts";

const WORKSPACE_ASSETS: Record<string, [string, string]> = {
  "/markdown.js": ["./markdown.js", "text/javascript; charset=utf-8"],
  "/markdown.css": ["./markdown.css", "text/css; charset=utf-8"],
  "/agent-home-bot.js": ["./agent-home-bot.js", "text/javascript; charset=utf-8"],
  "/agent-home-bot.css": ["./agent-home-bot.css", "text/css; charset=utf-8"],
  "/reader-highlights.js": ["./reader-highlights.js", "text/javascript; charset=utf-8"],
  "/markdown-reader.js": ["./markdown-reader.js", "text/javascript; charset=utf-8"],
  "/web-reader.js": ["./web-reader.js", "text/javascript; charset=utf-8"],
  "/web-reader.css": ["./web-reader.css", "text/css; charset=utf-8"],
  "/topic-graph.js": ["./topic-graph.js", "text/javascript; charset=utf-8"],
  "/topic-studio.js": ["./topic-studio.js", "text/javascript; charset=utf-8"],
  "/topic-studio.css": ["./topic-studio.css", "text/css; charset=utf-8"],
  "/discovery.js": ["./discovery.js", "text/javascript; charset=utf-8"],
  "/discovery.css": ["./discovery.css", "text/css; charset=utf-8"],
  "/chapter-notes.js": ["./chapter-notes.js", "text/javascript; charset=utf-8"],
  "/knowledge-canvas.js": ["./knowledge-canvas.js", "text/javascript; charset=utf-8"],
  "/knowledge-canvas.css": ["./knowledge-canvas.css", "text/css; charset=utf-8"],
  "/obsidian.js": ["./obsidian.js", "text/javascript; charset=utf-8"],
  "/obsidian-folders.js": ["./obsidian-folders.js", "text/javascript; charset=utf-8"],
  "/obsidian-metadata.js": ["./obsidian-metadata.js", "text/javascript; charset=utf-8"],
  "/workspace.js": ["./workspace-page.js", "text/javascript; charset=utf-8"],
  "/workspace.css": ["./workspace.css", "text/css; charset=utf-8"],
  "/desk.css": ["./desk.css", "text/css; charset=utf-8"],
  "/catalog.css": ["./catalog.css", "text/css; charset=utf-8"],
  "/session.css": ["./session.css", "text/css; charset=utf-8"],
  "/brand.svg": ["./assets/brand.svg", "image/svg+xml"],
  "/study-engraving.webp": ["./assets/study-engraving.webp", "image/webp"],
};

const VIEWER_SCRIPT = fileURLToPath(new URL("./viewer-page.js", import.meta.url));
const LEARNING_SCRIPT = fileURLToPath(new URL("./learning-page.js", import.meta.url));
const TOPICS_PATH = "/api/learn/topics";
const TOPIC_DETAIL_PATH = /^\/api\/learn\/topics\/([\w-]+)$/;
const BATCH_PREVIEW_PATH = "/api/learn/library/batch/preview";
const BATCH_IMPORT_PATH = "/api/learn/library/batch/import";

export interface StartReaderOptions {
  dir: string;
  documentId?: string;
  port: number;
  host?: string;
  complete?: (prompt: string) => Promise<string>;
  agentHome?: Partial<AgentHomeConfig> | null;
  batchImport?: BatchImportDeps;
}

export interface ReaderServer {
  url: string;
  close(): Promise<void>;
}

interface HighlightBody {
  page: number;
  quote: string;
  note: string;
  question: string;
  botId?: string;
  mode?: "agent-home" | "local";
}

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

export function startReader(options: StartReaderOptions): Promise<ReaderServer> {
  const syncVault = obsidianSync(options.dir);
  const server = createServer((req, res) => {
    void handle(req, res, options, syncVault);
  });
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      reject(error);
    };
    server.once("error", onError);
    const host = options.host ?? "127.0.0.1";
    server.listen(options.port, host, () => {
      server.off("error", onError);
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error(`reader failed to bind ${host}`));
        return;
      }
      resolve({
        url: `http://${host}:${String(address.port)}/`,
        close: () => closeServer(server),
      });
    });
  });
}

async function handle(req: IncomingMessage, res: ServerResponse, options: StartReaderOptions, syncVault: ReturnType<typeof obsidianSync>): Promise<void> {
  let pathname = "";
  try {
    pathname = pathnameOf(req);
    if (pathname === "/api/learn/obsidian" || pathname === "/api/learn/obsidian/scope") {
      await syncVault(req, res);
      return;
    }
    if (
      pathname === TOPICS_PATH || TOPIC_DETAIL_PATH.test(pathname) ||
      pathname === BATCH_PREVIEW_PATH || pathname === BATCH_IMPORT_PATH
    ) {
      res.setHeader("cache-control", "private, no-store");
    }
    const clipWriter = pathname === "/api/learn/clips" && (req.method === "POST" || req.method === "OPTIONS");
    if (
      !clipWriter &&
      (pathname === "/" ||
        pathname === "/learn" ||
        pathname === "/learn/source" ||
        pathname === "/document.pdf" ||
        pathname.startsWith("/api/"))
    ) {
      await requirePairedWorkspacePeer(req, options.dir);
      await waitForObsidianScope(options.dir);
    }
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-frame-options", "SAMEORIGIN");
    if (req.method === "GET" && pathname === "/") {
      const requestUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (!options.documentId && !requestUrl.searchParams.has("doc")) {
        res.writeHead(303, { location: "/learn?tab=library", "cache-control": "no-store" });
        res.end();
        return;
      }
      const requestedDoc = requestUrl.searchParams.get("doc") ?? options.documentId ?? "";
      if (CLIP_ID_PATTERN.test(requestedDoc)) {
        const clip = await loadClip(options.dir, requestedDoc);
        if (!clip) throw new HttpError(404, "资料库中没有这份资料。");
        const params = new URLSearchParams({ tab: "library", clip: clip.id });
        const at = requestUrl.searchParams.get("at");
        if (at && /^[A-Za-z0-9_-]{1,80}$/.test(at)) params.set("at", at);
        const session = requestUrl.searchParams.get("session");
        if (session && /^[A-Za-z0-9_-]{1,80}$/.test(session)) params.set("session", session);
        res.writeHead(303, { location: "/learn?" + params.toString(), "cache-control": "no-store" });
        res.end();
        return;
      }
      const opened = await openReaderDocument(req, options);
      const html = opened.document.kind === "web"
        ? webReaderHtml({ ...opened, document: opened.document }, READER_CSS, READER_SCRIPT)
        : opened.document.kind === "markdown"
          ? markdownReaderHtml({ ...opened, document: opened.document }, READER_CSS, READER_SCRIPT)
          : readerHtml(opened);
      sendText(res, 200, html, "text/html; charset=utf-8");
      return;
    }
    if (req.method === "GET" && Object.hasOwn(WORKSPACE_ASSETS, pathname)) {
      const [file, type] = WORKSPACE_ASSETS[pathname]!;
      sendFile(res, fileURLToPath(new URL(file, import.meta.url)), type);
      return;
    }
    if (req.method === "GET" && pathname === "/viewer.js") {
      sendFile(res, VIEWER_SCRIPT, "text/javascript; charset=utf-8");
      return;
    }
    if (req.method === "GET" && pathname === "/learn.js") {
      sendFile(res, LEARNING_SCRIPT, "text/javascript; charset=utf-8");
      return;
    }
    if (req.method === "GET" && pathname === "/document.pdf") {
      const document = await requestedDocument(req, options);
      if (document.kind === "web") throw new HttpError(404, "这份资料是章节网页。");
      if (document.kind === "markdown") throw new HttpError(404, "这份资料是 Markdown 文档。");
      sendFile(res, document.sourcePath, "application/pdf");
      return;
    }
    if (req.method === "GET" && pathname === "/learn") {
      sendText(res, 200, learnHtml(), "text/html; charset=utf-8");
      return;
    }
    if (req.method === "GET" && pathname.startsWith("/vendor/")) {
      const asset = resolveVendorFile(pathname);
      if (!asset) {
        sendText(res, 404, "not found");
        return;
      }
      sendFile(res, asset.file, asset.contentType);
      return;
    }
    if (req.method === "GET" && pathname === "/api/highlights") {
      sendJson(res, 200, await listAnnotations(options.dir, documentIdFrom(req, options.documentId)));
      return;
    }
    if (req.method === "POST" && pathname === "/api/highlights") {
      await postHighlight(req, res, options);
      return;
    }
    const skillMatch = /^\/api\/sidechats\/([^/]+)\/skill$/.exec(pathname);
    if (req.method === "POST" && skillMatch?.[1]) {
      await postSideSkill(req, res, options, decodeURIComponent(skillMatch[1]));
      return;
    }
    const statusMatch = /^\/api\/sidechats\/([^/]+)\/status$/.exec(pathname);
    if (req.method === "POST" && statusMatch?.[1]) {
      await postSideStatus(req, res, options, decodeURIComponent(statusMatch[1]));
      return;
    }
    const propositionMatch = /^\/api\/sidechats\/([^/]+)\/proposition$/.exec(pathname);
    if (req.method === "POST" && propositionMatch?.[1]) {
      await postProposition(req, res, options, decodeURIComponent(propositionMatch[1]));
      return;
    }
    const deleteSidechatMatch = /^\/api\/(?:sidechats|highlights)\/([^/]+)$/.exec(pathname);
    if (req.method === "DELETE" && deleteSidechatMatch?.[1]) {
      await deleteSidechat(res, options, decodeURIComponent(deleteSidechatMatch[1]));
      return;
    }
    if (await routeAgentHome(req, res, options, pathname)) return;
    if (await routeLearn(req, res, options, pathname)) return;
    sendText(res, 404, "not found");
  } catch (error) {
    if (res.headersSent) return;
    if (error instanceof AgentHomeError) {
      sendJson(res, error.status, { error: error.message, agentHomeOffline: error.offline });
      return;
    }
    if (error instanceof TopicError || error instanceof BatchImportError) {
      sendJson(res, error.status, { error: error.message });
      return;
    }
    if (error instanceof StudyError || error instanceof WebImportError || error instanceof SyncError) {
      sendText(res, error.status, error.message);
      return;
    }
    if (error instanceof HttpError) {
      sendText(res, error.status, error.message);
      return;
    }
    if (pathname === TOPICS_PATH || TOPIC_DETAIL_PATH.test(pathname) || pathname === BATCH_PREVIEW_PATH || pathname === BATCH_IMPORT_PATH) {
      sendJson(res, 500, { error: "服务暂时无法处理这个请求，请稍后重试。" });
      return;
    }
    sendText(res, 500, "服务暂时无法处理请求，请稍后重试。");
  }
}

function wantsEventStream(req: IncomingMessage): boolean {
  const accept = req.headers.accept ?? "";
  if (accept.includes("text/event-stream")) return true;
  const query = new URL(req.url ?? "/", "http://127.0.0.1").searchParams;
  return query.get("stream") === "1";
}

function beginSse(res: ServerResponse): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
}

function writeSse(res: ServerResponse, event: string, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  } catch {
    /* client disconnected */
  }
}

function endSse(res: ServerResponse): void {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.end();
  } catch {
    /* client disconnected */
  }
}

function parseModeOption(value: unknown): "agent-home" | "local" | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (value === "agent-home" || value === "local") return value;
  throw new HttpError(400, "invalid mode");
}

function parseOptionalBotId(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new HttpError(400, "invalid botId");
  const trimmed = value.trim();
  return trimmed || undefined;
}

async function routeAgentHome(
  req: IncomingMessage,
  res: ServerResponse,
  options: StartReaderOptions,
  pathname: string,
): Promise<boolean> {
  if (pathname === "/api/agent-home/context" && req.method === "GET") {
    res.setHeader("cache-control", "private, no-store");
    const query = new URL(req.url ?? "/", "http://127.0.0.1").searchParams;
    const docId = query.get("doc")?.trim() || undefined;
    const topicId = query.get("topic")?.trim() || undefined;
    const ensureDefault = query.get("ensureDefault") !== "0";
    const context = await resolveAgentHomeContext(options.dir, {
      documentId: docId,
      topicId,
      config: options.agentHome,
      ensureDefault,
    });
    sendJson(res, 200, context);
    return true;
  }

  if (pathname === "/api/agent-home/bind" && req.method === "POST") {
    res.setHeader("cache-control", "private, no-store");
    const body = parseRecord(await readBody(req));
    const scope = body.scope;
    if (scope !== "default" && scope !== "topic" && scope !== "document") {
      throw new HttpError(400, "scope must be default, topic, or document");
    }
    const targetId = typeof body.targetId === "string" ? body.targetId.trim() : undefined;
    const documentId = typeof body.documentId === "string" ? body.documentId.trim() : undefined;
    const attachDocument = body.attachDocument === true;
    const rawBotId = body.botId;
    if (rawBotId !== null && typeof rawBotId !== "string") {
      throw new HttpError(400, "botId must be a string or null");
    }
    const botId = typeof rawBotId === "string" ? rawBotId.trim() : "";

    let bot: { id: string; name: string; title: string } | null = null;
    if (botId) {
      const config = resolveAgentHomeConfig(options.agentHome);
      if (!config) throw new AgentHomeError("未配置 AGENT_HOME_URL。", { status: 400, offline: false });
      const liveBots = await listAgentHomeBots(config);
      const found = liveBots.find((b) => b.id === botId);
      if (!found) throw new AgentHomeError(`在 Agent Home 中找不到 Bot：${botId}`, { status: 404, offline: false });
      bot = { id: found.id, name: found.name, title: found.title };
    }

    if (scope === "topic" && attachDocument && targetId && documentId) {
      await attachDocumentToLearningTopic(options.dir, targetId, documentId);
    }

    await setAgentHomeBinding(options.dir, { scope, targetId, bot });

    const contextDocId = documentId ?? (scope === "document" ? targetId : undefined);
    const contextTopicId = !contextDocId && scope === "topic" ? targetId : undefined;
    const context = await resolveAgentHomeContext(options.dir, {
      documentId: contextDocId,
      topicId: contextTopicId,
      config: options.agentHome,
      ensureDefault: true,
    });
    sendJson(res, 200, { ok: true, context });
    return true;
  }

  if (pathname === "/api/agent-home/bots" && req.method === "POST") {
    res.setHeader("cache-control", "private, no-store");
    const body = parseRecord(await readBody(req));
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) throw new HttpError(400, "Bot 名称不能为空。");
    const title = typeof body.title === "string" ? body.title.trim() : undefined;
    const description = typeof body.description === "string" ? body.description.trim() : undefined;
    const bindScope =
      typeof body.bindScope === "string" ? body.bindScope : "none";
    if (!["topic", "new-topic", "document", "default", "none"].includes(bindScope)) {
      throw new HttpError(400, `invalid bindScope: ${bindScope}`);
    }
    const topicId = typeof body.topicId === "string" ? body.topicId.trim() : undefined;
    const newTopicTitle = typeof body.newTopicTitle === "string" ? body.newTopicTitle.trim() : undefined;
    const newTopicGoal = typeof body.newTopicGoal === "string" ? body.newTopicGoal.trim() : undefined;
    const documentId = typeof body.documentId === "string" ? body.documentId.trim() : undefined;

    if (bindScope === "topic" && !topicId) throw new HttpError(400, "请选择要绑定的知识图谱课题。");
    if (bindScope === "document" && !documentId) throw new HttpError(400, "缺少要绑定的文档 ID。");

    const config = resolveAgentHomeConfig(options.agentHome);
    if (!config) throw new AgentHomeError("未配置 AGENT_HOME_URL。", { status: 400, offline: false });

    const bot = await createAgentHomeBot(config, { name, title, description });
    let createdTopic = null;

    if (bindScope === "new-topic") {
      createdTopic = await createLearningTopic(options.dir, {
        title: newTopicTitle || name,
        goal: newTopicGoal || description || title || name,
        ...(documentId ? { documentIds: [documentId] } : {}),
      });
      await setAgentHomeBinding(options.dir, {
        scope: "topic",
        targetId: createdTopic.id,
        bot,
      });
      if (documentId) {
        // Clear stale document-level override so the new domain topic takes effect cleanly.
        await setAgentHomeBinding(options.dir, {
          scope: "document",
          targetId: documentId,
          bot: null,
        });
      }
    } else if (bindScope === "topic" && topicId) {
      if (documentId) {
        await attachDocumentToLearningTopic(options.dir, topicId, documentId);
        await setAgentHomeBinding(options.dir, {
          scope: "document",
          targetId: documentId,
          bot: null,
        });
      }
      await setAgentHomeBinding(options.dir, {
        scope: "topic",
        targetId: topicId,
        bot,
      });
    } else if (bindScope === "document" && documentId) {
      await setAgentHomeBinding(options.dir, {
        scope: "document",
        targetId: documentId,
        bot,
      });
    } else if (bindScope === "default") {
      await setAgentHomeBinding(options.dir, {
        scope: "default",
        bot,
      });
    }

    const context = await resolveAgentHomeContext(options.dir, {
      documentId,
      topicId: !documentId ? createdTopic?.id ?? topicId : undefined,
      config: options.agentHome,
      ensureDefault: true,
    });
    sendJson(res, 201, { bot, topic: createdTopic, context });
    return true;
  }

  if (pathname === "/api/agent-home/unlock" && req.method === "POST") {
    res.setHeader("cache-control", "private, no-store");
    const body = parseRecord(await readBody(req));
    const botId = typeof body.botId === "string" ? body.botId.trim() : "";
    if (!botId) throw new HttpError(400, "缺少 botId。");
    const config = resolveAgentHomeConfig(options.agentHome);
    if (!config) throw new AgentHomeError("未配置 AGENT_HOME_URL。", { status: 400, offline: false });
    const bots = await listAgentHomeBots(config);
    const bot = bots.find((b) => b.id === botId);
    if (!bot) throw new AgentHomeError(`在 Agent Home 中找不到 Bot：${botId}`, { status: 404, offline: false });
    await unlockAgentHomeBot(config, bot);
    sendJson(res, 200, { ok: true, botId: bot.id });
    return true;
  }

  return false;
}

async function deleteSidechat(
  res: ServerResponse,
  options: StartReaderOptions,
  id: string,
): Promise<void> {
  try {
    const removed = await deleteAnnotation(options.dir, id);
    sendJson(res, 200, { deleted: true, id: removed.id });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("annotation not found:")) throw new HttpError(404, message);
    throw error;
  }
}

async function postHighlight(req: IncomingMessage, res: ServerResponse, options: StartReaderOptions): Promise<void> {
  const body = parseHighlightBody(await readBody(req));
  const id = documentIdFrom(req, options.documentId);
  const stream = wantsEventStream(req);
  let document: ReadingDocument;
  const extraTexts: string[] = [];
  let cachedOriginalText: string | undefined;

  if (CLIP_ID_PATTERN.test(id)) {
    const clip = await loadClip(options.dir, id);
    if (!clip) throw new HttpError(404, "资料库中没有这份资料。");
    const text = clipPlainText(clip);
    document = {
      kind: "markdown",
      id: clip.id,
      title: clip.title,
      sourceName: clip.url,
      markdown: clip.content || clip.quote,
      headings: [],
      importedAt: clip.createdAt,
      pages: [{ page: 1, text }],
    };
    if (clip.quote) extraTexts.push(clip.quote);
    if (clip.note) extraTexts.push(clip.note);
    if (clip.content) extraTexts.push(clip.content);
  } else {
    document = await requestedDocument(req, options);
    if (document.kind === "web") {
      const webPage = document.pages.find((item) => item.page === body.page);
      if (webPage) {
        cachedOriginalText = await readCachedWebOriginalText(options.dir, document, webPage);
        if (cachedOriginalText) extraTexts.push(cachedOriginalText);
      }
    }
  }

  let annotation: Annotation;
  try {
    annotation = await addAnnotation(options.dir, {
      documentId: document.id,
      page: body.page,
      quote: body.quote,
      note: body.note,
      document,
      ...(extraTexts.length ? { extraTexts } : {}),
    });
  } catch (error) {
    throw new HttpError(400, error instanceof Error ? error.message : String(error));
  }

  const question = body.question.trim();
  if (question.length === 0) {
    if (stream) {
      beginSse(res);
      writeSse(res, "done", { annotation, error: null });
      endSse(res);
      return;
    }
    sendJson(res, 200, { annotation, error: null });
    return;
  }

  const page = document.pages.find((item) => item.page === annotation.page);
  if (!page) {
    const errMsg = `page ${String(annotation.page)} is missing from document ${document.id}`;
    if (stream) {
      beginSse(res);
      writeSse(res, "error", { annotation, error: errMsg });
      endSse(res);
      return;
    }
    sendJson(res, 200, { annotation, error: errMsg });
    return;
  }

  if (options.complete) {
    let contextText = page.text;
    if (cachedOriginalText) {
      const compactQuote = annotation.quote.replace(/[\s\u00a0\u200b\u200c\u200d\ufeff\u00ad]+/g, "");
      const compactPage = page.text.replace(/[\s\u00a0\u200b\u200c\u200d\ufeff\u00ad]+/g, "");
      if (compactQuote && !compactPage.includes(compactQuote)) {
        const snippet = extractQuoteContext(cachedOriginalText, annotation.quote);
        if (snippet) contextText = page.text ? `${page.text}\n\n${snippet}` : snippet;
      }
    }
    try {
      const answer = await askAboutHighlight(
        {
          documentTitle: document.title,
          page: annotation.page,
          pageText: contextText,
          quote: annotation.quote,
          note: annotation.note,
          question,
          priorTurns: annotation.turns.map((turn) => ({ question: turn.question, answer: turn.answer })),
        },
        { complete: options.complete },
      );
      annotation = await recordTurn(options.dir, annotation.id, question, answer);
      if (stream) {
        beginSse(res);
        writeSse(res, "done", { annotation, error: null });
        endSse(res);
      } else {
        sendJson(res, 200, { annotation, error: null });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (stream) {
        beginSse(res);
        writeSse(res, "error", { annotation, error: message });
        endSse(res);
      } else {
        sendJson(res, 200, { annotation, error: message });
      }
    }
    return;
  }

  if (stream) {
    beginSse(res);
    writeSse(res, "annotation", { annotation });
    try {
      annotation = await runSideSkill(options.dir, annotation.id, "ask", question, {
        botId: body.botId,
        mode: body.mode,
        agentHome: options.agentHome,
        onMeta: (meta) => writeSse(res, "meta", meta),
        onStatus: (message) => writeSse(res, "status", { message }),
        onDelta: (delta, fullText) => writeSse(res, "delta", { text: delta, fullText }),
        onReset: () => writeSse(res, "reset", {}),
      });
      writeSse(res, "done", { annotation, error: null });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const agentHomeOffline = error instanceof AgentHomeError ? error.offline : false;
      writeSse(res, "error", { annotation, error: message, agentHomeOffline });
    }
    endSse(res);
    return;
  }

  try {
    annotation = await runSideSkill(options.dir, annotation.id, "ask", question, {
      botId: body.botId,
      mode: body.mode,
      agentHome: options.agentHome,
    });
    sendJson(res, 200, { annotation, error: null });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const agentHomeOffline = error instanceof AgentHomeError ? error.offline : false;
    sendJson(res, 200, { annotation, error: message, agentHomeOffline });
  }
}

const SIDE_SKILLS: readonly SideSkill[] = ["ask", "analogy", "example", "principle", "distill"];

function isSideSkill(value: string): value is SideSkill {
  return (SIDE_SKILLS as readonly string[]).includes(value);
}

async function postSideSkill(
  req: IncomingMessage,
  res: ServerResponse,
  options: StartReaderOptions,
  id: string,
): Promise<void> {
  const body = parseRecord(await readBody(req));
  const skill = body.skill;
  if (typeof skill !== "string" || !isSideSkill(skill)) throw new HttpError(400, `unknown side skill: ${String(skill)}`);
  const question = Object.hasOwn(body, "question") ? body.question : undefined;
  if (question !== undefined && typeof question !== "string") throw new HttpError(400, "invalid question");
  const botId = parseOptionalBotId(body.botId);
  const mode = parseModeOption(body.mode);
  const stream = wantsEventStream(req) && skill !== "distill";

  if (stream) {
    // Validate annotation existence & input before opening SSE stream.
    await getAnnotation(options.dir, id);
    if (skill === "ask" && !(question ?? "").trim()) {
      throw new HttpError(400, "question is empty");
    }
    beginSse(res);
    try {
      const annotation = await runSideSkill(options.dir, id, skill, question, {
        ...(options.complete ? { complete: options.complete } : {}),
        botId,
        mode,
        agentHome: options.agentHome,
        onMeta: (meta) => writeSse(res, "meta", meta),
        onStatus: (message) => writeSse(res, "status", { message }),
        onDelta: (delta, fullText) => writeSse(res, "delta", { text: delta, fullText }),
        onReset: () => writeSse(res, "reset", {}),
      });
      writeSse(res, "done", { annotation, error: null });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const agentHomeOffline = error instanceof AgentHomeError ? error.offline : false;
      const annotation = await getAnnotation(options.dir, id).catch(() => null);
      writeSse(res, "error", { annotation, error: message, agentHomeOffline });
    }
    endSse(res);
    return;
  }

  try {
    const annotation = await runSideSkill(options.dir, id, skill, question, {
      ...(options.complete ? { complete: options.complete } : {}),
      botId,
      mode,
      agentHome: options.agentHome,
    });
    sendJson(res, 200, { annotation, error: null });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("annotation not found:")) throw new HttpError(404, message);
    if (
      message === "question is empty" ||
      message.startsWith("unknown side skill:") ||
      message.startsWith("请先在旁注里")
    ) {
      throw new HttpError(400, message);
    }
    const agentHomeOffline = error instanceof AgentHomeError ? error.offline : false;
    const annotation = await getAnnotation(options.dir, id).catch(() => null);
    sendJson(res, 200, { annotation, error: message, agentHomeOffline });
  }
}

async function postProposition(
  req: IncomingMessage,
  res: ServerResponse,
  options: StartReaderOptions,
  id: string,
): Promise<void> {
  const raw = await readBody(req);
  let propositionId: string | undefined;
  if (raw.trim().length > 0) {
    const body = parseRecord(raw);
    if (body.propositionId !== undefined) {
      if (typeof body.propositionId !== "string" || body.propositionId.trim() === "") {
        throw new HttpError(400, "propositionId is empty");
      }
      propositionId = body.propositionId.trim();
    }
  }
  try {
    await getAnnotation(options.dir, id);
    const proposition = await promoteAnnotation(options.dir, id, propositionId ? { propositionId } : undefined);
    sendJson(res, 200, { proposition });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("annotation not found:") || message.startsWith("proposition not found:")) {
      throw new HttpError(404, message);
    }
    if (message.startsWith("annotation already belongs to ")) {
      throw new HttpError(409, message);
    }
    throw error;
  }
}

async function routeLearn(
  req: IncomingMessage,
  res: ServerResponse,
  options: StartReaderOptions,
  pathname: string,
): Promise<boolean> {
  const studyOptions = options.complete ? { complete: options.complete } : undefined;
  if (pathname === TOPICS_PATH && (req.method === "GET" || req.method === "POST")) {
    await requireLearningPeer(req, options.dir);
    if (req.method === "GET") {
      sendJson(res, 200, { topics: await listLearningTopics(options.dir) });
    } else {
      const { title, goal, terms, documentIds, stages, connections } = await readJsonRecord(req);
      const topic = await createLearningTopic(options.dir, {
        title, goal, terms, documentIds, stages, connections,
      } as TopicCreateInput);
      sendJson(res, 201, { topic });
    }
    return true;
  }
  const topicMatch = TOPIC_DETAIL_PATH.exec(pathname);
  if (topicMatch && (req.method === "PATCH" || req.method === "DELETE")) {
    await requireLearningPeer(req, options.dir);
    const id = topicMatch[1];
    if (req.method === "DELETE") {
      sendJson(res, 200, await deleteLearningTopic(options.dir, id));
    } else {
      const body = await readJsonRecord(req);
      const topic = await updateLearningTopic(options.dir, id, body as TopicUpdateInput);
      sendJson(res, 200, { topic });
    }
    return true;
  }
  if (req.method === "POST" && (pathname === BATCH_PREVIEW_PATH || pathname === BATCH_IMPORT_PATH)) {
    await requireLearningPeer(req, options.dir);
    const body = await readJsonRecord(req);
    if (pathname === BATCH_PREVIEW_PATH) {
      if (typeof body.text !== "string" || body.text.length > 65_536) {
        throw new BatchImportError(400, "请输入不超过 65536 个字符的资料列表。");
      }
      sendJson(res, 200, await previewBatchImport(options.dir, body.text, options.batchImport));
    } else {
      if (!Array.isArray(body.items) || !body.items.every(isBatchImportRequestItem)) {
        throw new BatchImportError(400, "导入资料列表格式无效。");
      }
      const batchOptions = parseBatchImportOptions(body);
      sendJson(res, 200, await importBatchItems(options.dir, body.items, batchOptions, options.batchImport));
    }
    return true;
  }
  if (req.method === "GET" && pathname === "/api/learn/clip-links") {
    await requireLearningPeer(req, options.dir);
    const clip = new URL(req.url!, "http://localhost").searchParams.get("clip") ?? undefined;
    sendJson(res, 200, { links: await listClipLinks(options.dir, () => listLearningTopics(options.dir), clip) });
    return true;
  }
  const review = /^\/api\/learn\/clip-links\/(link-[a-f0-9]{24}-[a-f0-9]{20})$/.exec(pathname);
  if (req.method === "POST" && review) {
    await requireLearningPeer(req, options.dir);
    const body = parseRecord(await readBody(req));
    sendJson(res, 200, { link: await reviewClipLink(options.dir, review[1], body.status, () => listLearningTopics(options.dir)) });
    return true;
  }
  if (pathname === "/api/learn/clips" || /^\/api\/learn\/clips\/clip-[a-f0-9]{24}$/.test(pathname)) {
    const isList = pathname === "/api/learn/clips";
    const writer = isList && (req.method === "OPTIONS" || req.method === "POST");
    await requireLearningPeer(req, options.dir, writer);
    res.setHeader("cache-control", "private, no-store");
    if (writer && req.headers.origin?.startsWith("chrome-extension://")) {
      res.setHeader("access-control-allow-origin", req.headers.origin);
      res.setHeader("vary", "Origin");
      res.setHeader("access-control-allow-methods", "POST");
      res.setHeader("access-control-allow-headers", "authorization, content-type");
    }
    if (req.method === "OPTIONS" && isList) res.writeHead(204).end();
    else if (req.method === "POST" && isList) {
      await requireFileToken(req, path.join(options.dir,"data","learning-clips","write-token"), "LEARN_CLIP_WRITE_TOKEN");
      await waitForObsidianScope(options.dir);
      if (req.headers["content-type"]?.split(";")[0] !== "application/json") throw new HttpError(415,"请发送 JSON 格式的剪藏。");
      const result = await saveClip(options.dir, parseRecord(await readBody(req)));
      const reviewParams = new URLSearchParams({tab:"knowledge",clip:result.clip.id});
      let pendingCount = 0, matchingStatus = "ready";
      try {
        const links = await ensureClipLinks(options.dir, result.clip, () => listLearningTopics(options.dir));
        pendingCount = links.filter(l => l.status === "pending").length;
        const topics = links.filter(l => l.targetKind === "topic" && l.status !== "dismissed");
        if (topics.length === 1) reviewParams.set("topic", topics[0].targetId);
      } catch {
        // The clip is already durable. Opening the review or retrying the same clip resumes matching.
        matchingStatus = "queued";
      }
      sendJson(res, result.duplicate ? 200 : 201, { ...result, pendingCount, matchingStatus, reviewUrl: "/learn?" + reviewParams });
    } else if (req.method === "GET") {
      const clips = await listClips(options.dir);
      if (isList) {
        const annotations = await listAnnotations(options.dir);
        const counts = new Map<string, number>();
        for (const item of annotations) {
          if (item.documentId.startsWith("clip-")) {
            counts.set(item.documentId, (counts.get(item.documentId) ?? 0) + 1);
          }
        }
        sendJson(res, 200, {
          clips: clips.map((c) => ({ ...c, content: c.content.slice(0, 420), annotationCount: counts.get(c.id) ?? 0 })),
        });
      } else {
        const clip = clips.find(c => pathname.endsWith("/" + c.id));
        if (!clip) throw new HttpError(404,"这条剪藏不存在。");
        sendJson(res,200,{clip});
      }
    } else throw new HttpError(405,"不支持这个请求。");
    return true;
  }
  const discoveryAction = /^\/api\/learn\/discoveries\/(idea-[a-f0-9]{24})\/(confirm|unconfirm)$/.exec(pathname);
  if (pathname === "/api/learn/discoveries" || discoveryAction) {
    await requireLearningPeer(req, options.dir);
    res.setHeader("cache-control", "private, no-store");
    if (req.method === "GET" && !discoveryAction) sendJson(res,200,{discoveries: await listDiscoveries(options.dir)});
    else if (req.method === "POST") {
      if (discoveryAction) sendJson(res,200,{discovery: await confirmDiscovery(options.dir, discoveryAction[1], discoveryAction[2] === "confirm")});
      else sendJson(res,200,{discoveries: await generateDiscovery(options.dir, parseRecord(await readBody(req)), studyOptions)});
    } else throw new HttpError(405,"不支持这个请求。");
    return true;
  }
  if (req.method === "GET" && pathname === "/api/learn/library/web/original") {
    const doc = await requestedDocument(req, options);
    const query = new URL(req.url ?? "/", "http://127.0.0.1").searchParams;
    if (doc.kind !== "web") throw new HttpError(404, "这份资料没有网站原貌。");
    const page = doc.pages.find((p) => p.page === Number(query.get("page")));
    if (!page) throw new HttpError(404, "找不到这个章节。");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-frame-options", "SAMEORIGIN");
    try {
      const original = await webOriginalHtml(options.dir, doc, page);
      res.setHeader("content-security-policy", original.policy);
      sendText(res, 200, original.html, "text/html; charset=utf-8");
    } catch {
      const study = "/?" + new URLSearchParams({ doc: doc.id, page: String(page.page), view: "study" });
      res.setHeader("content-security-policy", "default-src 'none'; frame-ancestors 'self'; sandbox allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation");
      const body = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>原网页暂时无法读取</title><main><h1>原网页暂时无法读取</h1><p>你仍然可以阅读已经导入的章节。</p><p><a target="_top" href="' + escapeHtml(study) + '">切换学习排版</a></p><p><a target="_blank" rel="noopener noreferrer" href="' + escapeHtml(page.url) + '">打开原网站</a></p></main></html>';
      sendText(res, 502, body, "text/html; charset=utf-8");
    }
    return true;
  }
  if (req.method === "POST" && (pathname === "/api/learn/library/web/preview" || pathname === "/api/learn/library/web/import")) {
    if (req.headers["content-type"]?.split(";")[0].trim() !== "application/json") throw new HttpError(415, "请提交 JSON 格式的文档网址。");
    const origin = req.headers.origin;
    if (origin && URL.parse(origin)?.host !== req.headers.host) throw new HttpError(403, "请从学习工作台导入资料。");
    const body = parseRecord(await readBody(req));
    if (typeof body.url !== "string" || !body.url.trim() || body.url.length > 8192) throw new HttpError(400, "请输入有效的公开文档网址。");
    if (pathname.endsWith("/preview")) {
      sendJson(res, 200, await previewWebsite(body.url));
    } else {
      const urls = body.chapterUrls;
      if (!Array.isArray(urls) || !urls.length || !urls.every((u) => typeof u === "string" && u.length <= 8192)) throw new HttpError(400, "请先选择要导入的章节。");
      const { document, alreadyImported, failures } = await importWebsite(options.dir, body.url, urls);
      const entryPage = document.pages.find((p) => p.url === new URL(body.url as string).href.split("#")[0])?.page;
      const annotations = await listAnnotations(options.dir, document.id);
      sendJson(res, alreadyImported ? 200 : 201, { document: {
        id: document.id, title: document.title, kind: "web", sourceUrl: document.sourceUrl,
        importedAt: document.importedAt, pageCount: document.pages.length, annotationCount: annotations.length
      }, entryPage, alreadyImported, failures });
    }
    return true;
  }
  if (req.method === "GET" && pathname === "/api/learn/library/map") {
    const items = await listDocuments(options.dir, true);
    sendJson(res, 200, { documents: items.map(({ id, title, kind, chapters }) => ({
      id, title, kind: kind ?? "pdf", ...(chapters ? { chapters } : {})
    })) });
    return true;
  }
  if (pathname === "/api/learn/library") {
    if (req.method === "GET") {
      try {
        sendJson(res, 200, { documents: await libraryDocuments(options.dir) });
      } catch {
        throw new HttpError(500, "资料库暂时无法读取。");
      }
      return true;
    }
    if (req.method === "POST") {
      const name = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("name") ?? "";
      try {
        const result = await uploadLibraryFile(options.dir, name, req);
        sendJson(res, result.alreadyImported ? 200 : 201, result);
      } catch (error) {
        req.resume();
        if (error instanceof LibraryError) throw new HttpError(error.status, error.message);
        throw new HttpError(500, "没有保存成功，请稍后重试。");
      }
      return true;
    }
  }
  if (req.method === "GET" && pathname === "/api/learn/review-queue") {
    sendJson(res, 200, reviewQueueForClient(buildReviewQueue(await loadGraph(options.dir))));
    return true;
  }
  if (req.method === "GET" && pathname === "/api/learn/sessions") {
    sendJson(res, 200, await listStudy(options.dir));
    return true;
  }
  if (req.method === "POST" && pathname === "/api/learn/sessions") {
    const request = parseStudyRequest(parseRecord(await readBody(req)));
    if (request.mode === "lesson" && request.topicId !== undefined) {
      res.setHeader("cache-control", "private, no-store");
      await requireLearningPeer(req, options.dir);
    }
    sendJson(res, 201, await startStudy(options.dir, request, studyOptions));
    return true;
  }
  const sessionMatch = /^\/api\/learn\/sessions\/([^/]+)$/.exec(pathname);
  if (req.method === "GET" && sessionMatch?.[1]) {
    await sendStudyView(res, 200, await readStudy(options.dir, decodeURIComponent(sessionMatch[1])), options.dir);
    return true;
  }
  const actionMatch = /^\/api\/learn\/sessions\/([^/]+)\/actions$/.exec(pathname);
  if (req.method === "POST" && actionMatch?.[1]) {
    const action = parseStudyAction(parseRecord(await readBody(req)));
    await sendStudyView(
      res,
      200,
      await actStudy(options.dir, decodeURIComponent(actionMatch[1]), action, studyOptions),
      options.dir,
    );
    return true;
  }
  if (req.method === "GET" && pathname === "/api/learn/graph") {
    const query = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("q") ?? "";
    sendJson(res, 200, await searchGraph(options.dir, query));
    return true;
  }
  if (req.method === "GET" && pathname === "/learn/source") {
    await redirectSource(req, res, options);
    return true;
  }
  return false;
}

async function postSideStatus(
  req: IncomingMessage,
  res: ServerResponse,
  options: StartReaderOptions,
  id: string,
): Promise<void> {
  const body = parseRecord(await readBody(req));
  const status = body.status;
  if (status !== "thinking" && status !== "mastered") throw new HttpError(400, "status must be thinking or mastered");
  try {
    sendJson(res, 200, await markSideStatus(options.dir, id, status));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("annotation not found:")) throw new HttpError(404, message);
    throw new HttpError(400, message);
  }
}

function parseRecord(raw: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
  if (!isRecord(value)) throw new HttpError(400, "invalid JSON");
  return value;
}

async function readJsonRecord(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new HttpError(415, "请提交 JSON 格式的数据。");
  }
  return parseRecord(await readBody(req));
}

function isBatchImportRequestItem(value: unknown): value is BatchImportRequestItem {
  if (!isRecord(value)) return false;
  const { url, kind, arxivId, title, summary, sourceUrl } = value;
  return typeof url === "string" && url.trim() !== "" &&
    (kind === "arxiv-pdf" || kind === "arxiv-html" || kind === "remote-pdf" || kind === "web-page") &&
    [arxivId, title, summary, sourceUrl].every((field) => field === undefined || typeof field === "string");
}

function parseBatchImportOptions(body: Record<string, unknown>) {
  const { topicId, stageTitle } = body;
  if (topicId !== undefined && (typeof topicId !== "string" || !/^[\w-]+$/.test(topicId))) {
    throw new BatchImportError(400, "无效的学习课题 ID。");
  }
  if (stageTitle !== undefined && typeof stageTitle !== "string") {
    throw new BatchImportError(400, "阶段名称必须是文本。");
  }
  if (body.newTopic === undefined) return { topicId, stageTitle };
  if (!isRecord(body.newTopic)) throw new BatchImportError(400, "新课题格式无效。");
  const { title, goal, terms } = body.newTopic;
  if (
    typeof title !== "string" ||
    (goal !== undefined && typeof goal !== "string") ||
    (terms !== undefined && (!Array.isArray(terms) || !terms.every((term) => typeof term === "string")))
  ) {
    throw new BatchImportError(400, "新课题格式无效。");
  }
  return { topicId, stageTitle, newTopic: { title, goal, terms } };
}

function parseHighlightBody(raw: string): HighlightBody {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new HttpError(400, "invalid JSON");
  }
  if (!isRecord(value)) throw new HttpError(400, "invalid JSON");
  if (!Object.hasOwn(value, "page")) throw new HttpError(400, "missing page");
  if (typeof value.page !== "number" || !Number.isInteger(value.page)) throw new HttpError(400, "invalid page");
  if (typeof value.quote !== "string") throw new HttpError(400, "missing quote");
  const note = Object.hasOwn(value, "note") ? value.note : "";
  const question = Object.hasOwn(value, "question") ? value.question : "";
  if (typeof note !== "string") throw new HttpError(400, "invalid note");
  if (typeof question !== "string") throw new HttpError(400, "invalid question");
  const botId = parseOptionalBotId(value.botId);
  const mode = parseModeOption(value.mode);
  return {
    page: value.page,
    quote: value.quote,
    note,
    question,
    ...(botId ? { botId } : {}),
    ...(mode ? { mode } : {}),
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer | string) => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += buffer.length;
      if (size > 1_000_000) {
        reject(new HttpError(400, "body too large"));
        req.destroy();
        return;
      }
      chunks.push(buffer);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function pathnameOf(req: IncomingMessage): string {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname.length > 1 && url.pathname.endsWith("/")) return url.pathname.slice(0, -1);
  return url.pathname;
}

function sendText(res: ServerResponse, status: number, body: string, contentType = "text/plain; charset=utf-8"): void {
  if (!res.hasHeader("cache-control")) res.setHeader("cache-control", "no-store");
  res.writeHead(status, { "content-type": contentType });
  res.end(body);
}

function sendFile(res: ServerResponse, file: string, contentType: string): void {
  res.writeHead(200, { "content-type": contentType, "cache-control": "no-store" });
  const stream = createReadStream(file);
  stream.on("error", () => {
    if (!res.headersSent) res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end();
  });
  stream.pipe(res);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  sendText(res, status, JSON.stringify(body), "application/json; charset=utf-8");
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
    // fetch keeps the socket open, so close() would wait out the idle timeout.
    server.closeAllConnections();
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

interface OpenedReader {
  document: ReadingDocument;
  page: number | null;
  quote: string;
  sessionId: string;
}

function documentIdFrom(req: IncomingMessage, fallback?: string): string {
  const requested = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("doc");
  if (requested === null) {
    if (fallback) return fallback;
    throw new HttpError(404, "请先从资料库选择一份资料。");
  }
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(requested)) throw new HttpError(400, "invalid document");
  return requested;
}

async function requestedDocument(req: IncomingMessage, options: StartReaderOptions): Promise<ReadingDocument> {
  const id = documentIdFrom(req, options.documentId);
  try {
    return await loadDocument(options.dir, id);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("document not found:")) {
      throw new HttpError(404, "资料库中没有这份资料。");
    }
    throw error;
  }
}

async function openReaderDocument(req: IncomingMessage, options: StartReaderOptions): Promise<OpenedReader> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const document = await requestedDocument(req, options);
  const pageRaw = url.searchParams.get("page");
  let page: number | null = null;
  if (pageRaw !== null && pageRaw !== "") {
    page = Number(pageRaw);
    if (!Number.isInteger(page) || page < 1) throw new HttpError(400, "invalid page");
  }
  const at = url.searchParams.get("at");
  let quote = "";
  if (at !== null && at !== "") {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(at)) throw new HttpError(400, "invalid annotation");
    const annotation = await getAnnotation(options.dir, at);
    if (annotation.documentId !== document.id) throw new HttpError(404, "annotation is not on this document");
    if (page !== null && annotation.page !== page) throw new HttpError(409, "annotation is not on this page");
    page = annotation.page;
    quote = annotation.quote;
  }
  const sessionId = url.searchParams.get("session") ?? "";
  if (sessionId && !/^[A-Za-z0-9_-]{1,80}$/.test(sessionId)) throw new HttpError(400, "invalid session");
  return { document, page, quote, sessionId };
}

function parseStudyRequest(body: Record<string, unknown>): StudyRequest {
  if (body.mode === "lesson") {
    if (typeof body.goal !== "string") throw new HttpError(400, "missing goal");
    const request: StudyRequest = { mode: "lesson", goal: body.goal };
    if (body.targetId !== undefined) {
      if (typeof body.targetId !== "string" || body.targetId.trim() === "") throw new HttpError(400, "invalid target");
      request.targetId = body.targetId.trim();
    }
    if (body.topicId !== undefined) {
      if (typeof body.topicId !== "string" || !/^[\w-]+$/.test(body.topicId)) throw new HttpError(400, "invalid topicId");
      request.topicId = body.topicId;
    }
    const origin = readOrigin(body.origin);
    if (origin) request.origin = origin;
    return request;
  }
  if (body.mode === "practice") {
    if (!Array.isArray(body.propositionIds) || body.propositionIds.some((id) => typeof id !== "string")) {
      throw new HttpError(400, "invalid propositionIds");
    }
    const request: StudyRequest = { mode: "practice", propositionIds: body.propositionIds };
    const origin = readOrigin(body.origin);
    if (origin) request.origin = origin;
    return request;
  }
  throw new HttpError(400, "invalid mode");
}

function readOrigin(value: unknown): StudyRequest["origin"] {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null) throw new HttpError(400, "invalid origin");
  const record = value as Record<string, unknown>;
  if (typeof record.documentId !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(record.documentId) || typeof record.page !== "number" || !Number.isSafeInteger(record.page) || record.page < 1) throw new HttpError(400, "invalid origin");
  const origin: NonNullable<StudyRequest["origin"]> = { documentId: record.documentId, page: record.page };
  if (record.annotationId !== undefined) {
    if (typeof record.annotationId !== "string") throw new HttpError(400, "invalid origin");
    origin.annotationId = record.annotationId;
  }
  return origin;
}

function parseStudyAction(body: Record<string, unknown>): StudyAction {
  const type = body.type;
  if (
    type !== "answer" &&
    type !== "hint" &&
    type !== "continue" &&
    type !== "revise" &&
    type !== "split-step" &&
    type !== "save-claims" &&
    type !== "next" &&
    type !== "abandon"
  ) {
    throw new HttpError(400, "invalid action");
  }
  if (typeof body.requestId !== "string" || typeof body.revision !== "number") throw new HttpError(400, "invalid action");
  const action: StudyAction = { requestId: body.requestId, revision: body.revision, type };
  if (body.promptId !== undefined) {
    if (typeof body.promptId !== "string") throw new HttpError(400, "invalid prompt");
    action.promptId = body.promptId;
  }
  if (body.answer !== undefined) {
    if (typeof body.answer !== "string") throw new HttpError(400, "invalid answer");
    action.answer = body.answer;
  }
  if (body.thinking !== undefined) {
    if (typeof body.thinking !== "string") throw new HttpError(400, "invalid thinking");
    action.thinking = body.thinking;
  }
  if (body.confidence !== undefined) {
    if (body.confidence !== "low" && body.confidence !== "medium" && body.confidence !== "high") {
      throw new HttpError(400, "invalid confidence");
    }
    action.confidence = body.confidence;
  }
  if (body.text !== undefined) {
    if (typeof body.text !== "string") throw new HttpError(400, "invalid text");
    action.text = body.text;
  }
  return action;
}

async function searchGraph(dir: string, query: string) {
  const graph = await loadGraph(dir);
  const needle = query.trim();
  const propositions = graph.propositions
    .filter((item) => item.text.includes(needle))
    .map((item) => isExampleProposition(graph.topic, item) ? { ...item, isExample: true } : item);
  const ids = new Set(propositions.map((item) => item.id));
  const dependencies = graph.dependencies.filter((edge) => ids.has(edge.prerequisiteId) || ids.has(edge.targetId));
  const reasoning = graph.reasoning.filter((step) => ids.has(step.propositionId));
  return { propositions, dependencies, reasoning };
}

async function sendStudyView(res: ServerResponse, status: number, view: Record<string, unknown>, dir: string): Promise<void> {
  if (view.kind === "problem" || view.kind === "practice-end" || !Array.isArray(view.sources)) {
    sendJson(res, status, view);
    return;
  }
  const sources = [];
  for (const source of view.sources) {
    if (typeof source !== "object" || source === null) continue;
    const record = source as Record<string, unknown>;
    const documentId = typeof record.documentId === "string" ? record.documentId : "";
    let title = "打不开";
    let openable = false;
    if (documentId) {
      try {
        if (CLIP_ID_PATTERN.test(documentId)) {
          const clip = await loadClip(dir, documentId);
          if (clip) {
            title = clip.title;
            openable = true;
          }
        } else {
          title = (await loadDocument(dir, documentId)).title;
          openable = true;
        }
      } catch {
        title = "打不开";
      }
    }
    sources.push({
      documentId,
      page: record.page,
      quote: record.quote,
      annotationId: record.annotationId,
      title,
      ...(typeof record.chapterTitle === "string" ? { chapterTitle: record.chapterTitle } : {}),
      openable,
    });
  }
  sendJson(res, status, { ...view, sources });
}

async function redirectSource(req: IncomingMessage, res: ServerResponse, options: StartReaderOptions): Promise<void> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const sessionId = url.searchParams.get("session") ?? "";
  const problem = url.searchParams.get("problem") ?? "";
  const annotationId = url.searchParams.get("annotation") ?? "";
  if (!sessionId || !problem || !annotationId) throw new HttpError(400, "missing source");
  const view = await readStudy(options.dir, sessionId);
  if (view.kind !== "practice-result" || view.promptId !== problem) throw new HttpError(409, "这题还不能读原文");
  const sources = Array.isArray(view.sources) ? view.sources : [];
  const source = sources.find((item) => item.annotationId === annotationId);
  if (!source) throw new HttpError(404, "没有这处原文");
  const location = CLIP_ID_PATTERN.test(source.documentId)
    ? `/learn?tab=library&clip=${encodeURIComponent(source.documentId)}&at=${encodeURIComponent(source.annotationId)}&session=${encodeURIComponent(sessionId)}`
    : `/?doc=${encodeURIComponent(source.documentId)}&page=${encodeURIComponent(String(source.page))}&at=${encodeURIComponent(source.annotationId)}&session=${encodeURIComponent(sessionId)}`;
  res.writeHead(303, { location, "cache-control": "no-store" });
  res.end();
}

function readerHtml(opened: OpenedReader): string {
  const document = opened.document;
  const back = opened.sessionId
    ? `<a class="back-session" href="/learn?session=${encodeURIComponent(opened.sessionId)}">回到会话</a>`
    : "";
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(document.title)}</title>
<link rel="icon" href="/brand.svg" type="image/svg+xml">
<link rel="stylesheet" href="/vendor/web/pdf_viewer.css">
<link rel="stylesheet" href="/markdown.css">
<link rel="stylesheet" href="/agent-home-bot.css">
<style>
${READER_CSS}
</style>
</head>
<body data-open-page="${opened.page ?? ""}" data-open-quote="${escapeHtml(opened.quote)}" data-session="${escapeHtml(opened.sessionId)}" data-doc-title="${escapeHtml(document.title)}">
<div class="layout">
  <div class="pages">
    <header class="reader-header">
      <div class="document-heading">
        <a href="/learn" class="reader-mark" aria-label="学习工作台" title="学习工作台">
          <img src="/brand.svg" alt="" width="42" height="42">
        </a>
        <div class="document-identity">
          <nav aria-label="面包屑"><a href="/learn">学习工作台</a><span>/</span><a href="/learn?tab=library">阅读资料</a></nav>
          <h1 title="${escapeHtml(document.title)}">${escapeHtml(document.title)}</h1>
        </div>
      </div>
      <div class="reader-links">${back}<button type="button" id="notes-toggle" aria-expanded="false" aria-controls="notes-panel">批注 <span id="notes-count">…</span></button></div>
    </header>
    <div class="toolbar" aria-label="阅读工具">
      <p class="selection-tip"><span aria-hidden="true">✎</span> 选中原文即可写批注或提问</p>
      <div class="reading-tools">
        <form id="page-form" class="page-nav">
          <button type="button" id="page-prev" aria-label="上一页" title="上一页" disabled>‹</button>
          <label for="page-input" class="sr-only">跳到页码</label>
          <input id="page-input" type="number" min="1" max="${document.pages.length}" value="${opened.page ?? 1}" inputmode="numeric" required>
          <span class="page-total">/ ${document.pages.length}</span>
          <button type="button" id="page-next" aria-label="下一页" title="下一页" disabled>›</button>
        </form>
        <div class="zoom-controls">
          <button type="button" id="zoom-out" aria-label="缩小" title="缩小">−</button>
          <button type="button" id="zoom-fit" title="适合窗口" aria-label="适合窗口">适宽</button>
          <button type="button" id="zoom-in" aria-label="放大" title="放大">＋</button>
        </div>
      </div>
    </div>
    <div class="pdf-stack">
      <div id="viewerContainer" tabindex="-1"><div id="viewer" class="pdfViewer"></div></div>
      <div id="viewer-status" role="status">正在打开原文…</div>
      <div id="tab-rail" aria-label="本页批注"></div>
    </div>
  </div>
  ${readerNotesHtml(document.id)}
</div>
<script src="/markdown.js"></script>
<script src="/agent-home-bot.js"></script>
<script type="module" src="/viewer.js"></script>
<script>
${READER_SCRIPT}
</script>
</body>
</html>
`;
}

const READER_CSS = `
:root {
  color-scheme: light;
  --ink: #282723;
  --forest: #9b462e;
  --muted: #69665e;
  --line: #d9d6cd;
  --cream: #faf9f6;
}
body { margin: 0; background: var(--cream); color: var(--ink); font: 15px/1.55 "DM Sans", -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif; }
a { color: var(--forest); }
button, input, textarea { font: inherit; }
button { color: var(--ink); background: #fff; border: 1px solid var(--line); border-radius: 3px; padding: .38rem .7rem; cursor: pointer; }
button:hover:not(:disabled) { background: #f1ede6; border-color: #aca497; }
button:disabled { opacity: .42; cursor: default; }
:where(a,button,textarea,input):focus-visible { outline: 3px solid var(--forest); outline-offset: 2px; }
[hidden], #composer:not(.open) { display: none !important; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.layout { display: grid; grid-template-columns: minmax(0,1fr); height: 100vh; height: 100dvh; overflow: hidden; }
.layout.chat-open { grid-template-columns: minmax(0,1fr) clamp(19rem,29vw,27rem); }
.pages { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
.reader-header { display: flex; justify-content: space-between; align-items: center; gap: 1rem; padding: .8rem clamp(.9rem,3vw,2.5rem); border-bottom: 1px solid var(--line); background: #fff; }
.document-heading, .reader-links, .reading-tools, .page-nav, .zoom-controls, .panel-head { display: flex; align-items: center; }
.document-heading { gap: .85rem; min-width: 0; }
.document-identity { min-width: 0; }
.reader-mark { display: grid; place-items: center; width: 2.25rem; height: 2.25rem; flex: none; }
.reader-mark img { display: block; width: 100%; height: 100%; }
.document-identity nav { display: flex; gap: .5rem; align-items: center; color: var(--muted); font-size: .73rem; font-weight: 550; }
.document-identity nav span { color: #a49f94; }
.document-identity nav a { text-decoration: none; color: inherit; }
.document-identity nav a:hover { text-decoration: underline; }
.document-heading h1 { margin: .08rem 0 0; font-size: clamp(1rem,2vw,1.3rem); font-weight: 650; line-height: 1.35; white-space: nowrap; text-overflow: ellipsis; overflow: hidden; }
.reader-links { gap: .75rem; flex: none; }
.back-session { font-size: .82rem; font-weight: 600; }
#notes-toggle { display: flex; align-items: center; gap: .55rem; font-size: .85rem; font-weight: 650; padding: .4rem .75rem; }
#notes-count { display: inline-block; border-radius: .3rem; min-width: 1.1rem; padding: 0 .14rem; background: #f1ede6; color: var(--forest); font: 600 .73rem/1.4rem system-ui,sans-serif; }
.toolbar { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: .4rem .8rem; padding: .46rem clamp(.75rem,3vw,2.5rem); border-bottom: 1px solid #d6dfd2; background: var(--cream); font-size: .83rem; }
.selection-tip { margin: 0; font-size: .8rem; color: var(--muted); }
.selection-tip span { margin-right: .2rem; color: var(--forest); font-size: 1.1rem; }
.reading-tools { gap: .65rem; }
.page-nav, .zoom-controls { margin: 0; gap: .25rem; }
.zoom-controls { border-left: 1px solid var(--line); padding-left: .65rem; }
.toolbar button { background: transparent; border-color: transparent; padding: 0 .35rem; min-width: 2rem; height: 2rem; font-size: 1.08rem; line-height: 1; }
.toolbar #zoom-fit { color: var(--muted); font-size: .78rem; }
#page-input { width: 2.65rem; height: 1.8rem; padding: 0 .2rem; appearance: textfield; border: 1px solid var(--line); border-radius: 5px; text-align: center; font: 600 .85rem system-ui,sans-serif; color: var(--ink); background: #fff; }
#page-input::-webkit-inner-spin-button { appearance: none; }
.page-total { font-variant-numeric: tabular-nums; color: var(--muted); }
.pdf-stack { position: relative; flex: 1; min-height: 0; background: #eae7e0; }
#viewerContainer { position: absolute; inset: 0; overflow: auto; scrollbar-color: #b5b0a5 #eae7e0; }
#viewer { padding: 1.1rem 0 .4rem; }
#viewer .page { border-image: none; border-color: transparent; box-shadow: 0 2px 10px #34302917; }
#viewer-status { position: absolute; z-index: 3; top: 1rem; left: 50%; transform: translateX(-50%); border-radius: 7px; padding: .5rem .85rem; color: var(--ink); background: #fff; box-shadow: 0 3px 12px #203e2420; }
#viewer-status:empty { display: none; }
#tab-rail { position: absolute; pointer-events: none; top: 1rem; right: .65rem; bottom: 1rem; display: flex; flex-direction: column; align-items: end; gap: .4rem; max-width: 7rem; overflow-y: auto; z-index: 2; }
button.margin-tab { pointer-events: auto; overflow: hidden; max-width: 100%; flex: none; text-overflow: ellipsis; white-space: nowrap; background: #f5f3d8; border-color: #d9d8b8; padding: .28rem .42rem; color: #485739; font-size: .73rem; box-shadow: 0 2px 5px #25472a12; }
button.margin-tab[aria-pressed="true"] { background: #f2e4dc; border-color: #b7775f; }
aside { overflow: auto; min-width: 0; box-sizing: border-box; border-left: 1px solid var(--line); padding: 1.1rem 1.3rem 2rem; background: #fff; }
.panel-head { justify-content: space-between; gap: .5rem; margin-bottom: 1.2rem; }
.panel-head h2 { margin: 0; font-size: 1.13rem; font-weight: 650; }
#tab-close { width: 2rem; height: 2rem; padding: 0; color: var(--muted); font-size: 1.2rem; line-height: 1; }
#picked, #detail-quote { white-space: pre-wrap; overflow-wrap: anywhere; margin: .6rem 0 1rem; background: var(--cream); border-left: 3px solid #b7775f; padding: .7rem .85rem; color: var(--ink); }
aside label { display: block; margin: .75rem 0 .35rem; font-weight: 600; font-size: .83rem; }
textarea { width: 100%; box-sizing: border-box; border: 1px solid var(--line); border-radius: 7px; color: var(--ink); background: #fff; padding: .52rem .65rem; resize: vertical; }
textarea::placeholder { color: #766f67; }
.actions { display: flex; flex-wrap: wrap; gap: .4rem; margin: .7rem 0; }
.actions button { font-size: .82rem; }
#save, #follow-ask, #promote { color: #fff; background: var(--forest); border-color: transparent; }
#save:hover, #follow-ask:hover, #promote:hover { background: #803a26; }
#status { margin: .65rem 0; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--muted); }
#status:empty { display: none; }
#selection-toolbar { position: fixed; z-index: 7; display: flex; flex-wrap: wrap; gap: .1rem; max-width: calc(100vw - 1rem); box-sizing: border-box; padding: .25rem; background: #292823; border-radius: 8px; box-shadow: 0 4px 14px #18322835; }
#selection-toolbar button { color: #fff; background: transparent; border: 0; font-size: .78rem; }
#selection-toolbar button:hover { background: #4c4942; }
#detail { overflow-wrap: anywhere; }
#detail-badge { display: inline-flex; margin: 0; padding: .18rem .5rem; font-size: .75rem; color: var(--forest); border-radius: 5px; background: #f1ede6; }
#detail-note, #detail-pin, #detail-turns p.turn-question { white-space: pre-wrap; }
#detail-note, #detail-pin { margin: .55rem 0; padding: .55rem .65rem; background: #f8f7eb; border-radius: 6px; }
#detail-turns p.turn-question { color: var(--forest); font-weight: 600; margin: .85rem 0 .3rem; }
#detail-turns p.turn-question:first-child { margin-top: .35rem; }
#detail-turns .turn-answer { margin: 0 0 .75rem; }
#notes-index p { color: var(--muted); }
#notes-index .note-row { display: flex; align-items: stretch; gap: .35rem; margin: .5rem 0; }
#notes-index .note-row button.note-open { display: block; text-align: left; flex: 1; min-width: 0; margin: 0; padding: .65rem; }
#notes-index .note-row button.note-delete { flex: none; margin: 0; padding: 0 .55rem; color: var(--muted); font-size: .78rem; }
#notes-index .note-row button.note-delete:hover { color: #9b2c1f; border-color: #d9a8a0; background: #fdf3f1; }
button.danger-action { color: #8c2d1f; border-color: #e4c0b9; }
button.danger-action:hover:not(:disabled) { background: #fdf3f1; border-color: #c9867a; color: #7a1f13; }
#notes-index small { display: block; color: var(--muted); margin-bottom: .2rem; }
#notes-index strong { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; font-weight: 550; overflow-wrap: anywhere; }
#also { display: flex; flex-wrap: wrap; align-items: center; gap: .55rem; margin-top: .65rem; }
#also a { font-weight: 650; }
@media (max-width: 760px) {
  .layout.chat-open { grid-template-columns: minmax(0,1fr); }
  .layout.chat-open aside { position: fixed; z-index: 5; inset: auto 0 0; max-height: 67vh; max-height: 67dvh; padding-bottom: max(1rem,env(safe-area-inset-bottom)); border: 1px solid var(--line); border-radius: 14px 14px 0 0; box-shadow: 0 -8px 32px #16332126; }
  .reader-header { gap: .5rem; }
  .document-heading { gap: .5rem; }
  .reader-links { gap: .45rem; }
  .reader-mark { width: 2.1rem; height: 2.1rem; }
  #tab-rail { max-width: 4rem; right: .35rem; }
  #viewer { padding-top: .6rem; }
}
@media (max-width: 560px) {
  .toolbar { justify-content: center; }
  .selection-tip { display: none; }
  .reader-mark { display: none; }
  .reader-links { flex-wrap: wrap; justify-content: end; }
}
`;

const READER_SCRIPT = `
var composer = document.getElementById("composer");
var picked = document.getElementById("picked");
var note = document.getElementById("note");
var question = document.getElementById("question");
var statusLine = document.getElementById("status");
var detail = document.getElementById("detail");
var saveButton = document.getElementById("save");
var askButton = document.getElementById("ask");
var followUp = document.getElementById("follow-up");
var layout = document.querySelector(".layout");
var aside = document.querySelector("aside");
window.__documentId = aside ? aside.getAttribute("data-document-id") : "";
var openPage = Number(document.body.getAttribute("data-open-page"));
var openQuote = document.body.getAttribute("data-open-quote") || "";
if (Number.isInteger(openPage) && openPage >= 1) {
  window.__openAt = { page: openPage, quote: openQuote };
  window.__pdfPage = openPage;
}
var notesToggle = document.getElementById("notes-toggle");
var notesIndex = document.getElementById("notes-index");
var panelTitle = document.getElementById("panel-title");
var notesCount = document.getElementById("notes-count");
var rail = document.getElementById("tab-rail");
var saving = false;
var items = [];
var openId = null;
var draftId = "";
var draftKey = "";
var botBar = window.AgentHomeBot && aside
  ? window.AgentHomeBot.mountReaderBar(aside, {
      documentId: window.__documentId || "",
      documentTitle: document.body.getAttribute("data-doc-title") || document.title || "",
    })
  : null;

function setStatus(message, retryFn) {
  statusLine.replaceChildren();
  if (!message) return;
  statusLine.append(document.createTextNode(String(message)));
  if (typeof retryFn === "function") {
    statusLine.append(document.createElement("br"));
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "ah-retry-local";
    btn.textContent = "临时改用本地模型重试";
    btn.addEventListener("click", function () {
      if (botBar) botBar.setLocalMode(true);
      retryFn();
    });
    statusLine.append(btn);
  }
}

function createStreamCard(questionLabel) {
  var turns = document.getElementById("detail-turns");
  var wrap = document.createElement("div");
  wrap.className = "ah-turn-streaming";
  if (questionLabel) {
    var qEl = document.createElement("p");
    qEl.className = "turn-question";
    qEl.textContent = questionLabel;
    wrap.append(qEl);
  }
  var metaEl = document.createElement("span");
  metaEl.className = "ah-turn-meta";
  metaEl.hidden = true;
  var stEl = document.createElement("p");
  stEl.className = "ah-stream-status";
  stEl.textContent = (botBar ? botBar.getActiveLabel() : "助手") + " 正在思考…";
  var bodyEl = document.createElement("div");
  bodyEl.className = "turn-answer md-body md-compact";
  wrap.append(metaEl, stEl, bodyEl);
  turns.append(wrap);
  aside.scrollTop = aside.scrollHeight;
  return {
    setMeta: function (meta) {
      if (meta && meta.botName) {
        metaEl.textContent = meta.botName;
        metaEl.hidden = false;
      }
    },
    setStatusText: function (text) {
      stEl.textContent = text || "";
      stEl.hidden = !text;
    },
    setMarkdown: function (fullText) {
      stEl.hidden = true;
      if (window.LearnMarkdown && typeof window.LearnMarkdown.renderInto === "function") {
        window.LearnMarkdown.renderInto(bodyEl, fullText, { compact: true, idPrefix: "side-stream-" });
      } else {
        bodyEl.textContent = fullText;
      }
      aside.scrollTop = aside.scrollHeight;
    },
    reset: function () {
      bodyEl.replaceChildren();
    },
    remove: function () {
      wrap.remove();
    },
  };
}

function badge(item) {
  if (item.status === "mastered") return "已掌握";
  if (item.status === "distilled") return "已凝练";
  return "思考中";
}

function findItem(id) {
  for (var index = 0; index < items.length; index += 1) {
    if (items[index].id === id) return items[index];
  }
  return null;
}

function fullLabel(item) {
  if (item.pinnedNote) return String(item.pinnedNote);
  return String(item.quote || "");
}

function shortLabel(item) {
  if (item.pinnedNote) return String(item.pinnedNote);
  return String(item.quote || "").slice(0, 12);
}

function tabPrefix(item) {
  if (item.status === "distilled") return "◆ ";
  if (item.status === "mastered") return "✓";
  return "";
}

function currentPage() {
  var page = Number(window.__pdfPage);
  if (!Number.isInteger(page) || page < 1) return 1;
  return page;
}

function renderRail() {
  var page = currentPage();
  rail.replaceChildren();
  for (var index = 0; index < items.length; index += 1) {
    var item = items[index];
    if (item.page !== page) continue;
    var button = document.createElement("button");
    button.type = "button";
    button.className = "margin-tab";
    button.setAttribute("data-id", item.id);
    var label = shortLabel(item);
    var prefix = tabPrefix(item);
    button.textContent = prefix ? prefix + label : label;
    button.title = fullLabel(item);
    button.setAttribute("aria-pressed", item.id === openId && !aside.hidden ? "true" : "false");
    rail.append(button);
  }
}

function locationName(page) { return window.__chapterLabels?.[page] || ("第 " + String(page) + " 页"); }

function renderIndex() {
  notesIndex.replaceChildren();
  if (!items.length) {
    var help = document.createElement("p");
    help.textContent = "这里会收集整份资料的批注。选中一段原文，再点「写批注」保存第一条。";
    notesIndex.append(help);
  }
  var sorted = items.slice().sort(function (a, b) { return a.page - b.page; });
  for (var item of sorted) {
    var wrap = document.createElement("div");
    wrap.className = "note-row";
    var row = document.createElement("button");
    row.type = "button";
    row.className = "note-open";
    row.setAttribute("data-id", item.id);
    var meta = document.createElement("small");
    meta.textContent = locationName(item.page) + " · " + badge(item);
    var text = document.createElement("strong");
    text.textContent = item.note || fullLabel(item);
    row.append(meta, text);
    var del = document.createElement("button");
    del.type = "button";
    del.className = "note-delete";
    del.setAttribute("data-delete-id", item.id);
    del.setAttribute("aria-label", "删除批注");
    del.title = "删除这条批注";
    del.textContent = "删除";
    wrap.append(row, del);
    notesIndex.append(wrap);
  }
}

function showConversation() {
  aside.hidden = false;
  notesToggle.setAttribute("aria-expanded", "true");
  layout.classList.add("chat-open");
  renderRail();
}

function hideConversation() {
  aside.hidden = true;
  notesToggle.setAttribute("aria-expanded", "false");
  layout.classList.remove("chat-open");
  openId = null;
  detail.hidden = true;
  document.getElementById("also").replaceChildren();
  renderRail();
}

function renderDetail(item) {
  openId = item.id;
  notesIndex.hidden = true;
  panelTitle.textContent = locationName(item.page) + "的批注";
  detail.hidden = false;
  document.getElementById("also").replaceChildren();
  document.getElementById("detail-badge").textContent = badge(item);
  document.getElementById("detail-quote").textContent = item.quote;
  var savedNote = document.getElementById("detail-note");
  savedNote.textContent = item.note;
  savedNote.hidden = !item.note;
  var pin = document.getElementById("detail-pin");
  pin.hidden = !item.pinnedNote;
  pin.textContent = item.pinnedNote || "";
  var turns = document.getElementById("detail-turns");
  turns.replaceChildren();
  var thread = Array.isArray(item.turns) ? item.turns : [];
  for (var index = 0; index < thread.length; index += 1) {
    var turn = thread[index];
    var questionLine = document.createElement("p");
    questionLine.className = "turn-question";
    questionLine.textContent = turn.question;
    var answerBox = document.createElement("div");
    answerBox.className = "turn-answer md-body md-compact";
    if (window.LearnMarkdown && typeof window.LearnMarkdown.renderInto === "function") {
      window.LearnMarkdown.renderInto(answerBox, turn.answer, { compact: true, idPrefix: "side-h-" + String(index) + "-" });
    } else {
      var answerLine = document.createElement("p");
      answerLine.textContent = turn.answer;
      answerBox.append(answerLine);
    }
    turns.append(questionLine);
    if (turn.botName) {
      var botTag = document.createElement("span");
      botTag.className = "ah-turn-meta";
      botTag.textContent = turn.botName;
      turns.append(botTag);
    }
    turns.append(answerBox);
  }
  document.getElementById("mark-mastered").textContent = item.status === "mastered" ? "重新打开" : "标记已掌握";
}

function openThread(item) {
  statusLine.textContent = "";
  composer.classList.remove("open");
  showConversation();
  renderDetail(item);
  renderRail();
}

async function refresh() {
  var response = await fetch("/api/highlights?doc=" + encodeURIComponent(window.__documentId || ""));
  if (!response.ok) {
    statusLine.textContent = await response.text();
    return;
  }
  var next = await response.json();
  items = Array.isArray(next) ? next : [];
  notesCount.textContent = String(items.length);
  if (!notesIndex.hidden) renderIndex();
  renderRail();
  if (!openId && window.__openAnnotationId) {
    var initial = findItem(window.__openAnnotationId);
    window.__openAnnotationId = null;
    if (initial) openThread(initial);
  }
  if (!openId) return;
  var current = findItem(openId);
  if (current) renderDetail(current);
  else hideConversation();
}

function pendingKey(pending) {
  return String(pending.page) + "\\n" + pending.quote;
}

async function ensureDraft(pending) {
  var key = pendingKey(pending);
  if (draftId && draftKey === key) return draftId;
  var response = await fetch("/api/highlights?doc=" + encodeURIComponent(window.__documentId || ""), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ page: pending.page, quote: pending.quote, note: note.value, question: "" }),
  });
  var text = await response.text();
  if (!response.ok) throw new Error(text);
  var payload = JSON.parse(text);
  draftId = payload.annotation.id;
  draftKey = key;
  return draftId;
}

async function postSkill(id, skill, asked, extraOpts) {
  var reqBody = Object.assign({ skill: skill, question: asked || "" }, botBar ? botBar.getRequestOptions() : {}, extraOpts || {});
  var url = "/api/sidechats/" + encodeURIComponent(id) + "/skill";
  var labelMap = { analogy: "通俗类比", example: "举个例子", principle: "深挖原理" };
  var qLabel = skill === "ask" ? (asked || "").trim() : (labelMap[skill] || "");
  if (skill !== "distill" && window.AgentHomeBot && typeof window.AgentHomeBot.postStream === "function") {
    var streamCard = !detail.hidden && openId === id ? createStreamCard(qLabel) : null;
    var lastError = null;
    var payload = await window.AgentHomeBot.postStream(url, reqBody, {
      onMeta: function (meta) {
        if (streamCard) streamCard.setMeta(meta);
        if (meta && meta.botName) setStatus("正在由「" + meta.botName + "」回答…");
      },
      onStatus: function (ev) {
        if (streamCard) streamCard.setStatusText(ev && ev.message ? ev.message : "");
        if (ev && ev.message) setStatus(ev.message);
      },
      onDelta: function (ev) {
        if (streamCard && ev && typeof ev.fullText === "string") streamCard.setMarkdown(ev.fullText);
      },
      onReset: function () {
        if (streamCard) streamCard.reset();
      },
      onError: function (ev) {
        lastError = ev;
      },
    });
    if (streamCard) streamCard.remove();
    var result = lastError || payload;
    if (result && result.annotation) openId = result.annotation.id;
    if (result && result.error) {
      setStatus(
        result.error,
        result.agentHomeOffline ? function () { runOpenSkill(skill, asked, { mode: "local" }); } : null,
      );
    } else {
      setStatus("");
    }
    return;
  }
  var response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(reqBody),
  });
  var text = await response.text();
  var payload = null;
  try { payload = JSON.parse(text); } catch (error) { payload = null; }
  if (!response.ok) throw new Error(text);
  if (payload && payload.error) {
    setStatus(
      payload.error,
      payload.agentHomeOffline ? function () { runOpenSkill(skill, asked, { mode: "local" }); } : null,
    );
  } else {
    setStatus("");
  }
  if (payload && payload.annotation) openId = payload.annotation.id;
}

async function save(withQuestion) {
  var pending = window.__pendingHighlight;
  if (!pending || saving) return;
  saving = true;
  saveButton.disabled = true;
  askButton.disabled = true;
  var askedText = withQuestion ? question.value : "";
  var asked = withQuestion && askedText.trim().length > 0;
  setStatus(asked ? (botBar ? botBar.getActiveLabel() : "助手") + " 正在结合原文回答…" : "正在保存…");
  try {
    var reqBody = Object.assign(
      {
        page: pending.page,
        quote: pending.quote,
        note: note.value,
        question: askedText,
      },
      botBar ? botBar.getRequestOptions() : {},
    );
    var url = "/api/highlights?doc=" + encodeURIComponent(window.__documentId || "");
    var payload = null;
    var streamCard = null;
    if (asked && window.AgentHomeBot && typeof window.AgentHomeBot.postStream === "function") {
      var errEv = null;
      payload = await window.AgentHomeBot.postStream(url, reqBody, {
        onAnnotation: function (ev) {
          if (ev && ev.annotation) {
            note.value = "";
            question.value = "";
            window.__pendingHighlight = null;
            draftId = "";
            draftKey = "";
            composer.classList.remove("open");
            picked.textContent = "";
            if (window.__hideSelectionToolbar) window.__hideSelectionToolbar();
            openId = ev.annotation.id;
            items.push(ev.annotation);
            showConversation();
            renderDetail(ev.annotation);
            streamCard = createStreamCard(askedText.trim());
          }
        },
        onMeta: function (meta) {
          if (streamCard) streamCard.setMeta(meta);
          if (meta && meta.botName) setStatus("正在由「" + meta.botName + "」回答…");
        },
        onStatus: function (ev) {
          if (streamCard) streamCard.setStatusText(ev && ev.message ? ev.message : "");
          if (ev && ev.message) setStatus(ev.message);
        },
        onDelta: function (ev) {
          if (streamCard && ev && typeof ev.fullText === "string") streamCard.setMarkdown(ev.fullText);
        },
        onReset: function () {
          if (streamCard) streamCard.reset();
        },
        onError: function (ev) {
          errEv = ev;
        },
      });
      if (streamCard) streamCard.remove();
      payload = errEv || payload;
    } else {
      var response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(reqBody),
      });
      if (!response.ok) {
        setStatus(await response.text());
        return;
      }
      payload = await response.json();
    }
    note.value = "";
    question.value = "";
    window.__pendingHighlight = null;
    draftId = "";
    draftKey = "";
    composer.classList.remove("open");
    picked.textContent = "";
    if (window.__hideSelectionToolbar) window.__hideSelectionToolbar();
    if (payload && payload.annotation) {
      openId = payload.annotation.id;
      showConversation();
    }
    await refresh();
    if (payload && payload.error) {
      var retryId = payload.annotation ? payload.annotation.id : openId;
      setStatus(
        payload.error,
        payload.agentHomeOffline && retryId
          ? function () { openId = retryId; runOpenSkill("ask", askedText, { mode: "local" }); }
          : null,
      );
    } else if (withQuestion && !asked) setStatus("没有写问题，只保存了批注。");
    else setStatus(asked ? "" : "批注已保存。");
  } catch (error) {
    setStatus(error && error.message ? error.message : String(error));
  } finally {
    saving = false;
    saveButton.disabled = false;
    askButton.disabled = false;
  }
}

async function runPendingSkill(skill) {
  var pending = window.__pendingHighlight;
  if (!pending || saving) return;
  saving = true;
  try {
    var id = await ensureDraft(pending);
    note.value = "";
    window.__pendingHighlight = null;
    draftId = "";
    draftKey = "";
    composer.classList.remove("open");
    picked.textContent = "";
    if (window.__hideSelectionToolbar) window.__hideSelectionToolbar();
    openId = id;
    showConversation();
    await refresh();
    await postSkill(id, skill, "");
    await refresh();
  } catch (error) {
    setStatus(error && error.message ? error.message : String(error));
  } finally {
    saving = false;
  }
}

async function runOpenSkill(skill, asked, extraOpts) {
  if (!openId || saving) return;
  saving = true;
  try {
    setStatus((botBar ? botBar.getActiveLabel() : "助手") + " 正在结合原文回答…");
    await postSkill(openId, skill, asked, extraOpts);
    followUp.value = "";
    await refresh();
  } catch (error) {
    setStatus(error && error.message ? error.message : String(error));
  } finally {
    saving = false;
  }
}

saveButton.addEventListener("click", function () { save(false); });
askButton.addEventListener("click", function () { save(true); });
document.getElementById("selection-toolbar").addEventListener("click", function (event) {
  var button = event.target.closest("button");
  if (!button) return;
  var skill = button.getAttribute("data-skill");
  openId = null;
  detail.hidden = true;
  notesIndex.hidden = true;
  panelTitle.textContent = "新批注";
  composer.classList.add("open");
  statusLine.textContent = "";
  showConversation();
  if (window.__hideSelectionToolbar) window.__hideSelectionToolbar();
  if (skill === "ask" || skill === "note") {
    (skill === "ask" ? question : note).focus();
    return;
  }
  statusLine.textContent = "正在结合原文回答…";
  runPendingSkill(skill);
});
rail.addEventListener("click", function (event) {
  var target = event.target;
  if (!target || !target.closest) return;
  var button = target.closest(".margin-tab");
  if (!button) return;
  var id = button.getAttribute("data-id");
  if (id === openId && !aside.hidden) {
    hideConversation();
    return;
  }
  var item = findItem(id);
  if (item) openThread(item);
});
document.getElementById("tab-close").addEventListener("click", function () {
  hideConversation();
});
detail.addEventListener("click", function (event) {
  var button = event.target.closest("[data-skill]");
  if (!button || !detail.contains(button)) return;
  runOpenSkill(button.getAttribute("data-skill"), "");
});
document.getElementById("follow-ask").addEventListener("click", function () {
  runOpenSkill("ask", followUp.value);
});
document.getElementById("mark-mastered").addEventListener("click", async function () {
  if (!openId || saving) return;
  var current = null;
  for (var index = 0; index < items.length; index += 1) {
    if (items[index].id === openId) current = items[index];
  }
  var next = current && current.status === "mastered" ? "thinking" : "mastered";
  var response = await fetch("/api/sidechats/" + encodeURIComponent(openId) + "/status", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: next }),
  });
  if (!response.ok) {
    statusLine.textContent = await response.text();
    return;
  }
  await refresh();
});
document.getElementById("locate").addEventListener("click", function () {
  var current = findItem(openId);
  if (current && window.__locateQuote) window.__locateQuote(current.page, current.quote, current.id);
});
async function removeAnnotation(id) {
  if (!id || saving) return;
  if (!window.confirm("确定删除这条批注及其问答记录吗？")) return;
  saving = true;
  try {
    var response = await fetch("/api/sidechats/" + encodeURIComponent(id), { method: "DELETE" });
    if (!response.ok) {
      setStatus(await response.text());
      return;
    }
    if (openId === id) {
      openId = null;
      detail.hidden = true;
      document.getElementById("also").replaceChildren();
      notesIndex.hidden = false;
      panelTitle.textContent = "全部批注";
    }
    if (window.LearnReaderHighlights && typeof window.LearnReaderHighlights.clearMarks === "function") {
      window.LearnReaderHighlights.clearMarks(document);
    }
    await refresh();
    setStatus("批注已删除。");
  } catch (error) {
    setStatus(error && error.message ? error.message : String(error));
  } finally {
    saving = false;
  }
}
var deleteBtn = document.getElementById("delete-annotation");
if (deleteBtn) {
  deleteBtn.addEventListener("click", function () {
    removeAnnotation(openId);
  });
}
document.getElementById("promote").addEventListener("click", async function () {
  if (!openId || saving) return;
  saving = true;
  try {
    var response = await fetch("/api/sidechats/" + encodeURIComponent(openId) + "/proposition", { method: "POST" });
    var text = await response.text();
    var payload = null;
    try { payload = JSON.parse(text); } catch (error) { payload = null; }
    if (!response.ok) {
      statusLine.textContent = text;
      return;
    }
    statusLine.textContent = "已收成命题";
    var current = findItem(openId);
    renderAlso(payload && payload.proposition, current ? current.page : 0);
  } catch (error) {
    statusLine.textContent = error && error.message ? error.message : String(error);
  } finally {
    saving = false;
  }
});
notesToggle.addEventListener("click", function () {
  if (!aside.hidden && !notesIndex.hidden) {
    hideConversation();
    return;
  }
  openId = null;
  detail.hidden = true;
  composer.classList.remove("open");
  notesIndex.hidden = false;
  panelTitle.textContent = "全部批注";
  statusLine.textContent = "";
  renderIndex();
  showConversation();
});
notesIndex.addEventListener("click", function (event) {
  var del = event.target.closest("button[data-delete-id]");
  if (del) {
    event.stopPropagation();
    removeAnnotation(del.getAttribute("data-delete-id"));
    return;
  }
  var row = event.target.closest("button[data-id]");
  if (!row) return;
  var item = findItem(row.getAttribute("data-id"));
  if (!item) return;
  if (typeof window.__locateQuote === "function") window.__locateQuote(item.page, item.quote, item.id);
  openThread(item);
});
document.addEventListener("keydown", function (event) {
  if (event.key !== "Escape") return;
  if (window.__hideSelectionToolbar) window.__hideSelectionToolbar();
  if (!aside.hidden) {
    hideConversation();
    notesToggle.focus();
  }
});

function renderAlso(proposition, herePage) {
  var box = document.getElementById("also");
  box.replaceChildren();
  if (!proposition || !Array.isArray(proposition.sources)) return;
  var docId = aside.getAttribute("data-document-id");
  for (var index = 0; index < proposition.sources.length; index += 1) {
    appendSource(box, proposition.sources[index], docId, herePage);
  }
  if (typeof proposition.id === "string" && proposition.id) {
    var learn = document.createElement("a");
    learn.href = "/learn?doc=" + encodeURIComponent(docId || "") + "&page=" + encodeURIComponent(String(herePage || 1)) + "&target=" + encodeURIComponent(proposition.id);
    learn.textContent = "从这条开始学";
    box.append(learn);
  }
}

function appendSource(box, source, docId, herePage) {
  if (!source || typeof source !== "object") return;
  var sourceDoc = typeof source.documentId === "string" ? source.documentId : "";
  var page = Number(source.page);
  if (!Number.isInteger(page) || page < 1) return;
  if (sourceDoc && sourceDoc !== docId) {
    var other = document.createElement("a");
    if (sourceDoc.indexOf("clip-") === 0) {
      var clipArgs = new URLSearchParams({ tab: "library", clip: sourceDoc });
      if (source.annotationId) clipArgs.set("at", source.annotationId);
      if (document.body.dataset.session) clipArgs.set("session", document.body.dataset.session);
      other.href = "/learn?" + clipArgs.toString();
      other.textContent = source.chapterTitle || "查看剪藏原文";
    } else {
      var args = new URLSearchParams({ doc: sourceDoc, page: String(page) });
      if (source.annotationId) args.set("at", source.annotationId);
      if (document.body.dataset.session) args.set("session", document.body.dataset.session);
      other.href = "/?" + args.toString();
      other.textContent = source.chapterTitle || ("查看另一份资料的第 " + String(page) + " 页");
    }
    box.append(other);
    return;
  }
  if (sourceDoc === docId && page !== herePage) {
    var quote = typeof source.quote === "string" ? source.quote : "";
    var button = document.createElement("button");
    button.type = "button";
    button.textContent = "也在" + locationName(page);
    button.addEventListener("click", function () {
      if (window.__locateQuote) window.__locateQuote(page, quote, source.annotationId);
    });
    box.append(button);
  }
}

window.__onPdfPage = function (page) {
  var next = Number(page);
  window.__pdfPage = Number.isInteger(next) && next >= 1 ? next : 1;
  renderRail();
};
if (typeof window.__pdfPage !== "number" || !Number.isInteger(window.__pdfPage) || window.__pdfPage < 1) window.__pdfPage = 1;
renderRail();
refresh();
`;
