import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import os from "node:os";
import path from "node:path";
import { addAnnotation } from "./annotations.ts";
import { importPdf, loadDocument } from "./import-pdf.ts";
import { loadGraph, saveGraph } from "../graph/store.ts";
import { promoteAnnotation } from "./promote.ts";
import { startReader, type ReaderServer } from "./server.ts";

const QUOTE_A = "alpha source sentence";
const QUOTE_B = "beta source sentence";
const QUOTE_C = "gamma source sentence";
const SOLUTION = "fixed solution sentence";
const secrets = [QUOTE_A, QUOTE_B, QUOTE_C, SOLUTION];
const reasons: string[] = [];

function check(ok: boolean, reason: string): void {
  if (!ok) reasons.push(reason);
}

function buildPdf(text: string): Buffer {
  const content = `BT\n/F1 12 Tf\n72 720 Td\n(${text}) Tj\nET\n`;
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}endstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];
  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n")];
  const offsets = [0];
  let cursor = chunks[0].length;
  for (const object of objects) {
    offsets.push(cursor);
    const chunk = Buffer.from(object);
    chunks.push(chunk);
    cursor += chunk.length;
  }
  let xref = "xref\n0 6\n0000000000 65535 f \n";
  for (let index = 1; index <= 5; index += 1) {
    xref += `${String(offsets[index]).padStart(10, "0")} 00000 n \n`;
  }
  xref += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${cursor}\n%%EOF\n`;
  chunks.push(Buffer.from(xref));
  return Buffer.concat(chunks);
}

async function complete(prompt: string): Promise<string> {
  const line = prompt.split("\n", 1)[0] ?? "";
  const task = line.replace(/^TASK /, "");
  const payload = JSON.parse(prompt.slice(line.length + 1)) as Record<string, unknown>;
  if (task === "probe-question") return JSON.stringify({ prompt: "测量：靠泊先看什么？" });
  if (task === "judge-probe") return JSON.stringify({ verdict: "gap", reason: "还没说到顺序" });
  if (task === "make-plan") {
    return JSON.stringify({
      changeReason: "先分开前置和目标",
      goalNodeId: "draft-goal-port",
      nodes: [
        { id: "draft-prereq-port", label: "靠泊顺序", prerequisiteIds: [] },
        { id: "draft-goal-port", label: "港口调度", prerequisiteIds: ["draft-prereq-port"] },
      ],
    });
  }
  if (task === "revise-plan") {
    return JSON.stringify({
      changeReason: "目标改成主题标签",
      goalNodeId: "draft-goal-port",
      nodes: [
        { id: "draft-prereq-port", label: "靠泊顺序", prerequisiteIds: [] },
        { id: "draft-goal-port", label: "调度主题", prerequisiteIds: ["draft-prereq-port"] },
      ],
    });
  }
  if (task === "predict-question") return JSON.stringify({ prompt: "两艘船同时到，你先让哪艘靠？" });
  if (task === "explain-check") {
    return JSON.stringify({ explanation: "先看解释：吃水更深的先靠。", checkPrompt: "8 米和 3 米的两艘，先靠哪艘？" });
  }
  if (task === "grade-check") {
    return JSON.stringify({ passed: false, reason: "前置不稳", missingPrerequisiteId: "draft-prereq-port" });
  }
  if (task === "repair-question") return JSON.stringify({ prompt: "先比较什么，才能决定靠泊？" });
  if (task === "practice-problem") {
    return JSON.stringify({
      propositionId: payload.propositionId,
      prompt: "两艘船同时到港，先安排哪艘？",
      solution: SOLUTION,
      rubric: "提到约定的安排",
      hint: "看看船身下面",
    });
  }
  if (task === "grade-practice") {
    if (payload.answer === "随便猜的答案") {
      return JSON.stringify({ passed: false, feedback: "历史 K 和 V 向量不会在后续解码时改变。", reason: "misconception" });
    }
    return JSON.stringify({ passed: true, feedback: "这就是约定的安排。", reason: "matched the fixed solution" });
  }
  throw new Error(`unexpected task ${task}`);
}

async function main(): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "learn-http-"));
  const firstPdf = path.join(dir, "alpha.pdf");
  const secondPdf = path.join(dir, "gamma.pdf");
  await writeFile(firstPdf, buildPdf(`${QUOTE_A} ${QUOTE_B}`));
  await writeFile(secondPdf, buildPdf(QUOTE_C));
  const first = await importPdf(dir, firstPdf);
  const second = await importPdf(dir, secondPdf);
  const alpha = await addAnnotation(dir, { documentId: first.id, page: 1, quote: QUOTE_A, document: first });
  const beta = await addAnnotation(dir, { documentId: first.id, page: 1, quote: QUOTE_B, document: first });
  const gamma = await addAnnotation(dir, { documentId: second.id, page: 1, quote: QUOTE_C, document: second });
  const proposition = await promoteAnnotation(dir, alpha.id);
  await promoteAnnotation(dir, beta.id, { propositionId: proposition.id });
  const merged = await promoteAnnotation(dir, gamma.id, { propositionId: proposition.id });
  check(merged.sources?.length === 3, `sources=${String(merged.sources?.length ?? 0)}`);

  let reader: ReaderServer | undefined;
  try {
    reader = await startReader({ port: 0, dir, documentId: first.id, complete });
    await checkLibrary(reader.url, dir, first.id, firstPdf);
    const page = await fetch(reader.url);
    const html = await page.text();
    check(html.includes('id="zoom-in"') && html.includes('id="tab-rail"'), "reader lost zoom or notes");
    check(html.includes("收成命题") && html.includes("保存并提问"), "reader lost notes");
    check(!html.includes('id="open-study"') && !html.includes('id="study"'), "old study sidebar is still there");
    check(html.includes("学习工作台"), "learn link is missing");

    const learnPage = await fetch(`${reader.url}learn`);
    const learnHtml = await learnPage.text();
    check(learnPage.status === 200, `learn status=${String(learnPage.status)}`);
    check(learnHtml.includes('id="desk"') && learnHtml.includes('aria-label="学习导航"'), "learn desk is missing");
    check(!learnHtml.includes('id="study"') && !learnHtml.includes('id="open-study"'), "learn page has the old sidebar");

    let view = await postJson(reader.url, "api/learn/sessions", { mode: "lesson", goal: "空图开课" });
    check(view.status === 201 && view.payload.kind === "probe", `measure status=${String(view.status)} kind=${String(view.payload.kind)}`);
    view = await act(reader.url, view.payload, { type: "answer", promptId: view.payload.promptId, answer: "要看船的深浅" });
    check(view.payload.kind === "plan", `plan kind=${String(view.payload.kind)}`);
    view = await act(reader.url, view.payload, { type: "revise", text: "把标签改成调度主题" });
    view = await act(reader.url, view.payload, { type: "revise", text: "已会 draft-prereq-port" });
    view = await act(reader.url, view.payload, { type: "continue" });
    check(view.payload.kind === "predict", `predict kind=${String(view.payload.kind)}`);
    view = await act(reader.url, view.payload, { type: "answer", promptId: view.payload.promptId, answer: "我猜错了" });
    check(view.payload.kind === "check", `check kind=${String(view.payload.kind)}`);
    view = await act(reader.url, view.payload, { type: "answer", promptId: view.payload.promptId, answer: "还是不会" });
    check(view.payload.kind === "repair", `repair kind=${String(view.payload.kind)}`);

    const practice = await postJson(reader.url, "api/learn/sessions", {
      mode: "practice",
      propositionIds: [proposition.id],
    });
    check(practice.status === 201 && practice.payload.kind === "problem", `practice kind=${String(practice.payload.kind)}`);
    const practiceUrl = `${reader.url}learn?session=${encodeURIComponent(String(practice.payload.id))}`;
    const practiceHtml = await (await fetch(practiceUrl)).text();
    const practiceGet = await (await fetch(`${reader.url}api/learn/sessions/${encodeURIComponent(String(practice.payload.id))}`)).text();
    const hint = await act(reader.url, practice.payload, { type: "hint", promptId: practice.payload.promptId });
    const hidden = [practiceHtml, practiceGet, JSON.stringify(hint.payload)];
    for (const secret of secrets) {
      check(hidden.every((body) => !body.includes(secret)), `practice leaked ${secret}`);
    }
    const queue = await fetch(`${reader.url}api/learn/review-queue`);
    const queueBody = (await queue.json()) as Record<string, unknown>;
    check(queue.status === 200, `review-queue status=${String(queue.status)}`);
    check(
      typeof queueBody.generatedAt === "string" && typeof queueBody.dueCount === "number" &&
        typeof queueBody.urgentCount === "number" && Array.isArray(queueBody.items),
      "review-queue shape is wrong",
    );
    const queueItems = queueBody.items as Array<Record<string, unknown>>;
    const queuedGraph = await loadGraph(dir);
    const queueJson = JSON.stringify(queueBody);
    for (const prop of queuedGraph.propositions) {
      check(!queueJson.includes(prop.text), `review queue showed proposition text for ${prop.id}`);
    }
    check(queueItems.length > 0, "review queue had no due propositions to hide");
    for (const item of queueItems) {
      check(!("text" in item), "review queue DTO still includes proposition text");
      const prop = queuedGraph.propositions.find((row) => row.id === item.propositionId);
      check(typeof item.promptLabel === "string" && item.promptLabel !== "", "review queue item has no promptLabel");
      if (prop && typeof item.promptLabel === "string") {
        check(!item.promptLabel.includes(prop.text), `promptLabel leaked ${prop.id}`);
      }
    }
    const workspaceJs = await (await fetch(`${reader.url}workspace.js`)).text();
    check(workspaceJs.includes("item.promptLabel"), "review strip does not render promptLabel");
    check(!workspaceJs.includes("desk-review-text\", item.text"), "review strip still renders item.text");
    const split = await fetch(`${reader.url}api/learn/sessions/${encodeURIComponent(String(hint.payload.id))}/actions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId: "req-split-step", revision: hint.payload.revision, type: "split-step", promptId: hint.payload.promptId }),
    });
    check(split.status === 409, `split-step outside lesson status=${String(split.status)}`);
    const learnJs = await (await fetch(`${reader.url}learn.js`)).text();
    for (const text of ["拆细这一步", "split-step", "写下思考过程与把握度（可选）", "记录思路与把握度（可选）", "图谱已掌握", "已复用的图谱前置", "高把握答错 · 优先纠偏", "低把握通过 · 建议隔日再巩固"]) {
      check(learnJs.includes(text), `learn.js is missing ${text}`);
    }
    check(!/innerHTML/.test(learnJs), "learn.js writes innerHTML");

    // End-to-end check across Shard 1 + Shard 2 + Shard 3:
    // 1. Cross-session live prior-context retrieval surfaces matching stable graph proposition (and excludes unrelated).
    const liveGraph = await loadGraph(dir);
    liveGraph.propositions.push(
      { id: "prop-kv-stable", text: "注意力机制里历史 token 的 K 和 V 向量在解码后续词时不变。", status: "stable", evidence: ["独立答对"] },
      { id: "prop-ocean-unrelated", text: "海洋温跃层标志着明显的垂向温度梯度。", status: "stable", evidence: ["独立答对"] },
    );
    await saveGraph(dir, liveGraph);
    const kvLesson = await postJson(reader.url, "api/learn/sessions", {
      mode: "lesson",
      goal: "为什么解码下一个词时可以复用 KV 向量缓存",
    });
    const kvPrior = kvLesson.payload.priorContext as Array<{ id: string }> | undefined;
    check(
      kvLesson.status === 201 && Array.isArray(kvPrior) &&
        kvPrior.some((item) => item.id === "prop-kv-stable") &&
        !kvPrior.some((item) => item.id === "prop-ocean-unrelated"),
      `live priorContext mismatch: ${JSON.stringify(kvPrior)}`,
    );
    // 2. Failing practice with high confidence updates /api/learn/review-queue as urgent-repair / overconfident.
    const urgentPractice = await postJson(reader.url, "api/learn/sessions", {
      mode: "practice",
      propositionIds: ["prop-kv-stable"],
    });
    const missed = await act(reader.url, urgentPractice.payload, {
      type: "answer",
      promptId: urgentPractice.payload.promptId,
      answer: "随便猜的答案",
      thinking: "我觉得每次都要重算全部历史矩阵",
      confidence: "high",
    });
    check(missed.payload.calibration === "overconfident", `overconfident practice calibration=${String(missed.payload.calibration)}`);
    const afterQueue = (await (await fetch(`${reader.url}api/learn/review-queue`)).json()) as {
      dueCount: number;
      urgentCount: number;
      items: Array<{ propositionId: string; priority: string; calibration?: string }>;
    };
    const kvDue = afterQueue.items.find((item) => item.propositionId === "prop-kv-stable");
    check(
      afterQueue.dueCount >= 1 && afterQueue.urgentCount >= 1 &&
        kvDue?.priority === "urgent-repair" && kvDue.calibration === "overconfident",
      `review-queue did not prioritize overconfident miss: ${JSON.stringify(kvDue)}`,
    );
    const locked = await fetch(
      `${reader.url}learn/source?session=${encodeURIComponent(String(practice.payload.id))}&problem=${encodeURIComponent(String(practice.payload.promptId))}&annotation=${encodeURIComponent(alpha.id)}`,
      { redirect: "manual" },
    );
    check(locked.status === 409, `unsettled source status=${String(locked.status)}`);

    const settled = await act(reader.url, hint.payload, {
      type: "answer",
      promptId: hint.payload.promptId,
      answer: SOLUTION,
    });
    check(settled.payload.kind === "practice-result" && settled.payload.solution === SOLUTION, "settled solution changed");
    const resultSources = Array.isArray(settled.payload.sources) ? settled.payload.sources : [];
    check(resultSources.length === 3, `result sources=${String(resultSources.length)}`);
    await followSource(reader.url, String(practice.payload.id), String(settled.payload.promptId), alpha.id, first.id);
    await followSource(reader.url, String(practice.payload.id), String(settled.payload.promptId), gamma.id, second.id);
  } finally {
    if (reader) await reader.close();
    await rm(dir, { recursive: true, force: true });
  }
  if (reasons.length > 0) {
    for (const reason of reasons) console.log(reason);
    process.exitCode = 1;
    return;
  }
  console.log("ok");
}

async function checkLibrary(base: string, dir: string, defaultId: string, originalPath: string): Promise<void> {
  function upload(name: string, bytes: Buffer, contentType = "application/pdf") {
    return fetch(base + "api/learn/library?name=" + encodeURIComponent(name), {
      method: "POST", headers: { "content-type": contentType }, body: new Uint8Array(bytes),
    });
  }
  const duplicate = await upload("renamed.pdf", await readFile(originalPath));
  const known = await duplicate.json();
  check(duplicate.status === 200 && known.alreadyImported && known.document.title === "alpha", "duplicate replaced a CLI import");
  check((await loadDocument(dir, defaultId)).sourcePath === originalPath, "duplicate changed the original source path");
  const bytes = buildPdf("from uploaded document");
  const uploads = await Promise.all([upload("课堂笔记.pdf", bytes), upload("课堂笔记.pdf", bytes)]);
  check(uploads.map((res) => res.status).sort().join(",") === "200,201", "duplicate uploads were not idempotent");
  const [{ document }, other] = await Promise.all(uploads.map((res) => res.json()));
  check(document.id === other.document.id && document.title === "课堂笔记" && document.pageCount === 1, "uploaded summary lost title or page count");
  const served = await fetch(base + "document.pdf?doc=" + document.id);
  check(served.ok && bytes.equals(Buffer.from(await served.arrayBuffer())), "uploaded PDF cannot be reopened");
  const annotation = await postJson(base, "api/highlights?doc=" + document.id, { page: 1, quote: "from uploaded document" });
  check(annotation.status === 200, "could not highlight uploaded document");
  const listing = await (await fetch(base + "api/learn/library")).json();
  const expectedKeys = "annotationCount,id,importedAt,pageCount,title";
  check(listing.documents.length === 3 && listing.documents[0].id === document.id, "library chronology or duplicate count wrong");
  check(Object.keys(listing.documents[0]).sort().join(",") === expectedKeys, "library exposed document internals");
  check(listing.documents[0].annotationCount === 1 && listing.documents.find((item: { id: string }) => item.id === defaultId)?.annotationCount === 2, "highlight recorded on wrong book");
  check((await upload("../escape.pdf", bytes)).status === 400, "accepted path as filename");
  check((await upload("fake.pdf", Buffer.from("fake"))).status === 400, "accepted fake PDF");
  check((await upload("wrong-type.pdf", bytes, "text/plain")).status === 415, "accepted wrong upload type");
  const exceedsLimit = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(base + "api/learn/library?name=large.pdf", {
      method: "POST", headers: { "content-type": "application/pdf", "content-length": 32 * 1024 * 1024 + 1, connection: "close" },
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject);
    req.end();
  });
  check(exceedsLimit === 413, "upload size limit unenforced");
  const folders = await readdir(path.join(dir, "data", "reading", "uploads"));
  check(folders.length === 1, "rejected or duplicate upload left a PDF on disk");
}

async function followSource(base: string, sessionId: string, problemId: string, annotationId: string, documentId: string): Promise<void> {
  const response = await fetch(
    `${base}learn/source?session=${encodeURIComponent(sessionId)}&problem=${encodeURIComponent(problemId)}&annotation=${encodeURIComponent(annotationId)}`,
    { redirect: "manual" },
  );
  const location = response.headers.get("location") ?? "";
  check(response.status === 303, `source status=${String(response.status)}`);
  const target = new URL(location, base);
  check(target.searchParams.get("doc") === documentId, `source doc=${target.searchParams.get("doc") ?? ""}`);
  check(target.searchParams.get("page") === "1", `source page=${target.searchParams.get("page") ?? ""}`);
  check(target.searchParams.get("at") === annotationId, `source at=${target.searchParams.get("at") ?? ""}`);
  check(target.searchParams.get("session") === sessionId, "source return session is missing");
  const readerPage = await (await fetch(target)).text();
  check(readerPage.includes("回到会话"), "reader is missing the return link");
  check(readerPage.includes(`session=${sessionId}`) || readerPage.includes(`session=${encodeURIComponent(sessionId)}`), "return link dropped the session");
  const pdf = await fetch(`${base}document.pdf?doc=${encodeURIComponent(documentId)}`);
  const bytes = Buffer.from(await pdf.arrayBuffer());
  check(pdf.status === 200 && bytes.subarray(0, 5).toString() === "%PDF-", `pdf status=${String(pdf.status)}`);
}

async function postJson(base: string, pathname: string, body: unknown): Promise<{ status: number; payload: Record<string, unknown> }> {
  const response = await fetch(`${base}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, payload: (await response.json()) as Record<string, unknown> };
}

async function act(
  base: string,
  view: Record<string, unknown>,
  action: Record<string, unknown>,
): Promise<{ status: number; payload: Record<string, unknown> }> {
  return postJson(base, `api/learn/sessions/${encodeURIComponent(String(view.id))}/actions`, {
    requestId: `req-${Math.random().toString(16).slice(2)}`,
    revision: view.revision,
    ...action,
  });
}

await main();
