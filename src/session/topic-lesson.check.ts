import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { documentPath } from "../reading/import-pdf.ts";
import { createLearningTopic, deleteLearningTopic, listLearningTopics } from "../reading/learning-topics.ts";
import type { MarkdownReadingDocument, PdfReadingDocument, WebReadingDocument, WebReadingPage } from "../reading/types.ts";
import { listStudy, readStudy, startStudy } from "./lesson.ts";
import { loadSession } from "./lesson-store.ts";
import { StudyError, type LessonRequest, type Origin, type StudySession } from "./lesson-types.ts";

const dir = await mkdtemp(path.join(os.tmpdir(), "topic-lesson-"));
const importedAt = "2026-01-01T00:00:00.000Z";
const firstSummary = "摘要甲：校准浮标可以降低测量误差。";
const firstPage = "正文甲首页：先测量静水基线。";
const secondSummary = "摘要乙：交叉观测可以检验潮流速度。";
const secondPage = "正文乙首页：对比两站流速。";
const pdfUrl = "https://example.test/buoy.pdf";
const webText = "网页正文：根据潮位记录确定测量窗口。";
const webNextText = "网页次章：将测量误差换算为速度置信区间。";
const webAppendix = "网页附录：查询仪器的型号目录。";
const markdownText = "笔记正文：在表格中记录每次采样的时刻。";
const pdf: PdfReadingDocument = {
  id: "doc-buoy",
  title: "浮标校准论文",
  sourcePath: "buoy.pdf",
  sourceUrl: pdfUrl,
  importedAt,
  summary: firstSummary + "甲".repeat(16000),
  pages: [
    { page: 1, text: firstPage + "一".repeat(16000) },
    { page: 2, text: "正文甲第 2 页：把校准系数应用于速度序列。" },
    { page: 3, text: "正文甲第 3 页：检查校准后的误差界。" },
    { page: 4, text: "正文甲第 4 页：列出各站的附录图。" },
  ],
};
const otherPdf: PdfReadingDocument = {
  kind: "pdf",
  id: "doc-current",
  title: "潮流观测论文",
  sourcePath: "current.pdf",
  importedAt,
  summary: secondSummary + "乙".repeat(16000),
  pages: [{ page: 1, text: secondPage + "二".repeat(16000) }],
};
const web: WebReadingDocument = {
  kind: "web",
  id: "web-tides",
  title: "潮位测量指南",
  sourceUrl: "https://example.test/tides",
  importedAt,
  pages: [
    { title: "仪器附录", slug: "appendix", order: 2, text: webAppendix },
    { title: "观测时机", slug: "timing", order: 0, text: webText + "测".repeat(16000) },
    { title: "速度区间", slug: "confidence", order: 1, text: webNextText },
  ].map(({ title, slug, order, text }, index): WebReadingPage => ({
    page: index + 1,
    title,
    text,
    url: `https://example.test/tides/${slug}`,
    path: [slug],
    order,
    blocks: [{ kind: "paragraph", text }],
  })),
};
const markdown: MarkdownReadingDocument = {
  kind: "markdown",
  id: "md-sampling",
  title: "采样笔记",
  sourceName: "sampling.md",
  importedAt,
  markdown: markdownText,
  headings: [],
  pages: [{ page: 1, text: markdownText }],
};

const modelPrompts: string[] = [];
const complete = async (prompt: string) => {
  modelPrompts.push(prompt);
  return JSON.stringify({ prompt: "你会怎样验证观测结果？" });
};
const goal = "检验观测结果";

async function openLesson(input: Omit<LessonRequest, "mode" | "goal">) {
  const count = modelPrompts.length;
  const view = await startStudy(dir, { mode: "lesson", goal, ...input }, { complete });
  assert.equal(view.kind, "probe");
  assert.equal(modelPrompts.length, count + 1);
  const prompt = modelPrompts[count];
  const prefix = "TASK probe-question\n";
  assert.ok(prompt.startsWith(prefix), "the first model call should ask a probe question");
  const { chapter } = JSON.parse(prompt.slice(prefix.length)) as Pick<StudySession, "chapter">;
  assert.ok(chapter, "the probe prompt should carry chapter context");
  assert.ok(chapter.excerpt.length <= 14000, `excerpt exceeded its budget: ${chapter.excerpt.length}`);
  assert.ok(typeof view.id === "string");
  const session = await loadSession(dir, view.id);
  assert.deepEqual(session.chapter, chapter);
  return { view, session, chapter };
}

function assertExcerptContains(excerpt: string, ...expected: string[]): void {
  for (const text of expected) {
    assert.ok(excerpt.includes(text), `missing from probe excerpt: ${text}`);
  }
}

function studyError(status: number, message?: string) {
  return (error: unknown) =>
    error instanceof StudyError && error.status === status && (message === undefined || error.message === message);
}

try {
  const nonPdf = { ...web, id: "doc-not-pdf" };
  const missingDocument = "doc-missing";
  await mkdir(path.dirname(documentPath(dir, pdf.id)), { recursive: true });
  for (const document of [pdf, otherPdf, web, markdown, nonPdf]) {
    await writeFile(documentPath(dir, document.id), JSON.stringify(document));
  }
  const relation = {
    fromDocumentId: pdf.id,
    toDocumentId: otherPdf.id,
    label: "交叉验证",
    reason: "用校准数据对照两站的实测潮流。",
    quote: "",
    url: "",
  };
  const topic = await createLearningTopic(dir, {
    title: "潮流测量方法",
    goal: "解释校准误差如何影响潮流速度的估计。",
    terms: ["校准系数", "交叉观测"],
    documentIds: [pdf.id, otherPdf.id, web.id, markdown.id, missingDocument],
    stages: [
      { title: "测量前准备", documentIds: [web.id, missingDocument, pdf.id] },
      { title: "比较观测", documentIds: [otherPdf.id] },
    ],
    connections: [relation],
  });
  const course = await openLesson({ topicId: topic.id });
  assert.equal(course.chapter.title, topic.title);
  assert.equal(course.chapter.book, topic.title);
  const excerpt = course.chapter.excerpt;
  assertExcerptContains(excerpt, topic.goal, ...topic.terms);
  assertExcerptContains(excerpt, pdf.title, "PDF", pdfUrl, firstSummary, firstPage);
  assertExcerptContains(excerpt, otherPdf.title, secondSummary, secondPage);
  assertExcerptContains(excerpt, web.title, "网页", web.sourceUrl, webText, webNextText);
  assert.ok(!excerpt.includes(webAppendix), "web chapters should be selected in reading order");
  assertExcerptContains(excerpt, markdown.title, "Markdown", markdownText);
  assertExcerptContains(excerpt, relation.label, relation.reason);
  assert.ok(excerpt.indexOf(web.title) < excerpt.indexOf(pdf.title), "staged document order was lost");
  assert.ok(excerpt.indexOf(pdf.title) < excerpt.indexOf(otherPdf.title), "stage order was lost");
  assert.equal(course.session.topicId, topic.id);
  assert.equal(course.view.topicId, topic.id);
  assert.equal((await readStudy(dir, course.session.id)).topicId, topic.id);
  assert.equal((await listLearningTopics(dir)).find(({ id }) => id === topic.id)?.sessionId, course.session.id);

  const unstagedTopic = await createLearningTopic(dir, {
    title: "测量资料索引",
    documentIds: [markdown.id, pdf.id],
  });
  const unstaged = await openLesson({ topicId: unstagedTopic.id });
  const unstagedExcerpt = unstaged.chapter.excerpt;
  assertExcerptContains(unstagedExcerpt, markdown.title, pdf.title);
  assert.ok(unstagedExcerpt.indexOf(markdown.title) < unstagedExcerpt.indexOf(pdf.title), "documentIds order was lost");

  const bibliography = Array.from({ length: 20 }, (_, index): PdfReadingDocument => {
    const id = `doc-study-${index + 1}`;
    return {
      id,
      title: `潮流观测研究 ${index + 1}：估计平均流速与测量误差`,
      sourcePath: `${id}.pdf`,
      sourceUrl: `https://example.test/research/${"archived-publication/".repeat(10)}${id}.pdf`,
      importedAt,
      summary: `摘要 ${id}：${"观测结果".repeat(2000)}`,
      pages: [{ page: 1, text: `首页 ${id}：${"测量方法".repeat(2000)}` }],
    };
  });
  for (const document of bibliography) {
    await writeFile(documentPath(dir, document.id), JSON.stringify(document));
  }
  const largeTopic = await createLearningTopic(dir, {
    title: "潮流观测文献综述",
    documentIds: bibliography.map(({ id }) => id),
  });
  const largeCourse = await openLesson({ topicId: largeTopic.id });
  for (const document of bibliography) {
    assert.ok(document.sourceUrl);
    assertExcerptContains(
      largeCourse.chapter.excerpt,
      document.title,
      document.sourceUrl,
      `摘要 ${document.id}：`,
      `首页 ${document.id}：`,
    );
  }

  const standalone = await openLesson({ origin: { documentId: pdf.id, page: 2 } });
  assert.equal(standalone.chapter.book, pdf.title);
  assert.ok(["第 2 页", pdf.title].includes(standalone.chapter.title));
  assertExcerptContains(standalone.chapter.excerpt, firstSummary, firstPage, pdf.pages[1].text, pdf.pages[2].text);
  assert.ok(!standalone.chapter.excerpt.includes(pdf.pages[3].text), "the PDF context included a nonadjacent page");
  assert.ok(!("topicId" in standalone.view), "standalone lessons should omit topicId");

  // Exercise the runtime default for a caller omitting the page.
  const originWithoutPage = { documentId: pdf.id } as Origin;
  const focused = await openLesson({ topicId: topic.id, origin: originWithoutPage });
  assert.equal(focused.chapter.book, pdf.title);
  assertExcerptContains(focused.chapter.excerpt, firstPage, pdf.pages[1].text);
  assert.ok(!focused.chapter.excerpt.includes(webText), "explicit PDF origin should take precedence over the topic bundle");
  assert.equal(focused.session.topicId, topic.id);
  assert.equal(focused.session.origin?.page, 1);
  assert.deepEqual(focused.view.readingOrigin, { documentId: pdf.id, page: 1, chapterTitle: focused.chapter.title });
  assert.equal((await listLearningTopics(dir)).find(({ id }) => id === topic.id)?.sessionId, focused.session.id);

  const count = modelPrompts.length;
  await assert.rejects(
    startStudy(dir, { mode: "lesson", goal, topicId: "topic-does-not-exist" }, { complete }),
    studyError(404, "找不到这个学习课题。"),
  );
  await assert.rejects(
    startStudy(dir, { mode: "lesson", goal, topicId: "../invalid" }, { complete }),
    studyError(400, "无效的学习课题。"),
  );
  for (const [documentId, status] of [
    [missingDocument, 404],
    [nonPdf.id, 404],
    ["doc-../invalid", 400],
  ] as const) {
    await assert.rejects(
      startStudy(dir, { mode: "lesson", goal, origin: { documentId, page: 1 } }, { complete }),
      studyError(status),
    );
  }
  // Out-of-bounds PDF page must reject with 404 before calling the model
  await assert.rejects(
    startStudy(dir, { mode: "lesson", goal, origin: { documentId: "doc-buoy", page: 99 } }, { complete }),
    studyError(404, "资料库里找不到这一页。"),
  );
  assert.equal(modelPrompts.length, count, "invalid requests should be rejected before calling the model");

  const removedTopic = await createLearningTopic(dir, { title: "开课期间删除的课题" });
  const sessionsBeforeDeletion = await listStudy(dir);
  await assert.rejects(
    startStudy(dir, { mode: "lesson", goal, topicId: removedTopic.id }, {
      complete: async (prompt) => {
        await deleteLearningTopic(dir, removedTopic.id);
        return complete(prompt);
      },
    }),
    studyError(404, "找不到这个学习课题。"),
  );
  assert.deepEqual(await listStudy(dir), sessionsBeforeDeletion, "failed topic attachment left an orphaned lesson");
} finally {
  await rm(dir, { recursive: true, force: true });
}
console.log("ok");
