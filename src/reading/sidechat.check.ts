import { GRAPH_FILE } from "../graph/store.ts";
import { access, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { addAnnotation, getAnnotation, setAnnotationStatus } from "./annotations.ts";
import { markSideStatus, runSideSkill } from "./sidechat.ts";
import type { ReadingDocument } from "./types.ts";

const reasons: string[] = [];

function check(ok: boolean, reason: string): void {
  if (!ok) reasons.push(reason);
}

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

const document: ReadingDocument = {
  id: "doc-side",
  title: "旁注",
  sourcePath: "side.pdf",
  importedAt: "2026-01-01T00:00:00.000Z",
  pages: [{ page: 1, text: "杠杆比力臂更省力" }],
};

delete process.env.OPENAI_API_KEY;
delete process.env.OPENAI_BASE_URL;
delete process.env.OPENAI_MODEL;

try {
  const dir = await mkdtemp(path.join(os.tmpdir(), "sidechat-"));
  const quote = "杠杆比力臂更省力";
  let seen = "";
  const analogy = await addAnnotation(dir, { documentId: document.id, page: 1, quote, document });
  const other = await addAnnotation(dir, { documentId: document.id, page: 1, quote: "力臂", document });
  const otherBefore = JSON.stringify(await getAnnotation(dir, other.id));
  const answered = await runSideSkill(dir, analogy.id, "analogy", undefined, {
    complete: async (prompt) => {
      seen = prompt;
      return "像撬棍子";
    },
  });
  check(seen.includes(quote), "prompt missing quote");
  check(answered.turns.length === 1, `analogy turns=${String(answered.turns.length)}`);
  check(answered.turns[0]?.question === "通俗类比", `question=${answered.turns[0]?.question ?? "missing"}`);
  check(answered.turns[0]?.answer === "像撬棍子", `answer=${answered.turns[0]?.answer ?? "missing"}`);
  check(answered.status === "thinking", `status=${answered.status}`);

  const fresh = await addAnnotation(dir, { documentId: document.id, page: 1, quote, document });
  try {
    await runSideSkill(dir, fresh.id, "distill", undefined, {
      complete: async () => {
        reasons.push("distill called the model before any turn");
        return "不该出现";
      },
    });
    reasons.push("distill before a turn was accepted");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    check(message === "请先在旁注里至少完成一轮问答后再凝练批注", `distill error=${message}`);
  }
  const untouched = await getAnnotation(dir, fresh.id);
  check(untouched.pinnedNote === "" && untouched.turns.length === 0, "early distill changed the annotation");

  const pinned = await runSideSkill(dir, analogy.id, "distill", undefined, {
    complete: async () => "第一句\n第二句",
  });
  check(pinned.pinnedNote === "第一句 第二句", `pinned=${JSON.stringify(pinned.pinnedNote)}`);
  check(pinned.status === "distilled", `distilled status=${pinned.status}`);
  check(pinned.turns.length === 1, `distill appended a turn ${String(pinned.turns.length)}`);

  const mastered = await setAnnotationStatus(dir, fresh.id, "mastered");
  const asked = await runSideSkill(dir, mastered.id, "ask", "为什么", {
    complete: async () => "因为力臂更长",
  });
  check(asked.status === "mastered", `mastered became ${asked.status}`);
  check(asked.turns.length === 1 && asked.turns[0]?.question === "为什么", "ask turn missing");

  check(JSON.stringify(await getAnnotation(dir, other.id)) === otherBefore, "second annotation changed");

  try {
    await access(path.join(dir, GRAPH_FILE));
    reasons.push("side skill wrote the personal graph");
  } catch (error) {
    if (!isEnoent(error)) reasons.push(`graph check failed: ${String(error)}`);
  }

  const marked = await markSideStatus(dir, other.id, "mastered");
  check(marked.status === "mastered", `mark status=${marked.status}`);
  try {
    await markSideStatus(dir, other.id, "distilled" as "thinking");
    reasons.push("distilled mark was accepted");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    check(message === "status must be thinking or mastered", `mark error=${message}`);
  }

  try {
    await runSideSkill(dir, other.id, "nope" as "ask", "x", { complete: async () => "no" });
    reasons.push("unknown skill was accepted");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    check(message === "unknown side skill: nope", `skill error=${message}`);
  }
} catch (error) {
  reasons.push(error instanceof Error ? error.message : String(error));
}

if (reasons.length > 0) {
  for (const reason of reasons) console.log(reason);
  process.exitCode = 1;
} else {
  console.log("ok");
}
