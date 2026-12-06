import assert from "node:assert/strict";
import { extractFrontmatter, markdownPlainText, renderMarkdownHtml } from "./markdown-api.ts";

// 1. YAML Frontmatter extraction
const withFrontmatter = `---
title: "Agent Harness 深度笔记"
date: 2026-11-21
tags:
  - AI-Agent
  - "#Harness"
author: Peng
---

# Agent Harness 深度笔记

正文段落含 \`seen_tweet_ids.json\` 与 \`tool_call\`。
`;

const fm = extractFrontmatter(withFrontmatter);
assert.equal(fm.title, "Agent Harness 深度笔记");
assert.deepEqual(fm.tags, ["AI-Agent", "Harness"]);
assert.deepEqual(fm.meta, [
  { key: "date", value: "2026-11-21" },
  { key: "author", value: "Peng" },
]);

const skipped = renderMarkdownHtml(withFrontmatter, { skipFirstTitle: "Agent Harness 深度笔记" });
assert.doesNotMatch(skipped.html, /<h1/);
assert.equal(skipped.headings.length, 0);
assert.match(skipped.html, /<code>seen_tweet_ids\.json<\/code>/);

// Inline array tags in frontmatter + non-frontmatter leading horizontal rule
const inlineTags = extractFrontmatter("---\ntags: [llm, security]\n---\nHello");
assert.deepEqual(inlineTags.tags, ["llm", "security"]);
assert.equal(inlineTags.body, "Hello");

const hrAtTop = extractFrontmatter("---\n\n# Not Frontmatter");
assert.equal(hrAtTop.title, undefined);
assert.match(renderMarkdownHtml("---\n\n# Not Frontmatter").html, /^<hr>\n<h1 id="md-h-1">Not Frontmatter<\/h1>$/);

// 2. Real-world Chinese + English Daily Review sample (mirrors live 2026-11-21 clip)
const dailyReview = `# 2026-11-21 Daily Review

## 今日主题判断

**AI 竞争重心正从“单次模型智力”全面转向“工程外骨骼（Harness）”。**

## 信息摘要

- **OpenAI 反蒸馏**：[@OpenAI](https://x.com/OpenAI) ([原文](https://x.com/OpenAI/status/2123862344422088794)) 与 [@NFT_Chen (SuSu_酥酥👅)](https://x.com/NFT_Chen) ([解读](https://x.com/NFT_Chen/status/2123865545426850161)) 提到 \`seen_tweet_ids.json\` 和 tool_call 及 dair_ai。
- **无梯度权重自改写**：
  - \`Language Models Can Rewrite Their Own Weights\`（[arXiv:2611.21885](https://arxiv.org/abs/2611.21885)）
  - \`DriftGuard\`（[arXiv:2611.25583](https://arxiv.org/abs/2611.25583)）

## 深度吸收

1. **为什么“文字 CoT 变短”会倒逼监控重构？**
   不能再把正则读 \`<think>\` 当作唯一防线，必须前移到**工具入参分类器**。
2. **Agent 运行态转向 Schedule 驱动**
   由 Cron 定时触发。

## 行动项

- [ ] 探索 \`HKUDS/CLI-Anything\` 组织方式
- [x] 完成 \`twitter feed\` 差分去重验证

### 经验映射

| 新概念 | 像什么（旧经验） | 不像什么 | 关键差异 |
| :--- | :---: | ---: | :--- |
| **Looped Transformer** | **CPU 微码循环** | 简单堆深 | 权重不变（\`a|b\` 演示） |
| **工具参数审计门禁** | SQL 预编译 | 只审注释 | 落刀在 \`tool_call\` |

#### 产物索引

- **本地交付文件**：[2026-11-21-llm-brief-publish.md](2026-11-21-llm-brief-publish.md)
- **飞书 Portal**：[📑 全景总览](https://www.feishu.cn/docx/Yg5rd7gIGoP6lPxy7E6cOyB0n5p)
  - 核心专栏：https://www.feishu.cn/docx/CyqrdmjG8oHtErxpJm0cQMAVnqh

#### 30 秒口述版

> 今天的重心是 **Thinking Machines Lab 开源的 Inkling 2 Mini**。

---

\`\`\`ts
const ok = a < b && c > d;
\`\`\`
`;

const rendered = renderMarkdownHtml(dailyReview, { idPrefix: "clip-h-" });

// Headings & TOC
assert.equal(rendered.headings.length, 8);
assert.deepEqual(
  rendered.headings.map((h) => [h.level, h.id, h.text]),
  [
    [1, "clip-h-1", "2026-11-21 Daily Review"],
    [2, "clip-h-2", "今日主题判断"],
    [2, "clip-h-3", "信息摘要"],
    [2, "clip-h-4", "深度吸收"],
    [2, "clip-h-5", "行动项"],
    [3, "clip-h-6", "经验映射"],
    [4, "clip-h-7", "产物索引"],
    [4, "clip-h-8", "30 秒口述版"],
  ],
);

// Links with parentheses inside label & external rel/target
assert.match(
  rendered.html,
  /<a href="https:\/\/x\.com\/NFT_Chen" target="_blank" rel="noopener noreferrer">@NFT_Chen \(SuSu_酥酥👅\)<\/a>/,
);
assert.match(
  rendered.html,
  /\(<a href="https:\/\/x\.com\/OpenAI\/status\/2123862344422088794" target="_blank" rel="noopener noreferrer">原文<\/a>\)/,
);

// Underscore identifiers MUST NOT be mangled into <em>
assert.doesNotMatch(rendered.html, /<em>Chen<\/em>|<em>call<\/em>|<em>ai<\/em>|<em>tweet<\/em>/);
assert.match(rendered.html, /tool_call 及 dair_ai/);

// Nested lists
assert.match(rendered.html, /<li><p><strong>无梯度权重自改写<\/strong>：<\/p><ul><li><code>Language Models/);

// Ordered list with continuation line
assert.match(rendered.html, /<ol><li><strong>为什么“文字 CoT 变短”会倒逼监控重构？<\/strong><br>不能再把正则读 <code>&lt;think&gt;<\/code>/);

// Task list checkboxes
assert.match(rendered.html, /<ul class="md-task-list"><li class="md-task-item"><label class="md-task-label"><input type="checkbox" disabled><span>探索/);
assert.match(rendered.html, /<li class="md-task-item md-task-done"><label class="md-task-label"><input type="checkbox" disabled checked><span>完成/);

// GFM Table with alignment, bold, and pipe inside inline code
assert.match(rendered.html, /<div class="md-table-scroll"><table><thead><tr><th style="text-align:left">新概念<\/th><th style="text-align:center">像什么（旧经验）<\/th><th style="text-align:right">不像什么<\/th>/);
assert.match(rendered.html, /<td style="text-align:left">权重不变（<code>a\|b<\/code> 演示）<\/td>/);

// Relative .md file link rendered as safe chip (not broken link) + bare URL autolinked
assert.match(rendered.html, /<span class="md-file-ref" title="2026-11-21-llm-brief-publish\.md">2026-11-21-llm-brief-publish\.md<\/span>/);
assert.match(rendered.html, /<a href="https:\/\/www\.feishu\.cn\/docx\/CyqrdmjG8oHtErxpJm0cQMAVnqh" target="_blank" rel="noopener noreferrer">https:\/\/www\.feishu\.cn\/docx\/CyqrdmjG8oHtErxpJm0cQMAVnqh<\/a>/);

// Blockquote, HR, Fenced code block with data-lang (no extra text node)
assert.match(rendered.html, /<blockquote><p>今天的重心是 <strong>Thinking Machines Lab 开源的 Inkling 2 Mini<\/strong>。<\/p><\/blockquote>/);
assert.match(rendered.html, /<hr>/);
assert.match(rendered.html, /<pre class="md-code-block" data-lang="ts"><code>const ok = a &lt; b &amp;&amp; c &gt; d;<\/code><\/pre>/);

// 3. Heading offset clamping
const offset = renderMarkdownHtml("# Top\n###### Deep", { headingOffset: 1 });
assert.match(offset.html, /<h2 id="md-h-1">Top<\/h2>/);
assert.match(offset.html, /<h6 id="md-h-2">Deep<\/h6>/);

// 4. Strict XSS sanitization
const xss = renderMarkdownHtml(
  `<script>alert(1)</script> <img src=x onerror=alert(1)> [click](javascript:alert(1)) [bad](JAVASCRIPT:void(0)) [data](data:text/html,<script>1</script>) ![img](javascript:alert(1))`,
);
assert.doesNotMatch(xss.html, /<script|<img|<a\b|javascript:/i);
assert.match(xss.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
assert.match(xss.html, /&lt;img src=x onerror=alert\(1\)&gt;/);
assert.match(xss.html, /click bad data img/);

// 5. plainText matches rendered visible text (critical for assertQuoteOnPage highlight checks!)
const compactPlain = rendered.plainText.replace(/\s+/g, "");
assert.ok(compactPlain.includes("AI竞争重心正从“单次模型智力”全面转向“工程外骨骼（Harness）”。"));
assert.ok(compactPlain.includes("OpenAI反蒸馏：@OpenAI(原文)与@NFT_Chen(SuSu_酥酥👅)(解读)"));
assert.ok(compactPlain.includes("不能再把正则读<think>当作唯一防线"));
assert.ok(!compactPlain.includes("##"));
assert.ok(!compactPlain.includes("**"));

const snippet = markdownPlainText(dailyReview, 60);
assert.ok(snippet.length <= 61 && snippet.endsWith("…"));
assert.ok(!snippet.includes("#") && !snippet.includes("**"));

// 6. Italic / strikethrough / balanced parentheses in URL / escaped chars
const misc = renderMarkdownHtml(
  "Normal *italic* and _bounded_ and ***both*** and ~~old~~ and [Wiki](https://en.wikipedia.org/wiki/Foo_(bar)) and \\*literal\\*.",
);
assert.match(misc.html, /<em>italic<\/em>/);
assert.match(misc.html, /<em>bounded<\/em>/);
assert.match(misc.html, /<strong><em>both<\/em><\/strong>/);
assert.match(misc.html, /<del>old<\/del>/);
assert.match(misc.html, /href="https:\/\/en\.wikipedia\.org\/wiki\/Foo_\(bar\)"/);
assert.match(misc.html, /\*literal\*/);

console.log("markdown engine ok");
