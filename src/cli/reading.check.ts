import { GRAPH_FILE } from "../graph/store.ts";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { annotationsFile, listAnnotations } from "../reading/annotations.ts";
import { importPdf } from "../reading/import-pdf.ts";
import { startReader, type ReaderServer } from "../reading/server.ts";
import { executeReadingCommand, parseReadingCommand } from "./reading.ts";

const SENTENCE = "Dependency comes before the claim.";
const ANSWER = "because the definition is first";
const OFF_PAGE = "this sentence is not on the page";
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

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function assertRejected(argv: readonly string[], includes: string): void {
  try {
    parseReadingCommand(argv);
    reasons.push(`accepted: ${argv.join(" ")}`);
  } catch (error) {
    const message = messageOf(error);
    check(message.includes(includes), `argv=${argv.join(" ")} message=${message}`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function captureLog(run: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map((item) => String(item)).join(" "));
  };
  try {
    await run();
  } finally {
    console.log = original;
  }
  return lines;
}

delete process.env.OPENAI_API_KEY;
delete process.env.OPENAI_BASE_URL;
delete process.env.OPENAI_MODEL;

assertRejected(["nope"], "usage: demo [directory]");
assertRejected(["nope"], "import-pdf");
assertRejected(["nope"], "read --doc");
assertRejected(["highlight", "--page", "1", "--quote", "x"], "missing --doc");
assertRejected(["read", "--doc", "doc-1", "--host", "bad host"], "invalid --host");

const readCommand = parseReadingCommand(["read", "--doc", "doc-1", "--host", "192.0.2.7", "--port", "4317"]);
check(
  readCommand.kind === "read" && readCommand.host === "192.0.2.7" && readCommand.port === 4317,
  `read host parse kind=${readCommand.kind}`,
);
const localRead = parseReadingCommand(["read", "--doc", "doc-1"]);
check(
  localRead.kind === "read" && localRead.host === "127.0.0.1" && localRead.port === 4173,
  `default read host kind=${localRead.kind}`,
);
const workspace = parseReadingCommand(["learn", "--port", "0"]);
check(workspace.kind === "learn" && workspace.port === 0 && workspace.documentId === undefined, "workspace requires a book");

const parsedDir = parseReadingCommand(["documents", "--dir", "/first", "--dir", "/second"]);
check(parsedDir.kind === "documents" && parsedDir.dir === "/second", `dir=${parsedDir.dir}`);

const root = await mkdtemp(path.join(os.tmpdir(), "learn-agent-reading-"));
const stored = annotationsFile(root);
check(stored.startsWith(`${root}${path.sep}`), `annotations file left the temp dir: ${stored}`);

let reader: ReaderServer | undefined;
const writeLine = console.log.bind(console);
console.log = () => {};
try {
  const fresh = await startReader({ dir: root, port: 0 });
  try {
    const home = await fetch(new URL("learn", fresh.url));
    check(home.ok && (await home.text()).includes("学习工作台"), "fresh app cannot open the workspace");
    const rootRedirect = await fetch(fresh.url, { redirect: "manual" });
    check(rootRedirect.status === 303 && rootRedirect.headers.get("location") === "/learn?tab=library", "reader without a document cannot reach library");
    const missing = await fetch(new URL("?doc=not-imported", fresh.url), { redirect: "manual" });
    check(missing.status === 404 && !(await missing.text()).includes(root), "explicit missing doc was hidden or leaked a server path");
    const malformed = await fetch(new URL("?doc=..%2Fescape", fresh.url), { redirect: "manual" });
    check(malformed.status === 400, "fresh reader accepted invalid document ID");
  } finally {
    await fresh.close();
  }
  const pdfPath = path.join(root, "note.pdf");
  await writeFile(pdfPath, buildPdf(SENTENCE));
  const document = await importPdf(root, pdfPath);

  const badCommand = parseReadingCommand([
    "highlight",
    "--doc",
    document.id,
    "--page",
    "1",
    "--quote",
    OFF_PAGE,
    "--dir",
    root,
  ]);
  try {
    await executeReadingCommand(badCommand);
    reasons.push("off-page highlight was saved");
  } catch (error) {
    check(messageOf(error).includes("quote is not on page"), messageOf(error));
  }
  check((await listAnnotations(root, document.id)).length === 0, "off-page highlight wrote a record");

  const highlightCommand = parseReadingCommand([
    "highlight",
    "--doc",
    document.id,
    "--page",
    "1",
    "--quote",
    SENTENCE,
    "--note",
    "check",
    "--dir",
    root,
  ]);
  const printed = await captureLog(() => executeReadingCommand(highlightCommand));
  const saved = await listAnnotations(root, document.id);
  const savedOne = saved[0];
  check(printed.length === 1 && printed[0] === savedOne?.id, `highlight stdout=${printed.join("|")}`);
  check(savedOne?.quote === SENTENCE, `saved quote=${savedOne?.quote ?? "missing"}`);
  check(savedOne?.note === "check", `saved note=${savedOne?.note ?? "missing"}`);

  let calls = 0;
  let seenPrompt = "";
  reader = await startReader({
    dir: root,
    documentId: document.id,
    port: 0,
    complete: async (prompt) => {
      calls += 1;
      seenPrompt = prompt;
      return ANSWER;
    },
  });

  const pageResponse = await fetch(reader.url);
  const html = await pageResponse.text();
  check(pageResponse.status === 200, `page status=${String(pageResponse.status)}`);
  check(html.includes('id="viewerContainer"') && html.includes('class="pdfViewer"'), "pdf viewer is missing");
  check(html.includes("/viewer.js") && html.includes("/vendor/web/pdf_viewer.css"), "pdf.js assets are missing");
  check(html.includes("保存批注") && html.includes("保存并提问"), "page is missing save buttons");
  check(html.includes("旁注追问") && html.includes("定位原文") && html.includes("凝练一句话"), "page is missing side chat controls");
  check(html.includes('id="tab-rail"'), "tab rail is missing");
  check(html.includes("收成命题"), "promote control is missing");
  check(html.includes("学习工作台"), "learn desk link is missing");
  check(!html.includes('id="open-study"') && !html.includes('id="study"'), "old study desk is still on the reader");
  check(!html.includes("closeStudy"), "reader still calls the removed study panel");
  const studyResponse = await fetch(`${reader.url}api/study`);
  check(studyResponse.status === 404, `old study route status=${String(studyResponse.status)}`);
  const pdfResponse = await fetch(`${reader.url}document.pdf`);
  const pdfBytes = Buffer.from(await pdfResponse.arrayBuffer());
  check(pdfResponse.status === 200 && pdfBytes.subarray(0, 5).toString() === "%PDF-", `pdf status=${String(pdfResponse.status)}`);
  check(pdfBytes.includes(Buffer.from(SENTENCE)), "served pdf is missing the sentence");
  const worker = await fetch(`${reader.url}vendor/build/pdf.worker.mjs`);
  check(worker.status === 200 && (worker.headers.get("content-type") ?? "").includes("javascript"), `worker status=${String(worker.status)}`);
  const scriptStart = html.indexOf("<script>");
  const scriptEnd = html.lastIndexOf("</script>");
  try {
    new Function(html.slice(scriptStart + "<script>".length, scriptEnd));
  } catch (error) {
    reasons.push(`page script: ${messageOf(error)}`);
  }

  const question = "why is the definition first?";
  const created = await fetch(`${reader.url}api/highlights`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ page: 1, quote: SENTENCE, note: "from the page", question }),
  });
  const payload: unknown = await created.json();
  check(created.status === 200, `create status=${String(created.status)}`);
  check(isRecord(payload) && payload.error === null, `create error=${JSON.stringify(payload)}`);
  const annotation = isRecord(payload) ? payload.annotation : undefined;
  check(isRecord(annotation) && annotation.quote === SENTENCE, `create quote=${JSON.stringify(annotation)}`);
  const turns = isRecord(annotation) && Array.isArray(annotation.turns) ? annotation.turns : [];
  const turn = turns[0];
  check(turns.length === 1 && isRecord(turn) && turn.answer === ANSWER, `turns=${JSON.stringify(turns)}`);
  check(calls === 1 && seenPrompt.includes(SENTENCE) && seenPrompt.includes(question), `complete calls=${String(calls)}`);
  const createdId = isRecord(annotation) && typeof annotation.id === "string" ? annotation.id : "";

  const listedResponse = await fetch(`${reader.url}api/highlights`);
  const listed: unknown = await listedResponse.json();
  const found = Array.isArray(listed) && listed.some((item) => isRecord(item) && item.id === createdId);
  check(listedResponse.status === 200 && found, `list missing ${createdId}`);
  const onDisk = await listAnnotations(root, document.id);
  check(onDisk.some((item) => item.id === createdId && item.turns[0]?.answer === ANSWER), "saved turn missing on disk");

  const analogy = await fetch(`${reader.url}api/sidechats/${createdId}/skill`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ skill: "analogy" }),
  });
  const analogyBody: unknown = await analogy.json();
  const analogyAnnotation = isRecord(analogyBody) ? analogyBody.annotation : undefined;
  const analogyTurns = isRecord(analogyAnnotation) && Array.isArray(analogyAnnotation.turns) ? analogyAnnotation.turns : [];
  check(analogy.status === 200 && isRecord(analogyBody) && analogyBody.error === null, `analogy=${JSON.stringify(analogyBody)}`);
  check(
    analogyTurns.length === 2 && isRecord(analogyTurns[1]) && analogyTurns[1].question === "通俗类比" && analogyTurns[1].answer === ANSWER,
    `analogy turns=${JSON.stringify(analogyTurns)}`,
  );
  check(calls === 2, `analogy calls=${String(calls)}`);

  const distilled = await fetch(`${reader.url}api/sidechats/${createdId}/skill`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ skill: "distill" }),
  });
  const distilledBody: unknown = await distilled.json();
  const distilledAnnotation = isRecord(distilledBody) ? distilledBody.annotation : undefined;
  check(distilled.status === 200 && isRecord(distilledBody) && distilledBody.error === null, `distill=${JSON.stringify(distilledBody)}`);
  check(
    isRecord(distilledAnnotation) && distilledAnnotation.status === "distilled" && distilledAnnotation.pinnedNote === ANSWER,
    `pinned=${JSON.stringify(distilledAnnotation)}`,
  );

  const bare = await fetch(`${reader.url}api/highlights`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ page: 1, quote: SENTENCE, note: "", question: "" }),
  });
  const bareBody: unknown = await bare.json();
  const bareAnnotation = isRecord(bareBody) ? bareBody.annotation : undefined;
  const bareId = isRecord(bareAnnotation) && typeof bareAnnotation.id === "string" ? bareAnnotation.id : "";
  const tooSoon = await fetch(`${reader.url}api/sidechats/${bareId}/skill`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ skill: "distill" }),
  });
  const tooSoonText = await tooSoon.text();
  check(tooSoon.status === 400 && tooSoonText.includes("请先在旁注里至少完成一轮问答后再凝练批注"), `early distill=${tooSoonText}`);
  check(calls === 3, `early distill called complete ${String(calls)}`);

  const before = (await listAnnotations(root, document.id)).length;
  const rejected = await fetch(`${reader.url}api/highlights`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ page: 1, quote: OFF_PAGE, note: "", question: "should not ask" }),
  });
  const rejectedText = await rejected.text();
  check(rejected.status === 400, `off-page status=${String(rejected.status)} body=${rejectedText}`);
  check(rejectedText.includes("quote is not on page"), `off-page body=${rejectedText}`);
  const after = await listAnnotations(root, document.id);
  check(after.length === before, `off-page wrote a record ${String(before)} -> ${String(after.length)}`);
  check(calls === 3, `off-page called complete ${String(calls)}`);

  const promoted = await fetch(`${reader.url}api/sidechats/${bareId}/proposition`, { method: "POST" });
  const promotedText = await promoted.text();
  let promotedBody: unknown = null;
  try {
    promotedBody = JSON.parse(promotedText);
  } catch {
    promotedBody = null;
  }
  const proposition = isRecord(promotedBody) ? promotedBody.proposition : undefined;
  const sources = isRecord(proposition) && Array.isArray(proposition.sources) ? proposition.sources : [];
  const source = sources[0];
  check(promoted.status === 200, `proposition status=${String(promoted.status)} body=${promotedText}`);
  check(
    isRecord(proposition) && typeof proposition.text === "string" && proposition.text.includes(SENTENCE),
    `proposition text=${JSON.stringify(proposition)}`,
  );
  check(isRecord(source) && source.documentId === document.id, `source document=${JSON.stringify(source)}`);
  check(isRecord(source) && source.page === 1, `source page=${JSON.stringify(source)}`);
  check(isRecord(source) && source.quote === SENTENCE, `source quote=${JSON.stringify(source)}`);
  const graphText = await readFile(path.join(root, GRAPH_FILE), "utf8");
  check(!graphText.includes(ANSWER), "graph contains the model answer");

  const plain = await startReader({ dir: root, documentId: document.id, port: 0 });
  try {
    const failed = await fetch(`${plain.url}api/highlights`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ page: 1, quote: SENTENCE, note: "kept", question: "still ask" }),
    });
    const failedBody: unknown = await failed.json();
    const kept = isRecord(failedBody) ? failedBody.annotation : undefined;
    const keptId = isRecord(kept) && typeof kept.id === "string" ? kept.id : "";
    check(failed.status === 200, `model failure status=${String(failed.status)}`);
    check(
      isRecord(failedBody) && typeof failedBody.error === "string" && failedBody.error.includes("OPENAI_API_KEY"),
      `model failure body=${JSON.stringify(failedBody)}`,
    );
    check(
      isRecord(kept) && kept.quote === SENTENCE && Array.isArray(kept.turns) && kept.turns.length === 0,
      `kept annotation=${JSON.stringify(kept)}`,
    );
    const keptOnDisk = await listAnnotations(root, document.id);
    check(
      keptOnDisk.some((item) => item.id === keptId && item.turns.length === 0),
      "failed ask dropped the annotation",
    );
  } finally {
    await plain.close();
  }
} catch (error) {
  console.log = writeLine;
  reasons.push(error instanceof Error ? error.stack ?? error.message : String(error));
} finally {
  console.log = writeLine;
  if (reader) await reader.close();
  await rm(root, { recursive: true, force: true });
}

if (reasons.length > 0) {
  for (const reason of reasons) console.log(reason);
  process.exitCode = 1;
} else {
  console.log("ok");
}
