import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { extractFocusedContext } from "./agent-home.ts";
import { startReader } from "./server.ts";
import type { MarkdownReadingDocument } from "./types.ts";

interface MockBot {
  id: string;
  name: string;
  title: string;
  description: string;
  canonicalSessionId: string;
  hidden: boolean;
}

interface ReceivedChat {
  botId: string;
  message: string;
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function parseSseText(raw: string): Array<{ event: string; data: unknown }> {
  const events: Array<{ event: string; data: unknown }> = [];
  for (const block of raw.replace(/\r\n/g, "\n").split("\n\n")) {
    if (!block.trim()) continue;
    let event = "message";
    const lines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) lines.push(line.slice(5).trimStart());
    }
    if (lines.length) events.push({ event, data: JSON.parse(lines.join("\n")) });
  }
  return events;
}

async function startMockAgentHome() {
  const bots: MockBot[] = [
    {
      id: "existing-arch-bot",
      name: "已有架构 Bot",
      title: "系统架构顾问",
      description: "已有 Bot 复用测试",
      canonicalSessionId: "sess-existing-arch",
      hidden: false,
    },
  ];
  const createdNames: string[] = [];
  const chats: ReceivedChat[] = [];
  const permissions: Array<{ sessionId: string; mode: string; confirmBypass: boolean }> = [];
  const sessionPatches: Array<{ sessionId: string; metadata: Record<string, unknown> }> = [];
  const cancelledSessions: string[] = [];
  let forceWaitingApprovalBotId = "";
  let seq = 1;

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/api/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/bots") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ bots }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/bots") {
      const body = await readJson(req);
      const name = String(body.name ?? "").trim();
      if (bots.some((b) => b.name === name)) {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `Bot name already exists: ${name}` }));
        return;
      }
      const id = `bot-mock-${String(seq++)}`;
      const bot: MockBot = {
        id,
        name,
        title: String(body.title ?? name),
        description: String(body.description ?? ""),
        canonicalSessionId: `sess-${id}`,
        hidden: false,
      };
      bots.push(bot);
      createdNames.push(name);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ bot }));
      return;
    }
    const permMatch = /^\/api\/sessions\/([^/]+)\/permission$/.exec(url.pathname);
    if (req.method === "POST" && permMatch?.[1]) {
      const body = await readJson(req);
      permissions.push({
        sessionId: decodeURIComponent(permMatch[1]),
        mode: String(body.mode ?? ""),
        confirmBypass: body.confirmBypass === true,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    const cancelMatch = /^\/api\/sessions\/([^/]+)\/cancel$/.exec(url.pathname);
    if (req.method === "POST" && cancelMatch?.[1]) {
      cancelledSessions.push(decodeURIComponent(cancelMatch[1]));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    const sessMatch = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname);
    if (sessMatch?.[1]) {
      const sid = decodeURIComponent(sessMatch[1]);
      if (req.method === "PATCH") {
        const body = await readJson(req);
        sessionPatches.push({ sessionId: sid, metadata: (body.metadata as Record<string, unknown>) ?? {} });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            session: {
              id: sid,
              status: sid === "sess-existing-arch" ? "waiting_approval" : "idle",
            },
          }),
        );
        return;
      }
    }
    if (req.method === "POST" && url.pathname === "/api/chat/stream") {
      const body = await readJson(req);
      const botId = String(body.botId ?? "");
      const message = String(body.message ?? "");
      const bot = bots.find((b) => b.id === botId);
      if (!bot) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `Bot not found: ${botId}` }));
        return;
      }
      chats.push({ botId, message });
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      const send = (event: string, data: unknown) => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      send("ready", { ok: true });
      send("session", { session: { id: bot.canonicalSessionId, status: "running" } });
      if (forceWaitingApprovalBotId === botId) {
        send("model", { type: "text_delta", text: "检索工具还没挂上，先找一下…" });
        send("result", {
          session: { id: bot.canonicalSessionId, status: "waiting_approval" },
          latestAssistant: "检索工具还没挂上，先找一下…",
        });
        res.end();
        return;
      }
      send("model", { type: "reasoning_delta", text: "思考中" });
      send("model", { type: "tool_call_start", toolCallId: "tc-1", name: "memory_search" });
      send("model", { type: "text_delta", text: `[${bot.name}] 第一段，` });
      send("model", { type: "text_delta", text: "第二段回答。" });
      send("result", {
        session: { id: bot.canonicalSessionId, status: "idle" },
        latestAssistant: `[${bot.name}] 第一段，第二段回答。`,
      });
      res.end();
      return;
    }
    res.writeHead(404).end("not found");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return {
    url: `http://127.0.0.1:${String(addr.port)}`,
    bots,
    createdNames,
    chats,
    permissions,
    sessionPatches,
    cancelledSessions,
    setForceWaitingApprovalBotId: (id: string) => {
      forceWaitingApprovalBotId = id;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// 1. Test focused context extraction on large Markdown document
{
  const padding = "背景说明段落内容。\n".repeat(400);
  const bigMd = [
    "# 总览架构",
    padding,
    "## 2. 启动主序",
    "### 2.2 核心路由",
    "这里是路由装配前的说明。",
    "目标划线：所有工具调用必须经过宿主边界守卫校验。",
    "这里是路由装配后的详细解释。",
    padding,
  ].join("\n");
  const focused = extractFocusedContext(bigMd, "所有工具调用必须经过宿主边界守卫校验。", 1200);
  assert.equal(focused.truncated, true);
  assert.ok(focused.excerpt.length < 1600, `excerpt too long: ${String(focused.excerpt.length)}`);
  assert.ok(focused.excerpt.includes("所有工具调用必须经过宿主边界守卫校验。"), "excerpt missing quote");
  assert.equal(focused.headingPath, "总览架构 / 2. 启动主序 / 2.2 核心路由");
}

delete process.env.AGENT_HOME_URL;
delete process.env.AGENT_HOME_TOKEN;
delete process.env.OPENAI_API_KEY;

const dir = await mkdtemp(path.join(os.tmpdir(), "learn-agent-ah-"));
const mock = await startMockAgentHome();

try {
  // Prepare 3 docs + 1 existing topic ("ontology")
  const docsDir = path.join(dir, "data", "reading", "documents");
  const topicsDir = path.join(dir, "data", "learning-topics");
  await mkdir(docsDir, { recursive: true });
  await mkdir(topicsDir, { recursive: true });

  const longPadding = "这是一段用于测试上下文窗口裁剪的长文档内容。\n".repeat(300);
  const mdDoc: MarkdownReadingDocument = {
    kind: "markdown",
    id: "md-arch",
    title: "ai-agent-node 项目全景",
    sourceName: "arch.md",
    importedAt: "2026-11-23T00:00:00.000Z",
    markdown: `# 项目全景\n${longPadding}\n## 核心执行循环\n目标原句：宿主负责权限边界与状态持久化。\n${longPadding}`,
    headings: [
      { level: 1, text: "项目全景", id: "md-h-1" },
      { level: 2, text: "核心执行循环", id: "md-h-2" },
    ],
    pages: [{ page: 1, text: `项目全景\n${longPadding}\n核心执行循环\n目标原句：宿主负责权限边界与状态持久化。\n${longPadding}` }],
  };
  const ontoDocA: MarkdownReadingDocument = {
    kind: "markdown",
    id: "md-onto-a",
    title: "RDF 入门",
    sourceName: "rdf.md",
    importedAt: "2026-11-23T00:00:00.000Z",
    markdown: "# RDF 入门\n三元组由主语、谓语和宾语组成。",
    headings: [{ level: 1, text: "RDF 入门", id: "md-h-1" }],
    pages: [{ page: 1, text: "RDF 入门\n三元组由主语、谓语和宾语组成。" }],
  };
  const ontoDocB: MarkdownReadingDocument = {
    kind: "markdown",
    id: "md-onto-b",
    title: "OWL 进阶",
    sourceName: "owl.md",
    importedAt: "2026-11-23T00:00:00.000Z",
    markdown: "# OWL 进阶\nOWL 表达类与属性之间的公理约束。",
    headings: [{ level: 1, text: "OWL 进阶", id: "md-h-1" }],
    pages: [{ page: 1, text: "OWL 进阶\nOWL 表达类与属性之间的公理约束。" }],
  };
  await Promise.all([
    writeFile(path.join(docsDir, "md-arch.json"), JSON.stringify(mdDoc)),
    writeFile(path.join(docsDir, "md-onto-a.json"), JSON.stringify(ontoDocA)),
    writeFile(path.join(docsDir, "md-onto-b.json"), JSON.stringify(ontoDocB)),
    writeFile(
      path.join(topicsDir, "ontology.json"),
      JSON.stringify({
        id: "ontology",
        title: "Ontology 学习课题",
        goal: "掌握语义网与本体建模",
        documentIds: ["md-onto-a", "md-onto-b"],
        terms: ["RDF", "OWL"],
      }),
    ),
  ]);

  // 2. Unconfigured server returns configured: false
  const plainServer = await startReader({ dir, port: 0, host: "127.0.0.1" });
  try {
    const res = await fetch(`${plainServer.url}api/agent-home/context?doc=md-arch`);
    assert.equal(res.status, 200);
    const data = (await res.json()) as { configured: boolean; active: unknown };
    assert.equal(data.configured, false);
    assert.equal(data.active, null);
  } finally {
    await plainServer.close();
  }

  // 3. Connected server auto-provisions default tutor bot ("学习导师") once
  const reader = await startReader({
    dir,
    port: 0,
    host: "127.0.0.1",
    agentHome: { baseUrl: mock.url },
  });
  try {
    // Check frontend assets & links
    const [jsRes, cssRes, mdHtmlRes, learnHtmlRes] = await Promise.all([
      fetch(`${reader.url}agent-home-bot.js`),
      fetch(`${reader.url}agent-home-bot.css`),
      fetch(`${reader.url}?doc=md-arch`),
      fetch(`${reader.url}learn`),
    ]);
    assert.equal(jsRes.status, 200);
    assert.equal(cssRes.status, 200);
    assert.ok((await mdHtmlRes.text()).includes('src="/agent-home-bot.js"'));
    assert.ok((await learnHtmlRes.text()).includes('src="/agent-home-bot.js"'));

    const ctx1 = (await (await fetch(`${reader.url}api/agent-home/context?doc=md-arch`)).json()) as {
      configured: boolean;
      online: boolean;
      active: { botId: string; botName: string; source: string };
      documentTopics: unknown[];
    };
    assert.equal(ctx1.configured, true);
    assert.equal(ctx1.online, true);
    assert.equal(ctx1.active.botName, "学习导师");
    assert.equal(ctx1.active.source, "default");
    assert.equal(ctx1.documentTopics.length, 0);
    assert.deepEqual(mock.createdNames, ["学习导师"]);
    // Default tutor bot must be elevated to full-capability bypass mode + full skillScope
    assert.ok(
      mock.permissions.some((p) => p.sessionId === `sess-${ctx1.active.botId}` && p.mode === "bypass" && p.confirmBypass),
      "default tutor bot not elevated to bypass",
    );
    assert.ok(
      mock.sessionPatches.some((p) => p.sessionId === `sess-${ctx1.active.botId}` && p.metadata.skillScope === "full" && p.metadata.maxTurns === 0),
      "default tutor bot missing full skillScope/maxTurns=0",
    );

    // Second call must reuse without creating another default bot
    const ctx2 = (await (await fetch(`${reader.url}api/agent-home/context?doc=md-arch`)).json()) as typeof ctx1;
    assert.equal(ctx2.active.botId, ctx1.active.botId);
    assert.deepEqual(mock.createdNames, ["学习导师"]);

    // 4. Streaming highlight ask on md-arch uses default tutor bot + focused context
    const hlStreamRes = await fetch(`${reader.url}api/highlights?doc=md-arch`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      body: JSON.stringify({
        page: 1,
        quote: "宿主负责权限边界与状态持久化。",
        note: "核心不变量",
        question: "为什么不能放在提示词里？",
      }),
    });
    assert.equal(hlStreamRes.status, 200);
    assert.ok(hlStreamRes.headers.get("content-type")?.includes("text/event-stream"));
    const hlEvents = parseSseText(await hlStreamRes.text());
    assert.ok(hlEvents.some((e) => e.event === "annotation"));
    assert.ok(hlEvents.some((e) => e.event === "meta" && (e.data as { botName?: string }).botName === "学习导师"));
    assert.ok(hlEvents.some((e) => e.event === "status" && String((e.data as { message?: string }).message).includes("memory_search")));
    assert.ok(hlEvents.some((e) => e.event === "delta"));
    const doneEv = hlEvents.find((e) => e.event === "done");
    assert.ok(doneEv, "missing done event");
    const donePayload = doneEv.data as { annotation: { id: string; turns: Array<{ answer: string; botId?: string; botName?: string }> } };
    assert.equal(donePayload.annotation.turns.length, 1);
    assert.equal(donePayload.annotation.turns[0]!.botName, "学习导师");
    assert.equal(donePayload.annotation.turns[0]!.answer, "[学习导师] 第一段，第二段回答。");

    assert.equal(mock.chats.length, 1);
    assert.ok(mock.chats[0]!.message.includes("所在小节：项目全景 / 核心执行循环"), "missing heading breadcrumb");
    assert.ok(mock.chats[0]!.message.length < 6000, `prompt was not truncated: ${String(mock.chats[0]!.message.length)}`);

    // Follow-up turn to same bot uses compact context
    const skillRes = await fetch(`${reader.url}api/sidechats/${encodeURIComponent(donePayload.annotation.id)}/skill`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      body: JSON.stringify({ skill: "principle" }),
    });
    assert.equal(skillRes.status, 200);
    const skillEvents = parseSseText(await skillRes.text());
    const skillDone = skillEvents.find((e) => e.event === "done");
    assert.ok(skillDone);
    assert.equal(mock.chats.length, 2);
    assert.ok(mock.chats[1]!.message.includes("划线附近摘录："), "follow-up should use compact excerpt");

    // 5. Bind domain Bot to Knowledge Graph topic "ontology" -> both docs in topic reuse it!
    const createOntoBotRes = await fetch(`${reader.url}api/agent-home/bots`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Ontology 导师",
        description: "专攻 RDF/RDFS/OWL/SHACL",
        bindScope: "topic",
        topicId: "ontology",
      }),
    });
    assert.equal(createOntoBotRes.status, 201);
    const createdOnto = (await createOntoBotRes.json()) as { bot: { id: string; name: string } };

    const ontoCtxA = (await (await fetch(`${reader.url}api/agent-home/context?doc=md-onto-a`)).json()) as typeof ctx1 & {
      active: { topicId?: string; topicTitle?: string };
    };
    const ontoCtxB = (await (await fetch(`${reader.url}api/agent-home/context?doc=md-onto-b`)).json()) as typeof ontoCtxA;
    assert.equal(ontoCtxA.active.botId, createdOnto.bot.id);
    assert.equal(ontoCtxA.active.source, "topic");
    assert.equal(ontoCtxA.active.topicId, "ontology");
    assert.equal(ontoCtxB.active.botId, createdOnto.bot.id);
    assert.equal(ontoCtxB.active.source, "topic");

    // 6. Document override beats topic binding; clearing restores topic binding
    await fetch(`${reader.url}api/agent-home/bind`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scope: "document",
        targetId: "md-onto-a",
        botId: "existing-arch-bot",
        documentId: "md-onto-a",
      }),
    });
    const overriddenA = (await (await fetch(`${reader.url}api/agent-home/context?doc=md-onto-a`)).json()) as typeof ontoCtxA;
    assert.equal(overriddenA.active.botId, "existing-arch-bot");
    assert.equal(overriddenA.active.source, "document");

    await fetch(`${reader.url}api/agent-home/bind`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scope: "document",
        targetId: "md-onto-a",
        botId: null,
        documentId: "md-onto-a",
      }),
    });
    const restoredA = (await (await fetch(`${reader.url}api/agent-home/context?doc=md-onto-a`)).json()) as typeof ontoCtxA;
    assert.equal(restoredA.active.botId, createdOnto.bot.id);
    assert.equal(restoredA.active.source, "topic");

    // 7. Create a new domain Bot + new Knowledge Graph topic for md-arch in one click
    const newDomainRes = await fetch(`${reader.url}api/agent-home/bots`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "AI Agent 架构导师",
        description: "专注 Agent Runtime 与架构源码",
        bindScope: "new-topic",
        newTopicTitle: "AI Agent 架构",
        documentId: "md-arch",
      }),
    });
    assert.equal(newDomainRes.status, 201);
    const newDomainData = (await newDomainRes.json()) as {
      bot: { id: string; name: string };
      topic: { id: string; title: string };
      context: typeof ontoCtxA;
    };
    assert.equal(newDomainData.topic.title, "AI Agent 架构");
    assert.equal(newDomainData.context.active.botId, newDomainData.bot.id);
    assert.equal(newDomainData.context.active.source, "topic");
    assert.equal(newDomainData.context.active.topicId, newDomainData.topic.id);

    // 7b. waiting_approval surfaces actionable error instead of saving pre-tool narration, and unlock cancels stuck wait
    mock.setForceWaitingApprovalBotId("existing-arch-bot");
    const stuckRes = await fetch(
      `${reader.url}api/sidechats/${encodeURIComponent(donePayload.annotation.id)}/skill`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ skill: "analogy", botId: "existing-arch-bot" }),
      },
    );
    const stuckPayload = (await stuckRes.json()) as { error: string | null; annotation: { turns: unknown[] } };
    assert.ok(stuckPayload.error?.includes("waiting_approval"), `expected waiting_approval error, got: ${String(stuckPayload.error)}`);
    assert.equal(stuckPayload.annotation.turns.length, 2, "waiting_approval must not append stub turn");
    mock.setForceWaitingApprovalBotId("");

    const unlockRes = await fetch(`${reader.url}api/agent-home/unlock`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ botId: "existing-arch-bot" }),
    });
    assert.equal(unlockRes.status, 200);
    assert.ok(mock.cancelledSessions.includes("sess-existing-arch"), "unlock should cancel waiting_approval session");

    // 7c. Delete annotation via DELETE /api/sidechats/:id
    const delRes = await fetch(`${reader.url}api/sidechats/${encodeURIComponent(donePayload.annotation.id)}`, {
      method: "DELETE",
    });
    assert.equal(delRes.status, 200);
    const delData = (await delRes.json()) as { deleted: boolean; id: string };
    assert.equal(delData.deleted, true);
    assert.equal(delData.id, donePayload.annotation.id);

    const afterDelList = (await (await fetch(`${reader.url}api/highlights?doc=md-arch`)).json()) as Array<{ id: string }>;
    assert.equal(afterDelList.some((a) => a.id === donePayload.annotation.id), false);

    const delAgain = await fetch(`${reader.url}api/sidechats/${encodeURIComponent(donePayload.annotation.id)}`, {
      method: "DELETE",
    });
    assert.equal(delAgain.status, 404);

    // Create a fresh annotation to verify offline error behavior
    const freshHl = (await (
      await fetch(`${reader.url}api/highlights?doc=md-arch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ page: 1, quote: "宿主负责权限边界与状态持久化。", note: "", question: "" }),
      })
    ).json()) as { annotation: { id: string } };

    // 8. Offline Agent Home returns online: false and agentHomeOffline: true on ask
    await mock.close();
    const offlineCtx = (await (await fetch(`${reader.url}api/agent-home/context?doc=md-arch`)).json()) as {
      configured: boolean;
      online: boolean;
      active: { botName: string } | null;
    };
    assert.equal(offlineCtx.configured, true);
    assert.equal(offlineCtx.online, false);
    assert.equal(offlineCtx.active?.botName, "AI Agent 架构导师");

    const offlineSkillRes = await fetch(
      `${reader.url}api/sidechats/${encodeURIComponent(freshHl.annotation.id)}/skill`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ skill: "example" }),
      },
    );
    const offlinePayload = (await offlineSkillRes.json()) as { error: string | null; agentHomeOffline?: boolean };
    assert.ok(offlinePayload.error, "expected offline error");
    assert.equal(offlinePayload.agentHomeOffline, true);
  } finally {
    await reader.close();
  }
} finally {
  await mock.close().catch(() => {});
  await rm(dir, { recursive: true, force: true });
}

console.log("agent-home integration check ok");
