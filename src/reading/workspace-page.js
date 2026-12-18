"use strict";
var desk = document.getElementById("desk");
var sessionId, targetId, originDoc, originPage, originChapter;
var busy = false;
var currentView = null;
var cleanupClipReader = null;
var navNames = {
  home: "学习工作台",
  library: "阅读资料",
  knowledge: "知识图谱",
  practice: "独立练习",
  history: "学习记录",
  session: "学习会话",
};
var phaseNames = {
  probe: "起点诊断",
  plan: "确认路线",
  predict: "预测",
  check: "理解检查",
  repair: "补足前置",
  "lesson-end": "课程完成",
  problem: "独立作答",
  "practice-result": "查看反馈",
  "practice-end": "练习结束",
};
var statusNames = { unknown: "待验证", learning: "学习中", stable: "已巩固" };
var icons = {
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  settings: '<path d="M4 7h7m4 0h5M4 17h3m4 0h9"/><circle cx="13" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  web: '<circle cx="12" cy="12" r="8.5"/><ellipse cx="12" cy="12" rx="3.8" ry="8.5"/><path d="M3.5 12h17M5.5 7.2h13m-13 9.6h13"/>',
  grid: '<rect x="3.5" y="3.5" width="6.5" height="6.5" rx="1.5"/><rect x="14" y="3.5" width="6.5" height="6.5" rx="1.5"/><rect x="3.5" y="14" width="6.5" height="6.5" rx="1.5"/><rect x="14" y="14" width="6.5" height="6.5" rx="1.5"/>',
  book: '<path d="M3 5.5c3.4-1.1 6.4-.4 9 1.6 2.6-2 5.6-2.7 9-1.6v13c-3.4-1.1-6.4-.4-9 1.6-2.6-2-5.6-2.7-9-1.6zM12 7.1v13"/>',
  network:
    '<path d="m8 7 6.4 3.9M8.6 17.7l5.9-4.4"/><circle cx="6" cy="5.8" r="2.8"/><circle cx="17.5" cy="12" r="3"/><circle cx="6" cy="19" r="2.8"/>',
  layers: '<path d="m3.5 8.4 8.5-5 8.5 5-8.5 5zM3.5 12.3l8.5 5 8.5-5M3.5 16.4l8.5 5 8.5-5"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5.4l3.4 2"/>',
  drive: '<path d="M4 6h16v11H4zM8.5 20h7m-3.5-3v3"/>',
  panel: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.3"/><path d="M9 5v14"/>',
  menu: '<path d="M3 6h18M3 12h18M3 18h18"/>',
  calendar:
    '<rect x="3.5" y="5" width="17" height="15.5" rx="2.5"/><path d="M7.5 3v4.2M16.5 3v4.2M4 10h16"/>',
  arrow: '<path d="M4.5 12h15m-6-6 6 6-6 6"/>',
  diagonal: '<path d="M6 18 18 6M7 6h11v11"/>',
  pen: '<path d="m4 20 1.2-5L16.8 3.4a1.7 1.7 0 0 1 2.4 0l1.4 1.4a1.7 1.7 0 0 1 0 2.4L9 18.8zM14.7 5.5l3.8 3.8"/>',
  file: '<path d="M5 3.5h9l5 5V21H5zM14 4v5h4.5M8.5 13h7M8.5 16.5h5"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 5 5"/>',
  upload: '<path d="M12 16V3m-5 5 5-5 5 5M4 15v5h16v-5"/>',
  chevron: '<path d="m9 5 7 7-7 7"/>',
  leaf: '<path d="M4 18.7C2.8 7.6 10 4 20.5 3.5c-.3 10.7-5 16.8-14 15.6M4 21 15 9"/>',
  check: '<path d="m4.5 12 5 5L20 6.7"/>',
  play: '<path d="m7 4.5 12 7.5-12 7.5z"/>',
};
function h(tag, text) {
  var node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}
function element(tag, cls, text) {
  var node = h(tag, text);
  node.className = cls;
  return node;
}
function icon(name) {
  var node = element("span", "icon");
  node.setAttribute("aria-hidden", "true");
  node.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">' +
    icons[name] +
    "</svg>";
  return node;
}
function link(text, href, cls) {
  var node = element("a", cls || "", text);
  node.href = href;
  return node;
}
function button(label, onClick, quiet) {
  var node = h("button", label);
  node.type = "button";
  if (quiet) node.className = "quiet";
  node.addEventListener("click", onClick);
  return node;
}
function textLink(text, href) {
  var node = link(text, href, "text-link");
  node.append(icon("arrow"));
  return node;
}
function badge(text, cls) {
  return element("span", "badge " + (cls || ""), text);
}
function renderMarkdownBlock(source, options, cls) {
  var opts = options || {};
  var box = element("div", "md-body" + (opts.compact ? " md-compact" : "") + (cls ? " " + cls : ""));
  if (window.LearnMarkdown && typeof window.LearnMarkdown.renderInto === "function") {
    var result = window.LearnMarkdown.renderInto(box, source, opts);
    return { node: box, headings: result.headings || [], frontmatter: result.frontmatter || { tags: [], meta: [] }, plainText: result.plainText || "" };
  }
  box.append(h("p", String(source ?? "")));
  return { node: box, headings: [], frontmatter: { tags: [], meta: [] }, plainText: String(source ?? "") };
}
function markdownSnippet(source, maxLength) {
  if (window.LearnMarkdown && typeof window.LearnMarkdown.plainText === "function") {
    return window.LearnMarkdown.plainText(source, maxLength);
  }
  var clean = String(source ?? "").replace(/\s+/g, " ").trim();
  return maxLength && clean.length > maxLength ? clean.slice(0, maxLength).trimEnd() + "…" : clean;
}
function renderFrontmatterBar(frontmatter) {
  var tags = frontmatter?.tags || [];
  var meta = frontmatter?.meta || [];
  if (!tags.length && !meta.length) return null;
  var bar = element("div", "md-frontmatter");
  bar.setAttribute("aria-label", "文档属性");
  for (var item of meta.slice(0, 8)) {
    var pair = element("span", "md-frontmatter-meta");
    pair.append(h("strong", item.key), h("span", item.value));
    bar.append(pair);
  }
  for (var tag of tags.slice(0, 12)) {
    bar.append(element("span", "md-frontmatter-tag", "#" + tag));
  }
  return bar;
}
function tabUrl(tab) {
  return tab === "home" ? "/learn" : "/learn?tab=" + tab;
}
function requestId() {
  return "req-" + Math.random().toString(16).slice(2) + Date.now().toString(16);
}
async function readJson(response) {
  var text = await response.text();
  var payload;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = null;
  }
  return { ok: response.ok, status: response.status, text: text, payload: payload };
}
async function readData(path) {
  var result = await readJson(await fetch(path, { cache: "no-store" }));
  if (!result.ok || !result.payload) throw new Error("暂时无法读取数据");
  return result.payload;
}
function updateShell(tab) {
  document.body.dataset.tab = tab;
  document.getElementById("current-tab").textContent = navNames[tab];
  document.title = navNames[tab] + " · Learn Agent";
  document.querySelectorAll(".nav-link").forEach(function (item) {
    if (item.dataset.tab === tab) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  });
}
function setMenu(open) {
  document.body.classList.toggle("menu-open", open);
  document.querySelector(".page").inert = open;
  var menu = document.querySelector(".menu-button");
  menu.setAttribute("aria-expanded", String(open));
  menu.setAttribute("aria-label", open ? "关闭导航" : "打开导航");
  document.querySelector(".nav-backdrop").hidden = !open;
  if (open) document.querySelector(".sidebar .nav-link").focus();
}
async function refreshRailSessions() {
  const section = document.querySelector(".rail-recent");
  try {
    const rows = await readData("/api/learn/sessions");
    const items = rows.filter(row => row.mode === "lesson").slice(0, 4).map(row => {
      const item = h("li");
      const anchor = link(row.title, "/learn?session=" + encodeURIComponent(row.id), "rail-session");
      anchor.title = row.title;
      if (new URLSearchParams(location.search).get("session") === row.id) anchor.setAttribute("aria-current", "page");
      item.append(anchor);
      return item;
    });
    section.querySelector("ul").replaceChildren(...items);
    section.hidden = !items.length;
  } catch {
    section.hidden = true;
  }
}
function setupShell() {
  document.querySelectorAll("[data-icon]").forEach(function (item) {
    item.replaceWith(icon(item.dataset.icon));
  });
  var now = new Date();
  var time = document.querySelector("#today");
  time.dateTime = now.toLocaleDateString("sv-SE");
  time.textContent = now.toLocaleDateString("zh-CN", { month: "long", day: "numeric", weekday: "long" });
  const toggle = document.querySelector(".rail-toggle");
  function compactRail(compact) {
    document.body.classList.toggle("compact-rail", compact);
    toggle.setAttribute("aria-expanded", String(!compact));
    toggle.title = compact ? "展开侧栏" : "收起侧栏";
    toggle.setAttribute("aria-label", toggle.title);
    window.dispatchEvent(new Event("resize"));
  }
  try { compactRail(localStorage.getItem("learn-agent-compact-rail") === "1"); } catch {}
  toggle.onclick = () => {
    const compact = !document.body.classList.contains("compact-rail");
    compactRail(compact);
    try { localStorage.setItem("learn-agent-compact-rail", compact ? "1" : "0"); } catch {}
  };
  document.querySelector(".menu-button").onclick = function () {
    setMenu(!document.body.classList.contains("menu-open"));
  };
  document.querySelector(".rail-close").onclick = document.querySelector(".nav-backdrop").onclick = function () {
    setMenu(false);
    document.querySelector(".menu-button").focus();
  };
  document.addEventListener("keydown", function (e) {
    if (!document.body.classList.contains("menu-open")) return;
    if (e.key === "Escape") {
      setMenu(false);
      document.querySelector(".menu-button").focus();
    }
    if (e.key === "Tab") {
      var nodes = [...document.querySelectorAll(".sidebar a,.sidebar button")].filter(node => node.getClientRects().length);
      if (e.shiftKey && document.activeElement === nodes[0]) {
        e.preventDefault();
        nodes[nodes.length - 1].focus();
      }
      if (!e.shiftKey && document.activeElement === nodes[nodes.length - 1]) {
        e.preventDefault();
        nodes[0].focus();
      }
    }
  });
  matchMedia("(min-width: 901px)").addEventListener("change", function (e) {
    if (e.matches) setMenu(false);
  });
  void refreshRailSessions();
}
setupShell();
var stageInfo = {
  probe: ["先看看你已经会什么", "用自己的话作答，老师会根据你的理由安排这堂课。", 0],
  plan: ["确认学习路线", "查看每一步的前置知识，也可以告诉老师你想怎样调整。", 1],
  predict: ["先做一个预测", "先说出你的判断，再看这一小步的解释。", 2],
  check: ["换个情境检验理解", "读完解释，用同一个道理回答下面的问题。", 2],
  repair: ["补上卡住的一步", "先解决这个更小的问题，再回到原来的路线。", 2],
  "lesson-end": ["这一课学完了", "把本课命题收入图谱，就可以换个情境独立练习。", 3],
  problem: ["独立作答", "写下你的推理，交卷后查看反馈和解法。"],
  "practice-result": ["练习反馈", "对照解法，看看自己的推理在哪一步成立。"],
  "practice-end": ["这轮练习已结束", "你可以回到工作台，也可以选择下一组命题。"],
};
function screenFrame(kind, title) {
  desk.dataset.screen = kind;
  var info = stageInfo[kind];
  var head = element("header", "screen-head");
  var heading = element("h1", "screen-title", title || info[0]);
  head.append(heading, element("p", "screen-description", info[1]));
  var steps = h("ol");
  steps.className = "flow-steps";
  if (info.length > 2) {
    ["起点诊断", "规划路线", "逐步理解", "收成命题"].forEach(function (text, i) {
      var point = h("li", text);
      if (i === info[2]) point.setAttribute("aria-current", "step");
      if (i < info[2]) point.className = "done";
      steps.append(point);
    });
  } else {
    steps.hidden = true;
  }
  return { head: head, title: heading, steps: steps };
}
function intro(title, sub) {
  var header = element("header", "page-intro");
  header.append(h("h1", title), h("p", sub));
  desk.append(header);
  return header;
}
function sectionHead(title, action) {
  var head = element("div", "section-head");
  head.append(h("h2", title));
  if (action) head.append(action);
  return head;
}
function emptyState(iconName, title, detail) {
  var box = element("div", "empty-state");
  var copy = h("div");
  copy.append(h("h3", title), h("p", detail));
  box.append(icon(iconName), copy);
  return box;
}
function loadFailure(box, retry) {
  var notice = emptyState("clock", "暂时无法加载", "请检查连接，再试一次。");
  notice.append(button("重新加载", retry, true));
  box.replaceChildren(notice);
}
function waitLine() {
  var node = element("p", "muted", "正在读取…");
  node.setAttribute("role", "status");
  return node;
}
async function boot() {
  if (cleanupClipReader) {
    cleanupClipReader();
    cleanupClipReader = null;
  }
  var params = new URLSearchParams(location.search);
  sessionId = params.get("session");
  targetId = params.get("target");
  originDoc = params.get("doc");
  originPage = Number(params.get("page"));
  originChapter = originDoc && Number.isInteger(originPage) && originPage > 0 ? params.get("chapter") : null;
  var tab = params.get("tab") || "home";
  if (!Object.hasOwn(navNames, tab) || tab === "session") tab = "home";
  currentView = null;
  desk.replaceChildren();
  desk.dataset.screen = sessionId ? "loading" : tab;
  updateShell(sessionId ? "session" : tab);
  if (sessionId) {
    if (location.search !== "?session=" + encodeURIComponent(sessionId))
      history.replaceState(null, "", "/learn?session=" + encodeURIComponent(sessionId));
    desk.append(waitLine());
    await showSession();
  } else if (tab === "home") await showDesk();
  else if (tab === "library") await showLibrary();
  else if (tab === "history") await showHistory();
  else await showKnowledge(tab === "practice", params.get("claim"));
}
function renderGoal() {
  const section = element("section", "desk-composer");
  section.id = "new-course";
  const form = element("form", "desk-goal-form");
  const label = h("label", "学习目标");
  label.htmlFor = "goal";
  const field = h("textarea");
  field.id = "goal";
  field.rows = 2;
  field.required = true;
  field.placeholder = "写下你想通过这门课回答的问题";
  const targetBox = element("div", "target-box");
  targetBox.hidden = true;
  const pending = element("p", "form-status");
  pending.id = "feedback";
  pending.setAttribute("role", "status");
  const submit = element("button", "desk-primary", "开始学习");
  submit.type = "submit";
  submit.append(icon("arrow"));
  form.append(label, targetBox);
  if (originChapter) {
    const context = element("div", "chapter-origin");
    context.append(h("span", "本章原文"), link(originChapter, documentReaderUrl(originDoc, originPage)));
    form.append(context);
    if (!targetId) field.value = "我想理解「" + originChapter + "」这一章的核心思路。";
  }
  const example = button("填入示例", () => {
    field.value = "为什么大模型生成下一个词时，可以复用之前的 KV 缓存？";
    field.dispatchEvent(new Event("input"));
    field.focus();
  }, true);
  example.className = "desk-example";
  example.hidden = Boolean(targetId || originChapter);
  const commands = element("div", "desk-goal-commands");
  commands.append(example, submit);
  form.append(field, commands, pending);
  field.oninput = () => {
    field.setCustomValidity("");
    example.hidden = Boolean(field.value || targetId || originChapter);
  };
  field.onkeydown = event => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      form.requestSubmit();
    }
  };
  form.onsubmit = event => {
    event.preventDefault();
    if (field.value.trim()) startLesson(field.value.trim());
    else {
      field.setCustomValidity("请填写学习目标");
      field.reportValidity();
    }
  };
  section.append(form);
  return { section, field, targetBox };
}
function setTarget(goal, graph) {
  if (!targetId) return;
  var row = graph.propositions.find(function (p) {
    return p.id === targetId;
  });
  goal.targetBox.hidden = false;
  if (!row) {
    goal.targetBox.append(document.createTextNode("找不到这条命题，可以直接用自己的问题开课。"));
    targetId = null;
    return;
  }
  goal.targetBox.append(
    h("strong", "学习命题"),
    document.createTextNode(row.text),
    link("移除", "/learn", "text-link"),
  );
  if (!goal.field.value) goal.field.value = "怎样理解「" + row.text + "」？";
}
function deskDocumentName(title) {
  const abbreviation = title.match(/\(([A-Z][A-Z0-9-]{1,9})\)/);
  if (abbreviation) return abbreviation[1];
  return title.split(/\s+(?:\d+(?:\.\d+)*\b|[-–—|:]\s)/)[0];
}

// Show one connected neighborhood; every line corresponds to a cited relation in the topic.
function deskRelationFigure(topic, sources) {
  const adjacency = new Map();
  for (const edge of topic.connections || []) {
    if (!sources.has(edge.fromDocumentId) || !sources.has(edge.toDocumentId) || edge.fromDocumentId === edge.toDocumentId) continue;
    for (const [id, other] of [[edge.fromDocumentId, edge.toDocumentId], [edge.toDocumentId, edge.fromDocumentId]]) {
      if (!adjacency.has(id)) adjacency.set(id, new Map());
      adjacency.get(id).set(other, edge);
    }
  }
  const center = [...adjacency.keys()].sort((a,b) => adjacency.get(b).size - adjacency.get(a).size)[0];
  if (!center) return null;
  const neighbors = [...adjacency.get(center)].slice(0, 4);
  const figure = element("figure", "desk-figure");
  const heading = h("figcaption");
  heading.append(h("span", "资料关系"), link("完整图谱 ↗", window.LearnTopics.mapUrl(topic.id)));
  const map = element("div", "desk-diagram");
  const canvas = h("canvas");
  canvas.setAttribute("aria-hidden", "true");
  map.append(canvas);
  const source = sources.get(center);
  const hub = link("", documentReaderUrl(source.id), "desk-pin desk-hub");
  hub.style.setProperty("--x", "48%");
  hub.style.setProperty("--y", "46%");
  hub.title = source.title;
  hub.setAttribute("aria-label", "阅读 " + source.title);
  hub.append(element("i", "desk-point"), element("span", "desk-pin-name", deskDocumentName(source.title)));
  map.append(hub);
  const spots = [[22, 20], [78, 19], [78, 70], [18, 72]];
  if (neighbors.length === 2) spots[1] = [78, 68];
  const caption = element("div", "desk-citation");
  caption.setAttribute("aria-live", "polite");
  const choices = [];
  let selected = 0;
  function draw() {
    const width = map.clientWidth, height = map.clientHeight;
    if (!width || !height) return;
    const scale = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.scale(scale, scale);
    for (let i = 0; i < neighbors.length; i++) {
      ctx.beginPath();
      ctx.moveTo(width * .48, height * .46);
      ctx.lineTo(width * spots[i][0] / 100, height * spots[i][1] / 100);
      ctx.strokeStyle = i === selected ? "#91533d" : "#888a80";
      ctx.lineWidth = i === selected ? 1.2 : .8;
      ctx.stroke();
    }
  }
  function choose(i) {
    selected = i;
    choices.forEach((choice, pos) => choice.setAttribute("aria-pressed", String(pos === i)));
    const edge = neighbors[i][1];
    caption.replaceChildren();
    const url = window.LearnTopics.safeHref(edge.url);
    const evidence = url ? link(edge.label + " ↗", url) : h("strong", edge.label);
    if (url) {
      evidence.title = edge.quote;
      evidence.target = "_blank";
      evidence.rel = "noopener noreferrer";
    }
    caption.append(evidence, h("span", edge.reason));
    draw();
  }
  neighbors.forEach(([id, edge], i) => {
    const doc = sources.get(id);
    const pin = button("", () => choose(i), true);
    pin.className = "desk-pin";
    pin.title = doc.title;
    pin.setAttribute("aria-label", doc.title + " · " + edge.label);
    pin.style.setProperty("--x", spots[i][0] + "%");
    pin.style.setProperty("--y", spots[i][1] + "%");
    pin.append(element("i", "desk-point"), element("span", "desk-pin-name", deskDocumentName(doc.title)));
    choices.push(pin);
    map.append(pin);
  });
  figure.append(heading, map, caption);
  choose(0);
  const resize = new ResizeObserver(() => {
    if (figure.isConnected) draw(); else resize.disconnect();
  });
  resize.observe(map);
  return figure;
}
function deskMaterials(docs, topic, onAddMaterials) {
  const section = element("section", "desk-materials");
  section.append(sectionHead(topic ? "课题资料" : "最近资料", textLink("资料库", tabUrl("library"))));
  const stages = new Map();
  const orderedTopicDocIds = [];
  const seenDocIds = new Set();
  for (const stage of topic?.stages || []) {
    const stageTitle = typeof stage?.title === "string" ? stage.title.trim() : "";
    for (const id of stage?.documentIds || []) {
      if (stageTitle && !stages.has(id)) stages.set(id, stageTitle);
      if (!seenDocIds.has(id)) {
        seenDocIds.add(id);
        orderedTopicDocIds.push(id);
      }
    }
  }
  for (const id of topic?.documentIds || []) {
    if (!seenDocIds.has(id)) {
      seenDocIds.add(id);
      orderedTopicDocIds.push(id);
    }
  }
  const entries = topic ? orderedTopicDocIds.map(id => docs.get(id)).filter(Boolean) : [...docs.values()];
  const list = element("ul", "desk-material-list");
  for (const doc of (topic ? entries : entries.slice(0, 5))) {
    const web = doc.kind === "web";
    const md = doc.kind === "markdown";
    let page;
    if (!md) {
      try {
        const saved = Number(localStorage.getItem((web ? "learn-agent:web-chapter:" : "learn-agent:reader-page:") + doc.id));
        if (Number.isInteger(saved) && saved > 0 && saved <= doc.pageCount && doc.pageCount > 1) page = saved;
      } catch {}
    }
    const row = link("", documentReaderUrl(doc.id, page));
    const stageTitle = stages.get(doc.id);
    const metaNode = element("small", "desk-doc-meta");
    if (stageTitle) {
      metaNode.append(element("span", "desk-stage-tag", stageTitle));
      if (page) {
        metaNode.append(element("span", "desk-doc-progress", "第 " + page + (web ? " 章" : " 页")));
      }
    } else {
      metaNode.textContent = page ? "第 " + page + (web ? " 章" : " 页") : (web ? "网页" : md ? "Markdown" : "PDF");
    }
    row.append(element("span", "desk-doc-name", doc.title), metaNode, icon("diagonal"));
    const item = h("li"); item.append(row); list.append(item);
  }
  if (entries.length) section.append(list);
  else if (topic && typeof onAddMaterials === "function") {
    const emptyBox = element("div", "desk-empty-box");
    const addBtn = button("粘贴 arXiv / 添加资料", () => onAddMaterials(topic), true);
    addBtn.classList.add("desk-empty-action");
    emptyBox.append(element("p", "desk-empty", "这门课题还没有关联资料。"), addBtn);
    section.append(emptyBox);
  } else {
    section.append(element("p", "desk-empty", topic ? "这门课题还没有关联资料。" : "资料库中还没有文档。"));
  }
  return section;
}
function deskClipping(clip) {
  const section = element("section", "desk-clipping");
  section.append(sectionHead("最近剪藏"));
  if (!clip) {
    section.append(element("p", "desk-empty", "从 Chrome 保存到学习图谱的剪藏会出现在这里。"));
    return section;
  }
  const date = new Date(clip.createdAt);
  const origin = safeHostname(clip.url);
  const metadata = [origin, Number.isFinite(date.getTime()) && date.toLocaleDateString("zh-CN",{month:"short",day:"numeric"})].filter(Boolean);
  section.append(element("small", "desk-doc-meta", metadata.join(" / ")));
  section.append(link(clip.title, clipReaderUrl(clip.id), "desk-clip-title"));
  const excerpt = markdownSnippet(clip.quote || clip.content, 220);
  if (excerpt) {
    const quote = h("blockquote", excerpt);
    section.append(quote);
  }
  section.append(textLink("查看剪藏联系", window.LearnTopics.mapUrl(null, clip.id)));
  return section;
}
async function showDesk() {
  const initialQuery = new URLSearchParams(location.search);
  const initialHadTopicParam = initialQuery.has("topic");
  let selectedTopicId = initialQuery.get("topic") || null;
  let pendingOpenCreate = initialQuery.get("createTopic") === "1";
  let pendingOpenEdit = initialQuery.get("editTopic") === "1";

  const studio = window.LearnTopicStudio;
  const toolbar = element("div", "desk-bar");
  const barLeft = element("div", "desk-bar-left");
  const context = element("span", "desk-current-label", "当前学习");
  const topicSelect = element("select", "desk-topic-select");
  topicSelect.setAttribute("aria-label", "切换学习课题");
  topicSelect.hidden = true;
  barLeft.append(context, topicSelect);

  const barActions = element("div", "desk-bar-actions");
  const goal = renderGoal();
  let drawer = null;
  let batchPanel = null;
  let drawerMode = null;
  let latestCourses = [];
  let latestDocs = new Map();
  let currentTopic = null;

  function syncDeskUrl(nextTopicId, clearOneShot) {
    try {
      const url = new URL(location.href);
      if (nextTopicId) url.searchParams.set("topic", nextTopicId);
      else url.searchParams.delete("topic");
      if (clearOneShot) {
        url.searchParams.delete("createTopic");
        url.searchParams.delete("editTopic");
      }
      const next = url.pathname + url.search + url.hash;
      const current = location.pathname + location.search + location.hash;
      if (next !== current) history.replaceState(null, "", next);
    } catch {}
  }

  function closeGoal() {
    goal.section.hidden = true;
    newCourse.setAttribute("aria-expanded", "false");
  }

  function closeDrawer() {
    drawerMode = null;
    if (drawer) drawer.panel.hidden = true;
    if (newTopicBtn) newTopicBtn.setAttribute("aria-expanded", "false");
  }

  function openDrawer(mode, topicToEdit) {
    if (!drawer) return;
    closeGoal();
    batchPanel?.close();
    drawerMode = mode;
    drawer.update({
      mode,
      topic: mode === "edit" ? topicToEdit || currentTopic : null,
      documents: [...latestDocs.values()],
    });
    drawer.panel.hidden = false;
    if (newTopicBtn) newTopicBtn.setAttribute("aria-expanded", String(mode === "create"));
    drawer.focus();
    drawer.panel.scrollIntoView?.({ block: "nearest" });
  }

  function openBatchImport(topicId) {
    if (!batchPanel) return;
    closeGoal();
    closeDrawer();
    batchPanel.setTopics(latestCourses);
    batchPanel.open(topicId !== undefined ? topicId : (currentTopic?.id || ""));
    batchPanel.section.scrollIntoView?.({ block: "nearest" });
  }

  let newTopicBtn = null;
  if (studio && typeof studio.createTopicDrawer === "function") {
    drawer = studio.createTopicDrawer({
      mode: "create",
      topic: null,
      documents: [],
      onSaved: async function (savedTopic, meta) {
        window.LearnTopics?.invalidateTopics?.();
        if (savedTopic && savedTopic.id) {
          selectedTopicId = savedTopic.id;
          syncDeskUrl(selectedTopicId, true);
        }
        if (meta && meta.startLesson && savedTopic) {
          closeDrawer();
          await startTopicLesson(savedTopic);
          if (body.isConnected) await refresh();
          return;
        }
        const reportEl = drawer.panel.querySelector?.('[data-role="import-report"]');
        const hasImportWarning = Boolean(reportEl && !reportEl.hidden);
        if (!hasImportWarning) closeDrawer();
        await refresh();
      },
      onDeleted: async function (deletedTopicId) {
        window.LearnTopics?.invalidateTopics?.();
        closeDrawer();
        if (selectedTopicId === deletedTopicId) {
          const nextTopic = latestCourses.find(t => t.id !== deletedTopicId);
          selectedTopicId = nextTopic ? nextTopic.id : null;
        }
        syncDeskUrl(selectedTopicId, true);
        await refresh();
      },
      onClose: function () {
        closeDrawer();
      },
    });
    drawer.panel.id = drawer.panel.id || "desk-topic-drawer";
    drawer.panel.hidden = true;

    newTopicBtn = button("+ 新建课题", () => {
      if (drawer && !drawer.panel.hidden && drawerMode === "create") closeDrawer();
      else openDrawer("create");
    }, true);
    newTopicBtn.classList.add("desk-new-topic");
    newTopicBtn.setAttribute("aria-controls", drawer.panel.id);
    newTopicBtn.setAttribute("aria-expanded", "false");
    barActions.append(newTopicBtn);
  }

  if (studio && typeof studio.createBatchImportPanel === "function") {
    batchPanel = studio.createBatchImportPanel({
      topics: [],
      defaultTopicId: selectedTopicId || "",
      buttonLabel: "批量粘贴 / arXiv",
      onImported: async function (result) {
        window.LearnTopics?.invalidateTopics?.();
        if (result && result.topic && result.topic.id) {
          selectedTopicId = result.topic.id;
          syncDeskUrl(selectedTopicId, true);
        }
        await refresh();
      },
      onStartTopicLesson: function (topic) {
        void startTopicLesson(topic);
      },
    });
  }

  const newCourse = button("新建课程", () => {
    const open = goal.section.hidden;
    if (open) {
      closeDrawer();
      batchPanel?.close();
    }
    goal.section.hidden = !open;
    newCourse.setAttribute("aria-expanded", String(open));
    if (open) goal.field.focus();
  }, true);
  newCourse.prepend(icon("pen"));
  newCourse.setAttribute("aria-controls", goal.section.id);
  const openGoal = Boolean(targetId || originChapter || location.hash === "#goal");
  goal.section.hidden = !openGoal;
  newCourse.setAttribute("aria-expanded", String(openGoal));
  barActions.append(newCourse);
  toolbar.append(barLeft, barActions);

  topicSelect.addEventListener("change", () => {
    const nextId = topicSelect.value || null;
    if (nextId === selectedTopicId) return;
    selectedTopicId = nextId;
    syncDeskUrl(selectedTopicId, true);
    if (drawer && !drawer.panel.hidden && drawerMode === "edit") closeDrawer();
    void refresh();
  });

  const deskFeedback = element("p", "note desk-feedback");
  deskFeedback.setAttribute("role", "status");
  const body = element("div", "desk-content");
  body.append(waitLine());
  desk.append(toolbar, deskFeedback, goal.section);
  if (drawer) desk.append(drawer.panel);
  if (batchPanel) desk.append(batchPanel.section);
  desk.append(body);
  if (openGoal) goal.field.focus();
  if (targetId) readData("/api/learn/graph").then(graph => {
    if (goal.field.isConnected) setTarget(goal, graph);
  }).catch(() => { if (goal.field.isConnected) showNote("命题未能加载，请刷新重试。"); });

  let revision = 0;
  let initialSynced = false;
  async function refresh() {
    const request = ++revision;
    const [[sessions, topics, library, clips], queue] = await Promise.all([
      Promise.allSettled(["sessions","topics","library","clips"].map(key => readData("/api/learn/" + key))),
      readReviewQueue()
    ]);
    if (!body.isConnected || request !== revision) return;
    if (sessions.status === "rejected" && topics.status === "rejected" && library.status === "rejected") {
      loadFailure(body, refresh);
      return;
    }
    const rows = sessions.value || [];
    const courses = topics.value?.topics || [];
    const docs = new Map((library.value?.documents || []).map(doc => [doc.id, doc]));
    latestCourses = courses;
    latestDocs = docs;
    batchPanel?.setTopics(courses);

    const active = rows.find(r => !r.completed);
    const activeTopic = active ? courses.find(t => t.sessionId === active.id) : null;
    const matchedSelected = selectedTopicId ? courses.find(t => t.id === selectedTopicId) : null;
    const topic = matchedSelected || (active ? activeTopic : courses[0]) || null;
    currentTopic = topic;

    if (selectedTopicId && !matchedSelected) {
      selectedTopicId = topic ? topic.id : null;
      if (initialHadTopicParam || initialSynced) syncDeskUrl(selectedTopicId, false);
    } else if (!selectedTopicId && topic) {
      selectedTopicId = topic.id;
    }
    initialSynced = true;

    if (courses.length) {
      topicSelect.hidden = false;
      topicSelect.replaceChildren();
      if (active && !activeTopic) {
        const standaloneOption = h("option", "进行中的课程：" + (active.title || "当前课程"));
        standaloneOption.value = "";
        if (!topic) standaloneOption.selected = true;
        topicSelect.append(standaloneOption);
      }
      for (const course of courses) {
        const option = h("option", course.title || course.id);
        option.value = course.id;
        if (topic && course.id === topic.id) option.selected = true;
        topicSelect.append(option);
      }
      topicSelect.value = topic ? topic.id : "";
    } else {
      topicSelect.hidden = true;
      topicSelect.replaceChildren();
    }

    const lesson = topic
      ? (rows.find(r => r.id === topic.sessionId) ||
          (topic.sessionId && sessions.status !== "fulfilled"
            ? { id: topic.sessionId, title: topic.title, completed: false }
            : null))
      : (active || null);

    const spread = element("section", "desk-spread");
    const story = element("div", "desk-story");
    const title = topic?.title || lesson?.title;
    context.textContent = topic ? "当前课题" : lesson ? "最近的学习" : "学习桌";
    const heading = h("h1", title ? title.replace(/\s*学习课题$/, "") || title : "学习桌");
    if (heading.textContent.length > 24) heading.classList.add("desk-long-title");
    story.append(heading);
    if (topic?.goal && topic.goal !== topic.title) {
      const description = topic.goal.startsWith(topic.title) ? topic.goal.slice(topic.title.length).replace(/^[\s:：—-]+/, "") : topic.goal;
      if (description) story.append(element("p", "desk-brief", description));
    }

    const actions = element("div", "desk-actions");
    if (lesson) {
      const resume = link(lesson.completed ? "回顾课程" : "继续学习", "/learn?session=" + encodeURIComponent(lesson.id), "button desk-primary");
      resume.append(icon("arrow"));
      actions.append(resume);
      if (topic && phaseNames[lesson.kind]) {
        actions.append(element("span", "desk-session-step", phaseNames[lesson.kind]));
      }
      if (topic) {
        const secondary = element("div", "desk-secondary-actions");
        if (batchPanel) {
          const addMat = button("添加资料", () => openBatchImport(topic.id), true);
          addMat.classList.add("desk-action-quiet");
          secondary.append(addMat);
        }
        if (drawer) {
          const editBtn = button("整理课题", () => openDrawer("edit", topic), true);
          editBtn.classList.add("desk-action-quiet");
          secondary.append(editBtn);
        }
        secondary.append(textLink("课题图谱", window.LearnTopics.mapUrl(topic.id)));
        actions.append(secondary);
      }
    } else if (topic) {
      const startBtn = element("button", "desk-primary", "开始课题学习 →");
      startBtn.type = "button";
      startBtn.addEventListener("click", () => { void startTopicLesson(topic); });
      actions.append(startBtn);
      const secondary = element("div", "desk-secondary-actions");
      if (batchPanel) {
        const addMat = button("添加资料", () => openBatchImport(topic.id), true);
        addMat.classList.add("desk-action-quiet");
        secondary.append(addMat);
      }
      if (drawer) {
        const editBtn = button("整理课题", () => openDrawer("edit", topic), true);
        editBtn.classList.add("desk-action-quiet");
        secondary.append(editBtn);
      }
      secondary.append(textLink("打开课题图谱", window.LearnTopics.mapUrl(topic.id)));
      actions.append(secondary);
    } else {
      if (drawer) {
        const createPrimary = element("button", "desk-primary", "+ 新建学习课题");
        createPrimary.type = "button";
        createPrimary.addEventListener("click", () => openDrawer("create"));
        actions.append(createPrimary);
      }
      if (batchPanel) {
        const secondary = element("div", "desk-secondary-actions");
        const importCta = button("去批量导入论文", () => openBatchImport(""), true);
        importCta.classList.add("desk-action-quiet");
        secondary.append(importCta);
        actions.append(secondary);
      }
      if (!docs.size && sessions.status === "fulfilled" && !pendingOpenCreate && (!drawer || drawer.panel.hidden) && (!batchPanel || batchPanel.section.hidden)) {
        goal.section.hidden = false;
        newCourse.setAttribute("aria-expanded", "true");
      }
    }
    if (actions.childElementCount) story.append(actions);
    spread.append(story);
    const map = topic && deskRelationFigure(topic, docs);
    if (map) spread.append(map);
    spread.classList.toggle("has-diagram", Boolean(map));
    const lower = element("div", "desk-lower");
    if (library.status === "fulfilled") {
      lower.append(deskMaterials(docs, topic, batchPanel ? (targetTopic => openBatchImport(targetTopic.id)) : null));
    }
    if (clips.status === "fulfilled") lower.append(deskClipping(clips.value.clips[0]));
    body.replaceChildren(spread);
    const review = reviewStrip(queue);
    if (review) body.append(review);
    body.append(lower);
    if ([sessions, topics, library, clips].some(result => result.status === "rejected")) {
      const notice = element("div", "desk-load-note", "部分内容未能读取。");
      notice.append(button("重新加载", refresh, true));
      body.append(notice);
    }

    if (pendingOpenCreate) {
      pendingOpenCreate = false;
      pendingOpenEdit = false;
      syncDeskUrl(initialHadTopicParam ? selectedTopicId : null, true);
      if (drawer) openDrawer("create");
    } else if (pendingOpenEdit) {
      pendingOpenEdit = false;
      syncDeskUrl(topic ? topic.id : (initialHadTopicParam ? selectedTopicId : null), true);
      if (drawer && topic) openDrawer("edit", topic);
    }
  }
  body.addEventListener("refresh-desk-scope", () => {
    body.replaceChildren(waitLine());
    void refresh();
  });
  await refresh();
}
window.addEventListener("obsidian-scope-changed", () => {
  document.querySelector('#desk[data-screen="home"] .desk-content')?.dispatchEvent(new Event("refresh-desk-scope"));
});
function sessionRow(row) {
  var anchor = link("", "/learn?session=" + encodeURIComponent(row.id), "record-row");
  var mark = element("span", "record-icon");
  mark.append(icon(row.mode === "practice" ? "layers" : "book"));
  var detail = element("div", "record-info");
  var date = new Date(row.updatedAt);
  var meta = [row.mode === "practice" ? "练习" : "课程", phaseNames[row.kind] || "进行中"];
  if (Number.isFinite(date.getTime()))
    meta.push(
      date.toLocaleString("zh-CN", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }),
    );
  detail.append(h("strong", row.title), h("small", meta.join(" · ")));
  anchor.append(mark, detail);
  anchor.append(icon("chevron"));
  return anchor;
}
function searchBox(placeholder) {
  var box = element("label", "search-field");
  var input = h("input");
  input.type = "search";
  input.placeholder = placeholder;
  input.setAttribute("aria-label", placeholder);
  box.append(icon("search"), input);
  return { box: box, input: input };
}
function filters(entries, change) {
  var strip = element("div", "filter-strip");
  strip.setAttribute("role", "group");
  strip.setAttribute("aria-label", "筛选范围");
  entries.forEach(function (entry, i) {
    var btn = button(
      entry[1],
      function () {
        for (var other of strip.children) other.setAttribute("aria-pressed", String(other === btn));
        change(entry[0]);
      },
      true,
    );
    btn.setAttribute("aria-pressed", String(i === 0));
    strip.append(btn);
  });
  return strip;
}
async function showHistory() {
  desk.append(element("h1", "catalog-title", "学习记录"));
  var search = searchBox("搜索学习记录"),
    mode = "all",
    rows = [];
  var list = element("div", "journal-list");
  list.append(waitLine());
  var controls = element("div", "controls catalog-controls");
  controls.append(
    filters(
      [
        ["all", "全部"],
        ["lesson", "课程"],
        ["practice", "练习"],
      ],
      function (val) {
        mode = val;
        render();
      },
    ),
    search.box,
  );
  desk.append(controls, list);
  function render() {
    list.replaceChildren();
    var found = rows.filter(function (r) {
      return (
        (mode === "all" || r.mode === mode) &&
        r.title.toLowerCase().includes(search.input.value.trim().toLowerCase())
      );
    });
    var lastDay, group;
    for (var row of found) {
      var date = new Date(row.updatedAt);
      var valid = Number.isFinite(date.getTime());
      var day = valid ? date.toLocaleDateString("zh-CN", {year:"numeric", month:"long", day:"numeric"}) : "日期未知";
      if (lastDay !== day) {
        group = element("section", "journal-day");
        group.append(h("h2", day));
        list.append(group);
        lastDay = day;
      }
      var entry = link("", "/learn?session=" + encodeURIComponent(row.id), "journal-entry");
      var clock = element("time", "journal-clock", valid ? date.toLocaleTimeString("zh-CN", {hour:"2-digit", minute:"2-digit", hour12:false}) : "");
      if (valid) clock.dateTime = date.toISOString();
      entry.append(clock, h("strong", row.title), element("small", "journal-kind",
        (row.mode === "practice" ? "练习" : "课程") + " · " + (phaseNames[row.kind] || (row.completed ? "已完成" : "进行中"))));
      group.append(entry);
    }
    if (!found.length) {
      var empty = emptyState(
        "clock",
        rows.length ? "没有匹配的记录" : "还没有学习记录",
        rows.length ? "可以更换关键词或筛选范围。" : "写下一个问题，就能开始第一堂课。",
      );
      if (!rows.length) empty.append(textLink("去开课", "/learn#goal"));
      list.append(empty);
    }
  }
  search.input.oninput = render;
  async function load() {
    try {
      rows = await readData("/api/learn/sessions");
      if (list.isConnected) render();
    } catch {
      loadFailure(list, load);
    }
  }
  await load();
}
function safeHostname(raw) {
  if (typeof raw !== "string" || !raw.trim()) return "";
  try {
    return new URL(raw).hostname;
  } catch {
    return "";
  }
}
async function startLesson(goal) {
  var body = { mode: "lesson", goal: goal };
  if (targetId) body.targetId = targetId;
  if (originDoc && Number.isInteger(originPage) && originPage >= 1)
    body.origin = { documentId: originDoc, page: originPage };
  await startSession(body);
}
async function startTopicLesson(topic) {
  if (!topic || !topic.id) return;
  window.LearnTopics?.invalidateTopics?.();
  await startSession({
    mode: "lesson",
    goal: topic.goal || topic.title,
    topicId: topic.id,
  });
}
async function startPractice(ids) {
  if (ids.length) await startSession({ mode: "practice", propositionIds: ids.slice() });
}
async function startSession(body) {
  var entry = desk.firstElementChild;
  var response = await post("/api/learn/sessions", body);
  if (!response || !entry?.isConnected) return;
  if (!response.ok || !response.payload) return showNote(response.text || "创建失败，请重试。");
  if (body && body.topicId) window.LearnTopics?.invalidateTopics?.();
  history.pushState(null, "", "/learn?session=" + encodeURIComponent(response.payload.id));
  renderView(response.payload);
  void refreshRailSessions();
}

function reviewBadgeLabel(item) {
  if (item.priority === "urgent-repair") return item.calibration === "overconfident" ? "高把握答错" : "待纠偏重练";
  if (item.priority === "assisted-retest") return item.calibration === "fragile" ? "低把握待巩固" : "借助提示待复测";
  if (item.priority === "due-review") return "间隔到期";
  if (item.priority === "fresh-check") return item.isDue ? "已学待验" : "未练习";
  return "暂未到期";
}
async function readReviewQueue() {
  try {
    var queue = await readData("/api/learn/review-queue");
    if (queue && Array.isArray(queue.items)) return queue;
  } catch {}
  return { dueCount: 0, urgentCount: 0, items: [] };
}
function dueReviewItems(queue) {
  return queue.items.filter(function (item) {
    return item.isDue;
  });
}
function reviewBadge(item) {
  var node = element("span", "review-badge " + item.priority, reviewBadgeLabel(item));
  if (item.reason) node.title = item.reason;
  return node;
}
function reviewStart(label, queue) {
  var ids = dueReviewItems(queue)
    .slice(0, 5)
    .map(function (item) {
      return item.propositionId;
    });
  var start = button(label, function () {
    startPractice(ids);
  });
  start.classList.add("review-start");
  return start;
}
function reviewStrip(queue) {
  var due = dueReviewItems(queue);
  if (!due.length) return null;
  var strip = element("section", "desk-review");
  strip.setAttribute("aria-label", "今日待复练");
  var head = element("div", "desk-review-head");
  head.append(h("h2", "今日待复练（" + queue.dueCount + " 条）"), reviewStart("开始今日复练", queue));
  var list = element("ul", "desk-review-list");
  due.slice(0, 3).forEach(function (item) {
    var row = h("li");
    var label = typeof item.promptLabel === "string" && item.promptLabel ? item.promptLabel : "命题 #" + String(item.propositionId || "").slice(0, 8);
    row.append(element("span", "desk-review-text", label), reviewBadge(item));
    list.append(row);
  });
  var note = element("p", "form-status review-feedback");
  note.setAttribute("role", "status");
  strip.append(head, list, note);
  return strip;
}
function documentReaderUrl(id, page) {
  if (typeof id === "string" && id.startsWith("clip-")) return clipReaderUrl(id);
  var params = new URLSearchParams({ doc: id });
  if (Number.isInteger(page) && page > 0) params.set("page", String(page));
  return "/?" + params;
}

// Keep the site's ordering even when chapters and named groups sit at the same level.
function chapterGroups(chapters) {
  function group(title) {
    return { title, children: [], groups: new Map(), urls: [] };
  }
  var root = group("");
  for (var chapter of chapters) {
    var parent = root;
    parent.urls.push(chapter.url);
    for (var title of chapter.path) {
      if (!parent.groups.has(title)) {
        var child = group(title);
        parent.groups.set(title, child);
        parent.children.push(child);
      }
      parent = parent.groups.get(title);
      parent.urls.push(chapter.url);
    }
    parent.children.push(chapter);
  }
  return root;
}

function chapterSelector(preview, currentUrl, onImport) {
  var panel = element("fieldset", "chapter-selector");
  var title = h("legend", preview.title);
  var caption = h("p", "选择要学习的章节，可整组勾选。");
  var summary = element("div", "chapter-controls");
  var count = element("strong", "chapter-count");
  var selectAll = h("input");
  selectAll.type = "checkbox";
  var allLabel = element("label", "select-all");
  allLabel.append(selectAll, document.createTextNode("全选"));
  summary.append(allLabel, count);
  var tree = chapterGroups(preview.chapters);
  var selection = new Set(tree.urls.length <= preview.maxSelection ? tree.urls : []);
  if (tree.urls.includes(currentUrl)) selection.add(currentUrl);
  var bindings = [];
  var list = element("ul", "chapter-tree");
  list.setAttribute("aria-label", "网站章节目录");
  var actions = element("div", "chapter-actions");
  var note = element("span", "muted");
  var start = button("导入所选章节", function () {
    onImport(
      tree.urls.filter(function (url) {
        return selection.has(url);
      }),
    );
  });
  actions.append(note, start);
  panel.append(title, caption, summary, list, actions);

  function bindCheck(input, urls) {
    bindings.push({ input, urls });
    input.addEventListener("change", function () {
      for (var url of urls) {
        if (input.checked) selection.add(url);
        else selection.delete(url);
      }
      refresh();
    });
  }
  function refresh() {
    for (var binding of bindings) {
      var checked = binding.urls.filter(function (url) {
        return selection.has(url);
      }).length;
      binding.input.checked = checked > 0 && checked === binding.urls.length;
      binding.input.indeterminate = checked > 0 && checked < binding.urls.length;
    }
    count.textContent = "已选 " + selection.size + " / " + tree.urls.length + " 章";
    start.disabled = !selection.size || selection.size > preview.maxSelection;
    var exceedsLimit = selection.size > preview.maxSelection;
    note.textContent = exceedsLimit
      ? "每次最多导入 " + preview.maxSelection + " 章，请减少选择。"
      : preview.truncated
        ? "仅显示可识别的前 " + tree.urls.length + " 章。"
        : tree.urls.length > preview.maxSelection
          ? "每次最多导入 " + preview.maxSelection + " 章，可分次补充。"
          : "";
  }
  function appendNodes(parent, items, depth) {
    for (var item of items) {
      var row = h("li");
      var check = h("input");
      check.type = "checkbox";
      if (item.url) {
        var label = element("label", "chapter-leaf");
        bindCheck(check, [item.url]);
        label.append(check, h("span", item.title));
        if (item.url === currentUrl) label.append(element("small", "chapter-current", "粘贴的章节"));
        row.append(label);
      } else {
        var details = h("details");
        var heading = h("summary");
        heading.append(h("span", item.title), h("small", String(item.urls.length) + " 章"));
        var nested = h("ul");
        details.append(heading, nested);
        details.open = item.urls.includes(currentUrl) || (depth === 0 && items.length === 1);
        appendNodes(nested, item.children, depth + 1);
        bindCheck(check, item.urls);
        check.setAttribute("aria-label", "选择「" + item.title + "」整组章节");
        row.className = "chapter-group";
        row.append(check, details);
      }
      parent.append(row);
    }
  }
  bindCheck(selectAll, tree.urls);
  appendNodes(list, tree.children, 0);
  refresh();
  return {
    panel,
    selectOnly: function (urls) {
      selection = new Set(urls);
      refresh();
    },
  };
}

function websiteImport(onSaved) {
  var section = element("section", "web-import");
  section.hidden = true;
  section.id = "web-import";
  var toggle = button("导入网站", function () {
    openPanel(section.hidden);
  });
  toggle.prepend(icon("web"));
  toggle.setAttribute("aria-controls", section.id);
  toggle.setAttribute("aria-expanded", "false");
  var heading = element("div", "web-import-heading");
  var close = button(
    "收起",
    function () {
      openPanel(false);
    },
    true,
  );
  heading.append(h("h2", "导入文档网站"), close);
  var form = element("form", "url-import-form");
  var label = h("label", "文档网址");
  var urlInput = h("input");
  urlInput.id = "web-doc-url";
  urlInput.type = "url";
  urlInput.placeholder = "https://…";
  urlInput.required = true;
  urlInput.autocomplete = "url";
  label.htmlFor = urlInput.id;
  var scan = h("button", "读取目录");
  scan.type = "submit";
  var field = element("div", "url-input-row");
  field.append(urlInput, scan);
  form.append(label, field);
  var status = element("p", "web-import-status");
  status.setAttribute("role", "status");
  var results = element("div", "web-import-results");
  section.append(heading, form, status, results);
  var preview;
  var selector;
  var pendingPreview;
  var importing = false;

  function openPanel(open) {
    if (importing) return;
    if (!open && pendingPreview) pendingPreview.abort();
    section.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    if (open) urlInput.focus();
    else toggle.focus();
  }
  function reset() {
    if (pendingPreview) pendingPreview.abort();
    preview = null;
    selector = null;
    results.replaceChildren();
    status.textContent = "";
    urlInput.setCustomValidity("");
  }
  async function submit(endpoint, body, signal) {
    var result = await readJson(
      await fetch("/api/learn/library/web/" + endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal,
      }),
    );
    if (!result.ok)
      throw new Error(
        result.payload?.error || result.payload?.message || result.text || "请求失败，请重试。",
      );
    return result.payload;
  }
  function showError(error) {
    status.textContent = error instanceof TypeError ? "连接失败，请检查网络后重试。" : error.message;
    status.dataset.state = "error";
  }
  urlInput.addEventListener("input", reset);
  form.addEventListener("submit", async function (event) {
    event.preventDefault();
    if (importing) return;
    reset();
    var source = new URL(urlInput.value);
    if (!["http:", "https:"].includes(source.protocol)) {
      urlInput.setCustomValidity("请输入 http 或 https 开头的文档网址。");
      urlInput.reportValidity();
      return;
    }
    source.hash = "";
    var controller = new AbortController();
    pendingPreview = controller;
    scan.disabled = true;
    status.dataset.state = "pending";
    status.textContent = "正在读取网站目录…";
    try {
      var found = await submit("preview", { url: source.href }, controller.signal);
      if (controller.signal.aborted || !section.isConnected) return;
      if (!found?.chapters?.length) throw new Error("未找到可导入的章节，请尝试文档首页或其中一章。");
      preview = found;
      selector = chapterSelector(found, found.url, importSelection);
      results.replaceChildren(selector.panel);
      status.textContent = "";
    } catch (error) {
      if (!controller.signal.aborted) showError(error);
    } finally {
      if (pendingPreview === controller) {
        pendingPreview = null;
        scan.disabled = false;
        if (controller.signal.aborted) status.textContent = "";
      }
    }
  });
  async function importSelection(chapterUrls) {
    if (importing || !preview || !chapterUrls.length) return;
    importing = true;
    section.setAttribute("aria-busy", "true");
    selector.panel.disabled = true;
    toggle.disabled = close.disabled = scan.disabled = urlInput.disabled = true;
    status.dataset.state = "pending";
    status.textContent = "正在读取所选的 " + chapterUrls.length + " 章并保存正文…";
    try {
      var result = await submit("import", { url: preview.url, chapterUrls });
      if (!section.isConnected) return;
      if (!result?.document?.id) throw new Error("未取得导入结果，请刷新书架后重试。");
      var failures = result.failures || [];
      await onSaved(result, chapterUrls.length);
      if (failures.length) {
        selector.selectOnly(
          failures.map(function (entry) {
            return entry.url;
          }),
        );
        status.dataset.state = "error";
        status.textContent = "已选中 " + failures.length + " 个未成功的章节，可再次导入。";
      } else {
        reset();
        urlInput.value = "";
        section.hidden = true;
        toggle.setAttribute("aria-expanded", "false");
      }
    } catch (error) {
      showError(error);
    } finally {
      importing = false;
      section.removeAttribute("aria-busy");
      if (selector) selector.panel.disabled = false;
      toggle.disabled = close.disabled = scan.disabled = urlInput.disabled = false;
      if (section.hidden) toggle.focus();
    }
  }
  return { section, toggle };
}

function clipReaderUrl(id) {
  return "/learn?" + new URLSearchParams({ tab: "library", clip: id });
}

function buildClipToc(headings) {
  if (!headings || headings.length < 3) return null;
  var aside = element("aside", "clip-toc");
  var details = element("details", "clip-toc-box");
  details.open = !matchMedia("(max-width: 1080px)").matches;
  var summary = h("summary");
  summary.append(h("span", "文章目录"), element("small", "clip-toc-count", headings.length + " 节"));
  var nav = h("nav");
  nav.setAttribute("aria-label", "文章目录");
  var list = element("ul", "clip-toc-list");
  var minLevel = Math.min(...headings.map(function (item) { return item.level; }));
  for (var item of headings) {
    var depth = Math.min(3, Math.max(0, item.level - minLevel));
    var li = element("li", "clip-toc-depth-" + depth);
    var anchor = link(item.text, "#" + item.id);
    anchor.dataset.headingId = item.id;
    li.append(anchor);
    list.append(li);
  }
  nav.append(list);
  details.append(summary, nav);
  aside.append(details);
  nav.addEventListener("click", function (event) {
    var targetLink = event.target.closest("a[data-heading-id]");
    if (!targetLink) return;
    var headingEl = document.getElementById(targetLink.dataset.headingId);
    if (!headingEl) return;
    event.preventDefault();
    headingEl.scrollIntoView({ behavior: "smooth", block: "start" });
    if (matchMedia("(max-width: 1080px)").matches) details.open = false;
  });
  return aside;
}

async function showClip(id) {
  var area = element("article", "clip-reader");
  desk.append(area);
  try {
    var response = await readData("/api/learn/clips/" + encodeURIComponent(id));
    if (!area.isConnected) return;
    var clip = response.clip;
    var query = new URLSearchParams(location.search);
    var openAt = query.get("at") || "";
    var clipSession = query.get("session") || "";
    var header = element("header", "clip-header");
    var titleHeading = h("h1", clip.title);
    header.append(link("← 网页剪藏", "/learn?tab=library&shelf=clips", "text-link"), titleHeading);
    var byline = element("div", "clip-actions");
    var source = textLink("打开来源网页 ↗", clip.url);
    source.target = "_blank";
    source.rel = "noopener noreferrer";
    var studyClipHref = "/learn?" + new URLSearchParams({ doc: clip.id, page: "1", chapter: clip.title }).toString();
    var notesToggle = h("button");
    notesToggle.type = "button";
    notesToggle.id = "notes-toggle";
    notesToggle.className = "quiet clip-notes-toggle";
    notesToggle.setAttribute("aria-expanded", "false");
    notesToggle.setAttribute("aria-controls", "notes-panel");
    var notesCount = h("span", "…");
    notesCount.id = "notes-count";
    notesToggle.append(document.createTextNode("批注 "), notesCount);
    byline.append(
      source,
      textLink("在图谱中查看剪藏", window.LearnTopics.mapUrl(null, clip.id)),
      textLink("学这篇剪藏", studyClipHref),
    );
    if (clipSession) {
      byline.append(link("回到会话", "/learn?session=" + encodeURIComponent(clipSession), "text-link"));
    }
    byline.append(h("span", new Date(clip.createdAt).toLocaleDateString("zh-CN")), notesToggle);
    var tip = element("p", "clip-selection-tip");
    var pen = h("span", "✎");
    pen.setAttribute("aria-hidden", "true");
    tip.append(pen, document.createTextNode(" 选中原文即可写批注或提问"));
    header.append(byline, tip);
    var rail = element("div", "clip-tab-rail");
    rail.id = "tab-rail";
    rail.setAttribute("role", "group");
    rail.setAttribute("aria-label", "本篇批注");
    var readerMessage = element("div", "clip-reader-message");
    readerMessage.id = "reader-message";
    readerMessage.setAttribute("role", "status");
    area.append(header, rail);

    var main = element("div", "clip-main");
    var selectableRoots = [titleHeading];
    var toc = null;
    if (clip.quote) {
      var quoteSec = element("section", "clip-section");
      quoteSec.append(element("h2", "clip-section-title", "选中的原文"));
      var quoteBox = element("blockquote", "clip-quote-box");
      var quoteNode = renderMarkdownBlock(clip.quote, { compact: true, idPrefix: "clip-q-" }).node;
      quoteBox.append(quoteNode);
      quoteSec.append(quoteBox);
      main.append(quoteSec);
      selectableRoots.push(quoteNode);
    }
    if (clip.note) {
      var noteSec = element("section", "clip-section");
      noteSec.append(element("h2", "clip-section-title", "剪藏备注"));
      var noteBox = element("div", "clip-note-box");
      var noteNode = renderMarkdownBlock(clip.note, { compact: true, idPrefix: "clip-n-" }).node;
      noteBox.append(noteNode);
      noteSec.append(noteBox);
      main.append(noteSec);
      selectableRoots.push(noteNode);
    }
    if (clip.content && clip.content !== clip.quote) {
      var contentSec = element("section", "clip-section clip-content-section");
      if (clip.quote || clip.note) contentSec.append(element("h2", "clip-section-title", "保存的正文"));
      var rendered = renderMarkdownBlock(clip.content, { idPrefix: "clip-h-", skipFirstTitle: clip.title }, "clip-markdown");
      var fmBar = renderFrontmatterBar(rendered.frontmatter);
      if (fmBar) contentSec.append(fmBar);
      contentSec.append(rendered.node);
      main.append(contentSec);
      selectableRoots.push(rendered.node);
      toc = buildClipToc(rendered.headings);
    }

    var candidates = element("section", "clip-review clip-reader-review");
    main.append(candidates);
    void window.LearnTopics.forClip(candidates, clip);
    main.append(textLink("用这条剪藏发现联系 →", "/learn?" + new URLSearchParams({ tab: "knowledge", view: "discoveries", clip: id })));
    main.append(readerMessage);

    if (toc) {
      area.classList.add("has-toc");
      var grid = element("div", "clip-body-grid");
      grid.append(toc, main);
      area.append(grid);
    } else {
      area.append(main);
    }

    if (window.LearnHighlights && typeof window.LearnHighlights.mountClipReader === "function") {
      cleanupClipReader = window.LearnHighlights.mountClipReader({
        documentId: clip.id,
        title: clip.title,
        roots: selectableRoots,
        notesToggle: notesToggle,
        notesCount: notesCount,
        rail: rail,
        message: readerMessage,
        openAnnotationId: openAt,
        sessionId: clipSession,
      });
    }
  } catch {
    area.replaceChildren(h("p", "这条剪藏暂时无法在当前设备打开。"), textLink("返回网页剪藏", "/learn?tab=library&shelf=clips"));
  }
}

async function showClipShelf(host, search, count) {
  host.replaceChildren(waitLine());
  try {
    var clips = (await readData("/api/learn/clips")).clips;
    if (!host.isConnected) return;
    var limit = 20;
    function render() {
      host.replaceChildren();
      var term = search.input.value.trim().toLowerCase();
      var matches = clips.filter(c => [c.title, c.url, c.quote, c.note, c.content].join(" ").toLowerCase().includes(term));
      count.textContent = term ? matches.length + " / " + clips.length : String(clips.length);
      for (var clip of matches.slice(0, limit)) {
        var row = link("", clipReaderUrl(clip.id), "clip-catalog-entry");
        var excerpt = markdownSnippet(clip.quote || clip.content, 240);
        var source = new URL(clip.url).hostname;
        var date = new Date(clip.createdAt);
        var meta = element("small", "catalog-meta", source);
        if (Number.isFinite(date.getTime())) meta.append(document.createTextNode(" · " + date.toLocaleDateString("zh-CN")));
        if (clip.annotationCount > 0) meta.append(document.createTextNode(" · " + clip.annotationCount + " 条批注"));
        row.append(meta, h("strong", clip.title));
        if (excerpt) row.append(h("p", excerpt));
        host.append(row);
      }
      if (!matches.length) host.append(emptyState("file", clips.length ? "没有匹配的剪藏" : "还没有网页剪藏",
        clips.length ? "试试其他标题或原文关键词。" : "在 Chrome 的剪藏窗口选择「保存到学习图谱」。"));
      if (matches.length > limit) host.append(button("显示更多剪藏", function () { limit += 20; render(); }, true));
    }
    search.input.oninput = function () { limit = 20; render(); };
    render();
  } catch {
    loadFailure(host, () => showClipShelf(host, search, count));
  }
}

async function showLibrary() {
  var query = new URLSearchParams(location.search);
  var clipId = query.get("clip");
  if (clipId) return showClip(clipId);
  var clips = query.get("shelf") === "clips";
  var header = element("header", "catalog-head");
  header.append(element("h1", "catalog-title", "阅读资料"));
  var search = searchBox(clips ? "搜索剪藏标题或原文" : "搜索书名或来源");
  var nav = element("nav", "catalog-tabs");
  nav.setAttribute("aria-label", "资料分类");
  var docsLink = link("文档", tabUrl("library")), clipsLink = link("网页剪藏", tabUrl("library") + "&shelf=clips");
  nav.append(docsLink, clipsLink);
  var active = clips ? clipsLink : docsLink;
  active.setAttribute("aria-current", "page");
  var count = element("span", "catalog-count");
  active.append(count);
  var toolbar = element("div", "catalog-controls");
  toolbar.append(nav, search.box);
  var list = element("div", "catalog-list");
  list.append(waitLine());
  desk.append(header);
  if (clips) {
    desk.append(toolbar, list);
    await showClipShelf(list, search, count);
    return;
  }
  var deepBatch = query.get("batch") === "1";
  var deepTopicId = query.get("topic") || "";
  var deepBatchHandled = false;
  var batchPanel = window.LearnTopicStudio?.createBatchImportPanel?.({
    topics: [],
    defaultTopicId: deepTopicId,
    buttonLabel: "批量粘贴 / arXiv",
    onImported: async function (result) {
      window.LearnTopics?.invalidateTopics?.();
      if (result && result.succeededCount > 0) search.input.value = "";
      await load();
    },
    onStartTopicLesson: function (topic) {
      void startTopicLesson(topic);
    },
  }) || null;
  if (batchPanel) {
    batchPanel.toggle.classList.remove("quiet");
    batchPanel.toggle.classList.add("catalog-batch-primary");
  }
  var upload = button(
    "导入 PDF",
    function () {
      picker.click();
    },
    true,
  );
  upload.prepend(icon("upload"));
  var picker = h("input");
  picker.type = "file";
  picker.accept = ".pdf,application/pdf";
  picker.multiple = true;
  picker.hidden = true;
  var uploadMd = button(
    "导入 Markdown",
    function () {
      mdPicker.click();
    },
    true,
  );
  uploadMd.prepend(icon("file"));
  var mdPicker = h("input");
  mdPicker.type = "file";
  mdPicker.accept = ".md,.markdown,text/markdown,text/plain";
  mdPicker.multiple = true;
  mdPicker.hidden = true;
  var website = websiteImport(async function (result, requestedCount) {
    var doc = result.document;
    search.input.value = "";
    var failures = result.failures || [];
    feedback.replaceChildren();
    var summary = failures.length
      ? "所选 " + requestedCount + " 章中有 " + failures.length + " 章导入失败。"
      : result.alreadyImported
        ? "所选章节已在书架中。"
        : "已保存所选章节。";
    feedback.append(
      h("span", summary + "「" + doc.title + "」现有 " + doc.pageCount + " 章。"),
      textLink("打开阅读", documentReaderUrl(doc.id, result.entryPage)),
    );
    if (failures.length) {
      var detail = h("details");
      detail.append(h("summary", "查看失败章节"));
      var items = h("ul");
      for (var failed of failures) items.append(h("li", failed.title + " · " + failed.reason));
      detail.append(items);
      feedback.append(detail);
    }
    await load();
  });
  website.toggle.classList.add("quiet");
  var imports = element("div", "catalog-imports");
  if (batchPanel) imports.append(batchPanel.toggle);
  imports.append(website.toggle, upload, uploadMd);
  header.append(imports, picker, mdPicker);
  var feedback = element("div", "form-status library-feedback note");
  feedback.setAttribute("role", "status");
  if (batchPanel) desk.append(batchPanel.section);
  desk.append(website.section, feedback, toolbar, list);
  var documents = [];
  var topics = [];
  var docTopicsMap = new Map();
  var loadRevision = 0;
  function rebuildDocTopicsMap() {
    docTopicsMap = new Map();
    for (var topicItem of topics) {
      if (!topicItem || !topicItem.id || !Array.isArray(topicItem.documentIds)) continue;
      for (var docId of topicItem.documentIds) {
        if (!docTopicsMap.has(docId)) docTopicsMap.set(docId, []);
        docTopicsMap.get(docId).push(topicItem);
      }
    }
  }
  async function load() {
    var req = ++loadRevision;
    var [libRes, topicRes] = await Promise.allSettled([
      readData("/api/learn/library"),
      readData("/api/learn/topics"),
    ]);
    if (!list.isConnected || req !== loadRevision) return;
    if (libRes.status === "rejected") {
      loadFailure(list, load);
      return;
    }
    documents = libRes.value?.documents || [];
    if (topicRes.status === "fulfilled") {
      topics = topicRes.value?.topics || [];
      rebuildDocTopicsMap();
      batchPanel?.setTopics(topics);
    }
    render();
    if (deepBatch && !deepBatchHandled && batchPanel) {
      deepBatchHandled = true;
      batchPanel.open(deepTopicId || undefined);
    }
  }
  function render() {
    list.replaceChildren();
    var needle = search.input.value.trim().toLowerCase();
    var found = documents.filter(function (d) {
      if (!needle) return true;
      var belongingTopics = docTopicsMap.get(d.id) || [];
      return (
        d.title.toLowerCase().includes(needle) ||
        (d.sourceUrl || "").toLowerCase().includes(needle) ||
        (d.sourceName || "").toLowerCase().includes(needle) ||
        belongingTopics.some(function (t) {
          return (t.title || "").toLowerCase().includes(needle);
        })
      );
    });
    count.textContent = needle ? found.length + " / " + documents.length : String(documents.length);
    if (found.length) {
      var columns = element("div", "catalog-columns");
      columns.setAttribute("aria-hidden", "true");
      columns.append(h("span", "书名与来源"), h("span", "篇幅"), h("span", "批注"));
      list.append(columns);
    }
    for (var doc of found) {
      var isWeb = doc.kind === "web";
      var isMd = doc.kind === "markdown";
      var node = link("", documentReaderUrl(doc.id), "catalog-entry");
      var data = element("div", "catalog-book");
      var originLabel = isWeb
        ? safeHostname(doc.sourceUrl) || doc.sourceUrl || "网页文档"
        : isMd
          ? "Markdown · " + (doc.sourceName || "文档")
          : "PDF 文档";
      var extentLabel = isWeb
        ? doc.pageCount + " 章"
        : isMd
          ? doc.headingCount
            ? doc.headingCount + " 节"
            : "Markdown"
          : doc.pageCount + " 页";
      var metaLine = element("div", "catalog-book-meta");
      metaLine.append(h("small", originLabel));
      var docTopics = docTopicsMap.get(doc.id) || [];
      if (docTopics.length) {
        for (var topicTag of docTopics.slice(0, 3)) {
          metaLine.append(element("span", "catalog-topic-tag", topicTag.title || topicTag.id));
        }
        if (docTopics.length > 3) {
          metaLine.append(element("span", "catalog-topic-tag catalog-topic-more", "+" + (docTopics.length - 3)));
        }
      }
      data.append(h("strong", doc.title), metaLine);
      var annotations = element("span", "catalog-annotations", doc.annotationCount + " 条批注");
      node.append(data, element("span", "catalog-extent", extentLabel), annotations);
      list.append(node);
    }
    if (!found.length)
      list.append(
        emptyState(
          "book",
          documents.length ? "没有匹配的资料" : "书架还是空的",
          documents.length ? "试试书名中的其他关键词。" : "导入一个文档网址、一份 PDF 或 Markdown 文件，就能从原文开始学习。",
        ),
      );
  }
  search.input.oninput = render;
  async function uploadSelectedFiles(fileList, kind) {
    var files = Array.from(fileList || []);
    if (!files.length) return;
    var isMdKind = kind === "markdown";
    var maxBytes = isMdKind ? 8 * 1024 * 1024 : 32 * 1024 * 1024;
    var contentType = isMdKind ? "text/markdown; charset=utf-8" : "application/pdf";
    function validateFile(file, isBatch) {
      if (isMdKind && !/\.(?:md|markdown)$/i.test(file.name)) {
        return isBatch ? "不是 .md / .markdown 文件" : "请选择 .md 或 .markdown 文件。";
      }
      if (file.size > maxBytes) {
        return isBatch
          ? "超过 " + (isMdKind ? "8 MiB" : "32 MiB") + " 限制"
          : "请选择 " + (isMdKind ? "8 MiB 以内的 Markdown 文件。" : "32 MiB 以内的 PDF。");
      }
      return "";
    }
    if (files.length === 1) {
      var single = files[0];
      var singleError = validateFile(single, false);
      if (singleError) {
        feedback.textContent = singleError;
        return;
      }
      upload.disabled = true;
      uploadMd.disabled = true;
      feedback.textContent = "正在导入并解析「" + single.name + "」…";
      try {
        var response = await readJson(
          await fetch("/api/learn/library?name=" + encodeURIComponent(single.name), {
            method: "POST",
            headers: { "Content-Type": contentType },
            body: single,
          }),
        );
        if (!list.isConnected) return;
        if (!response.ok || !response.payload?.document) {
          throw new Error(response.payload?.error || response.payload?.message || response.text || "导入失败，请重试。");
        }
        search.input.value = "";
        feedback.replaceChildren(
          h(
            "span",
            response.payload.alreadyImported
              ? (isMdKind ? "这份 Markdown 文档已在书架中。" : "这份资料已在书架中。")
              : "已导入「" + response.payload.document.title + "」。",
          ),
          textLink("打开阅读", documentReaderUrl(response.payload.document.id)),
        );
        await load();
      } catch (error) {
        if (list.isConnected) {
          feedback.textContent = error instanceof TypeError ? "连接失败，请重新导入。" : error.message;
        }
      } finally {
        upload.disabled = false;
        uploadMd.disabled = false;
      }
      return;
    }

    upload.disabled = true;
    uploadMd.disabled = true;
    var imported = [];
    var existed = [];
    var failed = [];
    try {
      for (var i = 0; i < files.length; i += 1) {
        if (!list.isConnected) return;
        var file = files[i];
        feedback.textContent = "正在导入 (" + (i + 1) + " / " + files.length + ")… " + file.name;
        var validationError = validateFile(file, true);
        if (validationError) {
          failed.push({ name: file.name, reason: validationError });
          continue;
        }
        try {
          var res = await readJson(
            await fetch("/api/learn/library?name=" + encodeURIComponent(file.name), {
              method: "POST",
              headers: { "Content-Type": contentType },
              body: file,
            }),
          );
          if (!res.ok || !res.payload?.document) {
            failed.push({
              name: file.name,
              reason: res.payload?.error || res.payload?.message || res.text || "导入失败",
            });
          } else if (res.payload.alreadyImported) {
            existed.push(res.payload.document);
          } else {
            imported.push(res.payload.document);
          }
        } catch (err) {
          failed.push({
            name: file.name,
            reason: err instanceof TypeError ? "连接失败" : (err?.message || "导入失败"),
          });
        }
      }
      if (!list.isConnected) return;
      var parts = [];
      if (imported.length) parts.push("成功 " + imported.length + " 份");
      if (existed.length) parts.push("已存在 " + existed.length + " 份");
      if (failed.length) parts.push("失败 " + failed.length + " 份");
      feedback.replaceChildren(
        h("span", "批量上传完成（共 " + files.length + " 份）：" + (parts.join("、") || "未导入文件") + "。"),
      );
      if (imported.length + existed.length === 1) {
        var onlyDoc = imported[0] || existed[0];
        feedback.append(textLink("打开阅读", documentReaderUrl(onlyDoc.id)));
      }
      if (failed.length) {
        var failDetail = h("details");
        failDetail.append(h("summary", "查看失败文件（" + failed.length + "）"));
        var failList = h("ul");
        for (var failItem of failed) {
          failList.append(h("li", failItem.name + " · " + failItem.reason));
        }
        failDetail.append(failList);
        feedback.append(failDetail);
      }
      if (imported.length) search.input.value = "";
      await load();
    } finally {
      upload.disabled = false;
      uploadMd.disabled = false;
    }
  }
  picker.onchange = function () {
    var chosen = Array.from(picker.files || []);
    picker.value = "";
    void uploadSelectedFiles(chosen, "pdf");
  };
  mdPicker.onchange = function () {
    var chosen = Array.from(mdPicker.files || []);
    mdPicker.value = "";
    void uploadSelectedFiles(chosen, "markdown");
  };
  await load();
}
function graphStatus(row) {
  return badge((row.isExample ? "示例 · " : "") + (statusNames[row.status] || "待验证"), row.status);
}
function claimDetail(row, graph, navigate) {
  var panel = element("article", "claim-detail");
  var top = element("div", "detail-top");
  top.append(element("span", "micro", row.isExample ? "示例命题" : "当前命题"), graphStatus(row));
  var center = element("div", "focus-node");
  center.append(top, h("h2", row.text));
  var prereqs = graph.dependencies
    .filter(function (e) {
      return e.targetId === row.id;
    })
    .map(function (e) {
      return e.prerequisiteId;
    });
  var next = graph.dependencies
    .filter(function (e) {
      return e.prerequisiteId === row.id;
    })
    .map(function (e) {
      return e.targetId;
    });
  var relation = element("section", "relations");
  relation.setAttribute("aria-label", "命题依赖图");
  function addRelation(label, ids) {
    var group = element("div", "rel-row");
    group.append(h("strong", label));
    var stack = h("div");
    for (var id of new Set(ids)) {
      var target = graph.propositions.find(function (p) {
        return p.id === id;
      });
      if (!target) continue;
      var pick = button(
        target.text,
        function () {
          navigate(this.value);
        },
        true,
      );
      pick.value = target.id;
      pick.append(icon("chevron"));
      stack.append(pick);
    }
    if (!stack.childElementCount) return;
    group.append(stack);
    relation.append(group);
  }
  addRelation("前置命题", prereqs);
  relation.append(center);
  addRelation("后续命题", next);
  if (!prereqs.length && !next.length) relation.append(element("p", "muted", "这条命题尚未连接其他知识点。"));
  panel.append(relation);
  var reasons = [
    ...new Set(
      (graph.reasoning || [])
        .filter(function (s) {
          return s.propositionId === row.id;
        })
        .map(function (s) {
          return s.because;
        }),
    ),
  ];
  var evidence = [...new Set(row.evidence || [])];
  function evidenceBlock(title, entries) {
    if (!entries.length) return;
    var details = element("details", "evidence");
    var summary = h("summary", title + "（" + entries.length + "）");
    var ul = h("ul");
    entries.forEach(function (text) {
      ul.append(h("li", text));
    });
    details.append(summary, ul);
    panel.append(details);
  }
  evidenceBlock("推理依据", reasons);
  evidenceBlock("学习记录", evidence);
  if (row.sources?.length) {
    var sources = element("section", "claim-sources");
    sources.append(h("h3", "原文出处"));
    row.sources.forEach(function (s) {
      var href = s.documentId.startsWith("clip-")
        ? "/learn?" + new URLSearchParams({ tab: "library", clip: s.documentId, at: s.annotationId })
        : "/?" + new URLSearchParams({ doc: s.documentId, page: s.page, at: s.annotationId });
      var anchor = link("", href, "source-entry");
      anchor.append(
        icon("file"),
        h("span", s.quote || "查看原文"),
        h("small", s.chapterTitle || "第 " + s.page + " 页"),
        icon("chevron"),
      );
      sources.append(anchor);
    });
    panel.append(sources);
  }
  var actions = element("div", "actions");
  actions.append(
    link("围绕命题开课", "/learn?target=" + encodeURIComponent(row.id), "button"),
    link("练习这条命题", tabUrl("practice") + "&claim=" + encodeURIComponent(row.id), "button quiet"),
  );
  panel.append(actions);
  return panel;
}
async function showKnowledge(practice, initialId) {
  intro(
    practice ? "独立练习" : "知识图谱",
    practice
      ? "选择想验证的命题。在新的情境中作答，交卷后再看依据和解法。"
      : "沿着连线探索命题、原文与 Obsidian 笔记。",
  );
  var host = h("section");
  host.append(waitLine());
  desk.append(host);
  async function load() {
    try {
      var [graph, queue] = await Promise.all([
        readData("/api/learn/graph"),
        practice ? readReviewQueue() : Promise.resolve(null),
      ]);
      if (!host.isConnected) return;
      if (practice) renderGraphWorkspace(host, graph, true, initialId, queue);
      else await renderKnowledgeCanvas(host, graph, initialId);
    } catch {
      loadFailure(host, load);
    }
  }
  await load();
}
function renderGraphWorkspace(host, graph, practice, initialId, queue) {
  host.replaceChildren();
  var reviewById = new Map(
    ((queue && queue.items) || []).map(function (item) {
      return [item.propositionId, item];
    }),
  );
  var rows = graph.propositions,
    active = rows.find(function (row) {
      return row.id === initialId;
    });
  if (!rows.length) {
    var blank = emptyState(
      "network",
      "还没有学习命题",
      "在阅读批注里选择「收成命题」，或学完一堂课后保存本课命题。",
    );
    blank.append(textLink("去阅读资料", tabUrl("library")), textLink("开一堂课", "/learn#goal"));
    host.append(blank);
    return;
  }
  var focusId = active?.id || rows[0].id;
  var selected = new Set(practice && active ? [active.id] : []);
  var search = searchBox("搜索命题内容");
  var status = "all";
  var strip = filters(
    [
      ["all", "全部"],
      ["unknown", "待验证"],
      ["learning", "学习中"],
      ["stable", "已巩固"],
    ],
    function (val) {
      status = val;
      render();
    },
  );
  var controls = element("div", "controls");
  controls.append(strip, search.box);
  var split = element("div", practice ? "practice-layout" : "knowledge-layout");
  var index = element("div", "claim-index");
  var listTitle = element("div", "index-heading");
  var list = element("div", "claim-list");
  index.append(listTitle, list);
  var detail = element("div", "inspector");
  split.append(index, detail);
  if (practice && queue && dueReviewItems(queue).length) {
    var banner = element("div", "review-banner");
    banner.append(
      element("p", "review-banner-text", "推荐优先复练 · " + queue.dueCount + " 条命题已到复练时间"),
      reviewStart("一键开始复练", queue),
    );
    host.append(banner);
  }
  host.append(controls, split);
  if (practice) {
    var note = appendNote();
    detail.after(note);
  }
  search.input.oninput = render;
  function navigate(id) {
    focusId = id;
    status = "all";
    search.input.value = "";
    Array.from(strip.children).forEach(function (btn, i) {
      btn.setAttribute("aria-pressed", String(i === 0));
    });
    var url = new URL(location.href);
    url.searchParams.set("claim", id);
    history.replaceState(null, "", url);
    render();
    if (matchMedia("(max-width: 760px)").matches) detail.scrollIntoView({ block: "start" });
  }
  function updatePractice() {
    detail.replaceChildren();
    var panel = element("div", "practice-selection");
    panel.append(h("h2", "本轮练习"));
    if (selected.size) panel.append(element("p", "selection-count", "已选 " + selected.size + " 条命题"));
    if (selected.size) {
      var ul = element("ul", "selected-list");
      rows
        .filter(function (row) {
          return selected.has(row.id);
        })
        .forEach(function (row) {
          ul.append(h("li", row.text));
        });
      panel.append(ul);
    } else panel.append(element("p", "muted", "选择要练习的命题。"));
    var begin = button("开始练习", function () {
      startPractice([...selected]);
    });
    begin.append(icon("arrow"));
    begin.disabled = !selected.size;
    panel.append(begin);
    detail.append(panel);
  }
  function render() {
    var needle = search.input.value.trim().toLowerCase();
    var found = rows.filter(function (p) {
      return (status === "all" || p.status === status) && p.text.toLowerCase().includes(needle);
    });
    listTitle.textContent = (practice ? "可练习命题" : "全部命题") + " · " + found.length;
    list.replaceChildren();
    if (
      !practice &&
      !found.some(function (p) {
        return p.id === focusId;
      })
    )
      focusId = found[0]?.id;
    found.forEach(function (row) {
      if (practice) {
        var label = element("label", "practice-choice");
        var box = h("input");
        box.type = "checkbox";
        box.checked = selected.has(row.id);
        box.onchange = function () {
          if (box.checked) selected.add(row.id);
          else selected.delete(row.id);
          updatePractice();
        };
        label.append(box, h("span", row.text));
        var due = reviewById.get(row.id);
        if (due && due.priority !== "stable") label.append(reviewBadge(due));
        label.append(graphStatus(row));
        list.append(label);
      } else {
        var select = button(
          "",
          function () {
            focusId = row.id;
            var url = new URL(location.href);
            url.searchParams.set("claim", row.id);
            history.replaceState(null, "", url);
            render();
            var focused = list.querySelector('[aria-pressed="true"]');
            if (focused) focused.focus({ preventScroll: true });
            if (matchMedia("(max-width: 760px)").matches) detail.scrollIntoView({ block: "start" });
          },
          true,
        );
        select.className = "claim-option";
        select.setAttribute("aria-pressed", String(focusId === row.id));
        select.append(graphStatus(row), h("strong", row.text));
        list.append(select);
      }
    });
    if (!found.length) list.append(emptyState("search", "没有匹配的命题", "试试其他关键词或状态。"));
    if (practice) updatePractice();
    else {
      detail.replaceChildren();
      var row = found.find(function (r) {
        return r.id === focusId;
      });
      if (row) detail.append(claimDetail(row, graph, navigate));
    }
  }
  render();
}
