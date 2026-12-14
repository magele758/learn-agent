const navigation = [
  ["home", "grid", "学习工作台"],
  ["library", "book", "阅读资料"],
  ["knowledge", "network", "知识图谱"],
  ["practice", "layers", "独立练习"],
  ["history", "clock", "学习记录"],
];

export function learnHtml(): string {
  const links = navigation
    .map(
      ([tab, icon, label]) =>
        `<a class="nav-link" data-tab="${tab}" aria-label="${label}" title="${label}" href="/learn${tab === "home" ? "" : `?tab=${tab}`}"><i data-icon="${icon}"></i><span>${label}</span></a>`,
    )
    .join("");
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#faf9f6">
<title>学习工作台 · Learn Agent</title>
<link rel="icon" href="/brand.svg" type="image/svg+xml">
<link rel="stylesheet" href="/workspace.css">
<link rel="stylesheet" href="/topic-studio.css">
<link rel="stylesheet" href="/session.css"><link rel="stylesheet" href="/knowledge-canvas.css"><link rel="stylesheet" href="/discovery.css">
<link rel="stylesheet" href="/desk.css"><link rel="stylesheet" href="/catalog.css"><link rel="stylesheet" href="/markdown.css"><link rel="stylesheet" href="/agent-home-bot.css">
</head>
<body>
<a class="skip" href="#desk">跳到学习内容</a>
<div class="app-shell">
  <aside class="sidebar" id="navigation">
    <div class="rail-head">
      <a class="brand" href="/learn" aria-label="Learn Agent 学习工作台" title="Learn Agent"><img src="/brand.svg" alt=""><strong>Learn Agent</strong></a>
      <button class="rail-close" type="button" aria-label="关闭导航"><i data-icon="close"></i></button>
    </div>
    <nav aria-label="学习导航">${links}</nav>
    <section class="rail-recent" aria-labelledby="recent-heading" hidden><h2 id="recent-heading">最近课程</h2><ul></ul></section>
    <a class="rail-settings" href="/learn?tab=knowledge&amp;settings=obsidian-folders" title="笔记库设置" aria-label="笔记库设置"><i data-icon="settings"></i><span>笔记库设置</span></a>
  </aside>
  <div class="page">
    <header class="topbar">
      <button class="menu-button" type="button" aria-expanded="false" aria-controls="navigation" aria-label="打开导航"><i data-icon="menu"></i></button>
      <button class="rail-toggle" type="button" aria-expanded="true" aria-controls="navigation" aria-label="收起侧栏" title="收起侧栏"><i data-icon="panel"></i></button>
      <b id="current-tab">学习工作台</b>
      <time id="today"></time>
    </header>
    <main id="desk" tabindex="-1" data-screen="desk"><h1>学习工作台</h1><p role="status">正在打开学习记录…</p></main>
  </div>
</div>
<button class="nav-backdrop" type="button" aria-label="关闭导航" hidden></button>
<script src="/markdown.js"></script><script src="/agent-home-bot.js"></script><script src="/reader-highlights.js"></script><script src="/topic-studio.js"></script><script src="/workspace.js"></script><script src="/obsidian-metadata.js"></script><script src="/obsidian-folders.js"></script><script src="/obsidian.js"></script><script src="/chapter-notes.js"></script><script src="/topic-graph.js"></script><script src="/discovery.js"></script><script src="/knowledge-canvas.js"></script><script src="/learn.js"></script>
</body></html>`;
}
