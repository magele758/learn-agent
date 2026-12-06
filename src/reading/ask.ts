import { completeWithLearnLoop } from "../agent/learn-loop.ts";

export interface HighlightQuestion {
  documentTitle: string;
  page: number;
  pageText: string;
  quote: string;
  note: string;
  question: string;
  priorTurns: { question: string; answer: string }[];
}

export async function askAboutHighlight(
  input: HighlightQuestion,
  options?: { complete?: (prompt: string) => Promise<string> },
): Promise<string> {
  const question = input.question.trim();
  const quote = input.quote.trim();
  if (!question) throw new Error("question is empty");
  if (!quote) throw new Error("quote is empty");

  const prompt = buildPrompt(input, question, quote);
  if (options?.complete) return requireAnswer(await options.complete(prompt));
  return completeWithLearnLoop(prompt);
}

function buildPrompt(input: HighlightQuestion, question: string, quote: string): string {
  const history =
    input.priorTurns.length === 0
      ? "（无）"
      : input.priorTurns.map((turn) => `问：${turn.question}\n答：${turn.answer}`).join("\n");
  return [
    "只根据这一页正文和划线原文回答。这一页和划线里没有的内容，就说不知道。",
    "",
    `文档标题：${input.documentTitle}`,
    `页码：${input.page}`,
    "划线原文：",
    quote,
    "用户批注：",
    input.note.trim(),
    "这一页正文：",
    input.pageText,
    "过往问答：",
    history,
    "这次的问题：",
    question,
  ].join("\n");
}

function requireAnswer(text: string): string {
  const answer = text.trim();
  if (!answer) throw new Error("assistant answer is empty");
  return answer;
}
