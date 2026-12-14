"use strict";

const mapKinds = {
  topic: ["学习课题", "layers"],
  discovery: ["已确认的联系", "leaf"],
  evidence: ["学习依据", "file"],
  clips: ["摘录集", "layers"],
  clip: ["网页摘录", "pen"],
  vault: ["Obsidian 笔记库", "network"],
  claim: ["学习命题", "network"],
  library: ["资料库", "grid"],
  book: ["阅读资料", "book"],
  section: ["目录分组", "layers"],
  chapter: ["文档章节", "file"],
  note: ["Obsidian 笔记", "pen"],
};
const cardSize = { width: 184, height: 72 };
const svgNS = "http://www.w3.org/2000/svg";
function svgNode(name, attributes) {
  const node = document.createElementNS(svgNS, name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
  return node;
}
function indexKnowledge(graph, documents, vault, chapterFocus, discoveries, clips, topics, clipLinks) {
  const items = new Map(),
    edges = [];
  const add = (id, kind, title, data = {}) => items.set(id, { id, kind, title, ...data });
  const connect = (from, to, label, kind) => edges.push({ from, to, label, kind });
  for (const p of graph.propositions) add("claim:" + p.id, "claim", p.text, { record: p });
  for (const e of graph.dependencies)
    connect("claim:" + e.prerequisiteId, "claim:" + e.targetId, "前置依赖", "dependency");
  if (documents.length || clips.length) add("library", "library", "阅读资料", { count: documents.length });
  for (const doc of documents) {
    const book = "book:" + doc.id;
    add(book, "book", doc.title, { doc, href: "/?doc=" + encodeURIComponent(doc.id) });
    connect("library", book, "收录", "catalog");
    for (const ch of (doc.chapters || []).slice().sort((a, b) => a.order - b.order)) {
      let parent = book;
      const path = [];
      for (const label of ch.path) {
        path.push(label);
        const group = book + ":section:" + JSON.stringify(path);
        if (!items.has(group)) {
          add(group, "section", label, { doc, parent });
          connect(parent, group, "目录", "catalog");
        }
        parent = group;
      }
      const chapter = "chapter:" + doc.id + ":" + ch.page;
      add(chapter, "chapter", ch.title, {
        doc,
        chapter: ch,
        parent,
        href: "/?" + new URLSearchParams({ doc: doc.id, page: ch.page }),
      });
      connect(parent, chapter, "章节", "catalog");
    }
  }
  const edgeKeys = new Set();
  for (const p of graph.propositions)
    for (const s of p.sources || []) {
      const chapter = "chapter:" + s.documentId + ":" + s.page;
      const clip = "clip:" + s.documentId;
      const from = items.has(chapter) ? chapter : items.has(clip) ? clip : "book:" + s.documentId;
      const key = from + "|" + p.id;
      if (items.has(from) && !edgeKeys.has(key)) {
        connect(from, "claim:" + p.id, "原文出处", "source");
        edgeKeys.add(key);
      }
    }
  if (vault.vault) add("vault", "vault", vault.vault);
  for (const n of vault.notes) {
    add("note:" + n.path, "note", n.title, { note: n });
    if (vault.vault) connect("vault", "note:" + n.path, "库内笔记", "membership");
  }
  for (const n of vault.notes)
    for (const path of n.links)
      if (items.has("note:" + path))
        connect("note:" + n.path, "note:" + path, "双向链接中的引用", "wikilink");
  for (const [claim, paths] of Object.entries(vault.bindings))
    for (const path of paths) {
      if (items.has("claim:" + claim) && items.has("note:" + path))
        connect("claim:" + claim, "note:" + path, "关联笔记", "binding");
    }
  if (clips.length) {
    add("clips", "clips", "网页摘录", { count: clips.length });
    connect("library", "clips", "收录", "catalog");
    const chapterUrls = new Map();
    const locator = raw => {
      try { const u = new URL(raw); return u.origin + u.pathname.replace(/\/$/, "") + u.search; } catch { return ""; }
    };
    for (const doc of documents) for (const ch of doc.chapters || [])
      if (ch.url) chapterUrls.set(locator(ch.url), "chapter:" + doc.id + ":" + ch.page);
    for (const clip of clips) {
      const id = "clip:" + clip.id;
      add(id, "clip", clip.title, { clip, href: "/learn?" + new URLSearchParams({ tab: "library", clip: clip.id }) });
      connect("clips", id, "收录摘录", "membership");
      const chapter = chapterUrls.get(locator(clip.url));
      if (chapter) connect(chapter, id, "摘自本章", "source");
    }
  }
  for (const record of discoveries) {
    if (record.status !== "confirmed") continue;
    const id = "discovery:" + record.id;
    add(id, "discovery", record.title, {record});
    const linked = new Set();
    for (const [i, source] of record.sources.entries()) {
      const chapter = "chapter:" + source.documentId + ":" + source.page;
      let evidence = source.kind === "clip" ? "clip:" + source.clipId : source.kind === "claim" ? "claim:" + source.propositionId : chapter;
      if (source.kind === "annotation" || !items.has(evidence)) {
        evidence = "evidence:" + record.id + ":" + i;
        add(evidence, "evidence", source.title, { source, href: window.LearnDiscovery.sourceHref(source) });
        if (items.has(chapter)) connect(chapter, evidence, "原文出处", "source");
      }
      if (!linked.has(evidence)) connect(evidence, id, "推理依据", "inference");
      linked.add(evidence);
    }
  }
  const chapter = items.get(chapterFocus);
  if (chapter?.kind === "chapter")
    for (const match of window.ChapterNotes.match(vault.notes, chapter.chapter, chapter.doc.title)) {
      edges.push({ from: chapter.id, to: "note:" + match.note.path, label: "自动相关", kind: "suggestion", reason: match.reason });
    }
  window.LearnTopics.index(items, edges, topics, clipLinks, vault);
  const out = new Map(),
    inc = new Map();
  for (const e of edges) {
    if (!items.has(e.from) || !items.has(e.to)) continue;
    if (!out.has(e.from)) out.set(e.from, []);
    out.get(e.from).push(e);
    if (!inc.has(e.to)) inc.set(e.to, []);
    inc.get(e.to).push(e);
  }
  return { items, out, inc };
}

// Lay out each connected component in columns, then pack disconnected components side by side when possible.
function layoutKnowledge(visible, edges, aspect) {
  const neighbours = new Map(visible.map((n) => [n.id, []])),
    incoming = new Map(),
    outgoing = new Map();
  for (const e of edges) {
    neighbours.get(e.from).push(e.to);
    neighbours.get(e.to).push(e.from);
    incoming.set(e.to, (incoming.get(e.to) || 0) + 1);
    if (!outgoing.has(e.from)) outgoing.set(e.from, []);
    outgoing.get(e.from).push(e.to);
  }
  const seen = new Set(),
    positions = new Map();
  let offsetY = 0,
    offsetX = 0,
    rowHeight = 0;
  for (const item of visible) {
    if (seen.has(item.id)) continue;
    const component = [item.id];
    seen.add(item.id);
    for (let i = 0; i < component.length; i++)
      for (const next of neighbours.get(component[i]))
        if (!seen.has(next)) {
          seen.add(next);
          component.push(next);
        }
    const queue = component.filter((id) => !incoming.get(id)),
      levels = new Map(queue.map((id) => [id, 0]));
    if (!queue.length) {
      queue.push(component[0]);
      levels.set(component[0], 0);
    }
    for (let i = 0; i < queue.length; i++)
      for (const next of outgoing.get(queue[i]) || []) {
        if (!levels.has(next)) {
          levels.set(next, (levels.get(queue[i]) || 0) + 1);
          queue.push(next);
        }
      }
    const columns = new Map();
    for (const id of component) {
      const col = levels.get(id) || 0;
      if (!columns.has(col)) columns.set(col, []);
      columns.get(col).push(id);
    }
    // Fold tall ranks into neighbouring columns. A large collection should not force the
    // entire network into a single unreadable vertical strip.
    const columnWidth = cardSize.width + 54, rowHeightPx = cardSize.height + 28;
    const idealRows = Math.max(2, Math.ceil(Math.sqrt(component.length * columnWidth / (rowHeightPx * aspect))));
    const arranged = [];
    for (const [, rank] of [...columns].sort(([a], [b]) => a - b)) {
      const rows = Math.ceil(rank.length / Math.ceil(rank.length / idealRows));
      for (let i = 0; i < rank.length; i += rows) arranged.push(rank.slice(i, i + rows));
    }
    const width = arranged.length * columnWidth;
    const height = Math.max(...arranged.map(c => c.length)) * rowHeightPx;
    const shelfWidth = Math.max(width, Math.sqrt(visible.length * columnWidth * rowHeightPx * aspect));
    if (offsetX && offsetX + width > shelfWidth + columnWidth / 2) {
      offsetY += rowHeight + 32;
      offsetX = 0;
      rowHeight = 0;
    }
    arranged.forEach((column, col) => column.forEach((id, i) => {
      positions.set(id, {
        x: offsetX + col * columnWidth,
        y: offsetY + (height - column.length * rowHeightPx) / 2 + i * rowHeightPx,
      });
    }));
    offsetX += width + 20;
    rowHeight = Math.max(rowHeight, height);
  }
  return positions;
}

async function renderKnowledgeCanvas(host, graph, initialClaim) {
  const [library, vaultResult, found, clipResult, topicResult, linksResult] = await Promise.allSettled([
    readData("/api/learn/library/map"),
    window.ObsidianNotes.load(),
    readData("/api/learn/discoveries"),
    readData("/api/learn/clips"),
    window.LearnTopics.topics(),
    readData("/api/learn/clip-links"),
  ]);
  if (!host.isConnected) return;
  let vault = vaultResult.status === "fulfilled" ? vaultResult.value : { vault: "", notes: [], bindings: {} };
  const docs = library.status === "fulfilled" ? library.value.documents : [];
  const query = new URLSearchParams(location.search);
  const topicList = topicResult.status === "fulfilled" ? topicResult.value : [];
  const topic = topicList.find(t => t.id === query.get("topic"));
  if (query.has("topic") && !topic) {
    const recovery = emptyState("layers", "这个课题暂时无法打开", "可从全部图谱选择已有课题。");
    recovery.append(textLink("打开全部知识图谱", window.LearnTopics.mapUrl()));
    host.replaceChildren(recovery);
    return;
  }
  if (topic) {
    const heading = host.previousElementSibling?.querySelector("h1");
    if (heading) heading.textContent = topic.title;
    document.title = topic.title + " · 知识图谱";
  }
  let clipLinks = linksResult.status === "fulfilled" ? linksResult.value.links : [];
  const source = query.has("doc") ? { doc: query.get("doc"), page: Number(query.get("page")) } : topic ? null : window.ChapterNotes.recent();
  const initialChapter = source && docs.some(d => d.id === source.doc && d.chapters?.some(ch => ch.page === source.page))
    ? "chapter:" + source.doc + ":" + source.page : null;
  const validClaim = initialClaim && graph.propositions.some(p => p.id === initialClaim);
  let discoveries = found.status === "fulfilled" ? found.value.discoveries : [];
  let clips = clipResult.status === "fulfilled" ? clipResult.value.clips : [];
  const initialClip = clips.find(c => c.id === query.get("clip"));
  const selectedDiscovery = discoveries.find(r => r.id === query.get("discovery") && r.status === "confirmed");
  let clipFocus = initialClip && (!topic || clipLinks.some(r => r.clipId === initialClip.id && window.LearnTopics.inTopic(r, topic.id))) ? "clip:" + initialClip.id : null;
  let chapterFocus = validClaim || selectedDiscovery || initialClip ? null : initialChapter;
  const buildCatalog = () => indexKnowledge(graph, docs, vault, chapterFocus, discoveries, clips, topicList, clipLinks);
  let catalog = buildCatalog(), allowed = window.LearnTopics.scope(catalog, topic, clipLinks, vault),

    selected = selectedDiscovery ? "discovery:" + selectedDiscovery.id : initialClip ? "clip:" + initialClip.id : validClaim ? "claim:" + initialClaim : chapterFocus;
  if (topic && selected && !allowed.has(selected)) { selected = null; chapterFocus = null; }
  function rebuild() {
    catalog = buildCatalog();
    allowed = window.LearnTopics.scope(catalog, topic, clipLinks, vault);
  }
  function permitted(id) { return !allowed || allowed.has(id); }
  const expanded = new Set(["library"]);
  let scale = 1,
    dx = 0,
    dy = 0,
    positions = new Map(),
    nodes = [],
    edges = [],
    pressed = null,
    skipClick = false;
  const savedKey = "learn-agent-map-positions-v1";
  let manual = {};
  try {
    manual = JSON.parse(localStorage.getItem(savedKey)) || {};
  } catch {}
  function storedKey(id) {
    const key = id.startsWith("note:") ? vault.vault + "/" + id : id;
    return topic ? "topic/" + topic.id + "/" + key : key;
  }
  function storePositions() {
    try {
      localStorage.setItem(savedKey, JSON.stringify(manual));
    } catch {}
  }
  host.replaceChildren();
  const toolbar = element("div", "atlas-toolbar"),
    tabs = element("div", "filter-strip atlas-tabs");
  const mapTab = button("关系画布", () => switchView("map"), true),
    discoveryTab = button("发现联系", () => switchView("discoveries"), true),
    listTab = button("命题列表", () => switchView("list"), true);
  tabs.append(mapTab, discoveryTab, listTab);
  const search = searchBox("定位命题、章节或笔记"),
    searchWrap = element("div", "atlas-search");
  const results = element("div", "atlas-results");
  results.hidden = true;
  searchWrap.append(search.box, results);
  const settings = h("details");
  settings.className = "vault-menu";
  const settingsLabel = h("summary", "关联 Obsidian");
  settingsLabel.prepend(icon("network"));
  settings.append(settingsLabel);
  const settingsPanel = element("div", "vault-pop");
  settings.append(settingsPanel);
  toolbar.append(tabs, searchWrap, settings);
  const frame = element("div", "atlas-frame"),
    stage = element("div", "atlas-stage");
  frame.classList.toggle("topic-map", Boolean(topic));
  stage.tabIndex = 0;
  stage.setAttribute("role", "region");
  stage.setAttribute("aria-label", "知识关系画布，方向键平移，加减键缩放");
  const world = element("div", "atlas-world"),
    lines = svgNode("svg", { class: "atlas-wires", width: 1, height: 1, "aria-hidden": "true" }),
    cards = element("div", "atlas-cards");
  world.append(lines, cards);
  stage.append(world);
  const hud = element("div", "atlas-hud"),
    count = element("span", "atlas-count");
  const zoomOut = button("−", () => zoom(0.8), true),
    zoomIn = button("+", () => zoom(1.25), true);
  zoomOut.setAttribute("aria-label", "缩小画布");
  zoomIn.setAttribute("aria-label", "放大画布");
  const zoomLabel = h("output"),
    fitBtn = button("适应画布", () => fit(), true);
  const exportBtn = button("导出 .canvas", exportCanvas, true);
  exportBtn.title = "下载可放入 Obsidian 库的当前画布";
  hud.append(zoomOut, zoomLabel, zoomIn, fitBtn, exportBtn);
  const legend = element("div", "atlas-legend");
  for (const [kind, text] of [
    ["claim", "命题"],
    ["book", "资料"],
    ["note", "笔记"],
  ])
    legend.append(element("span", "legend-" + kind, text));
  if (topic || initialClip) {
    legend.replaceChildren(element("span","legend-topic","课题"),element("span","legend-book","资料"),
      element("span","legend-note","笔记"),element("span","legend-pending","待确认"));
  }
  const whiteboard = element("div", "atlas-board");
  const footer = element("div", "atlas-footer");
  footer.append(count, legend, hud);
  whiteboard.append(stage, footer);
  const inspector = element("section", "atlas-inspector");
  inspector.setAttribute("aria-label", "节点详情");
  inspector.hidden = true;
  frame.append(whiteboard, inspector);
  const listHost = h("div");
  listHost.hidden = true;
  const discoveryHost = element("section", "discoveries-workspace");
  discoveryHost.hidden = true;
  const scopeBar = element("div", "topic-scope-bar");
  const scopeLabel = h("label", "查看范围");
  scopeLabel.htmlFor = "topic-scope";
  const scopeSelect = h("select");
  scopeSelect.id = "topic-scope";
  scopeSelect.append(new Option("全部知识图谱", ""));
  for (const t of topicList) scopeSelect.append(new Option(t.title, t.id));
  scopeSelect.value = topic?.id || "";
  scopeSelect.addEventListener("change", () => location.assign(window.LearnTopics.mapUrl(scopeSelect.value)));
  scopeBar.append(scopeLabel, scopeSelect);
  const scopeActions = element("div", "topic-scope-actions");
  scopeActions.append(textLink("+ 新建课题", "/learn?createTopic=1"));
  const overviewLink = topic ? textLink("查看课题全图",window.LearnTopics.mapUrl(topic.id)) : null;
  if (overviewLink) scopeActions.append(overviewLink);
  const scopeStatus = element("p", "topic-scope-status");
  scopeStatus.hidden = true;
  scopeStatus.setAttribute("role", "alert");
  if (topic?.sessionId) {
    scopeActions.append(textLink("进入课题学习 →", "/learn?session=" + encodeURIComponent(topic.sessionId)));
  } else if (topic) {
    const startLesson = button("开始课题学习 →", async () => {
      if (startLesson.disabled) return;
      startLesson.disabled = true;
      const previous = startLesson.textContent;
      startLesson.textContent = "正在准备课程…";
      scopeStatus.hidden = true;
      scopeStatus.textContent = "";
      try {
        const response = await readJson(await fetch("/api/learn/sessions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          cache: "no-store",
          body: JSON.stringify({ mode: "lesson", goal: topic.goal || topic.title, topicId: topic.id }),
        }));
        const view = response.payload;
        if (!response.ok || !view?.id) {
          const raw = typeof response.text === "string" ? response.text.trim() : "";
          const readable = raw && raw.length < 180 && !raw.startsWith("<") && !raw.startsWith("{");
          throw new Error(readable ? raw : "暂时无法开始课题学习，请稍后重试。");
        }
        window.LearnTopics.invalidateTopics();
        location.assign("/learn?session=" + encodeURIComponent(view.id));
      } catch (error) {
        if (!startLesson.isConnected) return;
        startLesson.disabled = false;
        startLesson.textContent = previous;
        const message = error instanceof Error ? error.message : "";
        scopeStatus.textContent = message && !/failed to fetch|networkerror/i.test(message)
          ? message
          : "暂时无法开始课题学习，请检查网络后重试。";
        scopeStatus.hidden = false;
      }
    }, true);
    scopeActions.append(startLesson);
  }
  if (topic) {
    const topicQuery = encodeURIComponent(topic.id);
    scopeActions.append(textLink("添加资料", "/learn?tab=library&batch=1&topic=" + topicQuery));
    scopeActions.append(textLink("整理课题", "/learn?topic=" + topicQuery + "&editTopic=1"));
  }
  scopeActions.append(scopeStatus);
  scopeBar.append(scopeActions);
  const topicSummary = element("section", "topic-summary");
  if (topic) {

    const resources = h("details");
    resources.className = "topic-resources";
    resources.append(h("summary", "课题目录 · " + topic.documentIds.length + " 份资料 · " + topic.notePaths.length + " 篇笔记"));
    if (topic.goal) resources.append(h("p", topic.goal));
    const groups = topic.stages?.length ? topic.stages : [{ title: "课题资料", documentIds: topic.documentIds }];
    const hasMaterials = groups.some(group => group.documentIds?.length);
    if (!hasMaterials) {
      const empty = element("p", "topic-directory-empty");
      empty.append(textLink("去批量导入论文或文档 →", "/learn?tab=library&batch=1&topic=" + encodeURIComponent(topic.id)));
      resources.append(empty);
    }
    for (const group of hasMaterials ? groups : []) {
      const line = element("div","topic-directory-row");
      line.append(h("strong",group.title));
      for (const docId of group.documentIds || []) {
        const doc = docs.find(d => d.id === docId);
        if (doc) line.append(textLink(doc.title,"/?doc=" + encodeURIComponent(docId)));
      }
      resources.append(line);
    }
    if (topic.notePaths.length) {
      const line = element("div","topic-directory-row");
      line.append(h("strong","课题笔记"));
      for (const path of topic.notePaths) {
        const note = vault.notes.find(n => n.path === path);
        const name = note?.title || path.split("/").pop().replace(/\.md$/i,"");
        line.append(textLink(name,window.ObsidianNotes.openHref(topic.vault,path)));
      }
      resources.append(line);
    }
    topicSummary.append(resources);
  }
  const reviewHost = element("section", "clip-review graph-review");
  const reviewInfo = element("p","clip-review-status");
  let displayedLinks = [];
  const reviewer = window.LearnTopics.review(reviewHost,{
    title: "剪藏关联", openFirst: Boolean(initialClip),
    clipTitle: clipId => (selected === "clip:" + clipId ? "" : clips.find(c => c.id === clipId)?.title),
    changed: row => {
      clipLinks = clipLinks.map(r => r.id === row.id ? row : r);
      rebuild();
      refreshMap(); renderInspector();
    },
  });
  reviewHost.append(reviewInfo);
  function reviewRows() {
    if (overviewLink) overviewLink.hidden = !clipFocus && !chapterFocus && !selected;
    const clipId = clipFocus?.slice(5);
    const rows = clipLinks.filter(r => (!clipId || r.clipId === clipId) && window.LearnTopics.inTopic(r, topic?.id));
    if (rows.length !== displayedLinks.length || rows.some((r,i) => r !== displayedLinks[i])) {
      displayedLinks = rows;
      reviewer.set(rows);
    }
    reviewHost.hidden = frame.hidden || (!topic && !clipId && !rows.length);
    if (linksResult.status === "rejected" && !clipLinks.length) reviewInfo.textContent = "暂时未能读取剪藏关联。";
    else reviewInfo.textContent = "";
  }
  reviewer.set([]);
  if (topic) scopeBar.append(topicSummary);
  host.append(toolbar, scopeBar, frame, reviewHost, listHost, discoveryHost);
  try {
    const key = "learn-agent-obsidian-scope-updated";
    const notice = sessionStorage.getItem(key);
    if (notice) {
      sessionStorage.removeItem(key);
      const saved = element("p", "folder-save-notice", notice);
      saved.setAttribute("role", "status");
      toolbar.after(saved);
    }
  } catch {}
  let explorer;
  function openDiscovery() {
    if (!explorer) {
      explorer = window.LearnDiscovery.mount(discoveryHost, discoveries, {
        documents: docs, clips, vault: () => vault, initialId: query.get("discovery"),
        onChange: rows => {
          discoveries = rows;
          rebuild();
          if (!catalog.items.has(selected)) selected = chapterFocus;
          if (!frame.hidden) { refreshMap(); renderInspector(); }
        },
        openMap: record => {
          switchView("map");
          selectNode("discovery:" + record.id);
        },
      });
      if (found.status === "rejected")
        discoveryHost.querySelector(".discovery-feedback").textContent = "暂时未能读取保存的联系，重新打开页面可重试。";
    }
    explorer.context(selected?.startsWith("clip:") ? selected : chapterFocus);
  }
  if (library.status === "rejected") count.textContent = "资料目录暂时无法加载。 ";
  window.ObsidianNotes.mountControls(settingsPanel, refreshVault);
  function switchView(view) {
    const isMap = view === "map", isList = view === "list";
    if (topic && !isMap) { location.assign("/learn?" + new URLSearchParams({tab:"knowledge", view})); return; }
    scopeBar.hidden = !isMap;
    topicSummary.hidden = !isMap || !topic;
    reviewHost.hidden = !isMap;
    frame.hidden = !isMap;
    listHost.hidden = !isList;
    discoveryHost.hidden = view !== "discoveries";
    searchWrap.hidden = !isMap;
    count.hidden = !isMap;
    mapTab.setAttribute("aria-pressed", String(isMap));
    listTab.setAttribute("aria-pressed", String(isList));
    discoveryTab.setAttribute("aria-pressed", String(view === "discoveries"));
    const url = new URL(location.href);
    if (isMap) {
      url.searchParams.delete("view");
      if (!selected?.startsWith("discovery:")) url.searchParams.delete("discovery");
    } else url.searchParams.set("view", view);
    history.replaceState(null, "", url);
    if (view === "discoveries") { openDiscovery(); return; }
    if (isList)
      renderGraphWorkspace(listHost, graph, false, selected?.startsWith("claim:") ? selected.slice(6) : null);
    else { refreshMap(); renderInspector(); requestAnimationFrame(() => fit(true)); }
  }
  async function refreshVault() {
    const previousVault = vault.vault;
    vault = await window.ObsidianNotes.load();
    if (previousVault && previousVault !== vault.vault) {
      const prefix = previousVault + "/note:";
      for (const key of Object.keys(manual)) if (key.startsWith(prefix)) delete manual[key];
      storePositions();
    }
    if (!host.isConnected) return;
    rebuild();
    if (!catalog.items.has(selected)) selected = null;
    explorer?.updateNotes();
    settingsLabel.textContent = vault.vault || "关联 Obsidian";
    settingsLabel.prepend(icon("network"));
    refreshMap();
    renderInspector();
    fit(true);
  }
  function visibleItems() {
    const ids = new Set();
    function include(id) {
      if (catalog.items.has(id) && permitted(id)) ids.add(id);
    }
    const activeClip = clipFocus && catalog.items.has(clipFocus);
    if (topic) {
      include("topic:" + topic.id);
      if (activeClip || chapterFocus) {
        include(selected); include(chapterFocus); include(clipFocus);
        const focus = activeClip ? clipFocus : chapterFocus;
        for (const e of [...(catalog.inc.get(focus) || []), ...(catalog.out.get(focus) || [])]) {
          if (e.relation && !window.LearnTopics.inTopic(e.relation, topic.id)) continue;
          include(e.from); include(e.to);
        }
        if (chapterFocus) include("book:" + catalog.items.get(chapterFocus).doc.id);
      } else {
        for (const doc of topic.documentIds) include("book:" + doc);
        for (const path of topic.notePaths) include(window.LearnTopics.noteKey(path,topic.vault,vault));
        for (const r of clipLinks) if (r.status !== "dismissed" && window.LearnTopics.inTopic(r,topic.id)) {
          if (ids.size > 100) break;
          include("clip:" + r.clipId); include(window.LearnTopics.targetKey(r,vault));
        }
        for (const id of allowed) if (id.startsWith("claim:") || id.startsWith("discovery:")) include(id);
        for (const id of expanded) for (const e of catalog.out.get(id) || []) if (e.kind === "catalog") include(e.to);
        include(selected);
      }
      return [...ids].map(id => catalog.items.get(id));
    }
    if (activeClip) {
      include(selected); include(clipFocus);
      for (const e of [...(catalog.inc.get(clipFocus) || []), ...(catalog.out.get(clipFocus) || [])]) {
        if (e.kind === "membership") continue;
        include(e.from); include(e.to);
      }
      return [...ids].map(id => catalog.items.get(id));
    }
    if (catalog.items.get(selected)?.kind === "discovery") {
      include(selected);
      for (const e of catalog.inc.get(selected) || []) include(e.from);
      return [...ids].map(id => catalog.items.get(id));
    }
    if (chapterFocus) {
      include(chapterFocus);
      const chapter = catalog.items.get(chapterFocus);
      if (stage.clientWidth >= 840) include(chapter.parent);
      for (const e of [...(catalog.out.get(chapterFocus) || []), ...(catalog.inc.get(chapterFocus) || [])])
        if (e.kind === "suggestion" || e.kind === "source" || e.kind === "inference") include(e.from === chapterFocus ? e.to : e.from);
      include(selected);
      return [...ids].map(id => catalog.items.get(id));
    }
    // Keep the focused material on the board even when the overview has many unrelated claims.
    if (selected) {
      include(selected);
      let parent = catalog.items.get(selected)?.parent;
      while (parent) {
        include(parent);
        expanded.add(parent);
        parent = catalog.items.get(parent)?.parent;
      }
      for (const e of [...(catalog.inc.get(selected) || []), ...(catalog.out.get(selected) || [])]) {
        if (e.kind !== "catalog" || expanded.has(selected) || e.to === selected)
          include(e.from === selected ? e.to : e.from);
        if (ids.size >= (selected === "vault" || selected === "clips" ? 10 : 72)) break;
      }
    }
    include("library");
    for (const t of topicList) include("topic:" + t.id);
    if (clips.length) {
      include("clips");
      for (const clip of clips.slice(0, 4)) include("clip:" + clip.id);
    }
    if (vault.vault) {
      include("vault");
      const linked = vault.notes.filter((n) => n.links.length).slice(0, 3);
      for (const n of linked.length ? linked : vault.notes.slice(0, 3)) {
        include("note:" + n.path);
        if (n.links[0]) include("note:" + n.links[0]);
      }
    }
    for (const n of discoveries) if (n.status === "confirmed" && ids.size < 60) include("discovery:" + n.id);
    for (const n of catalog.items.values())
      if (n.kind === "book" || n.kind === "claim") {
        if (ids.size >= 80) break;
        include(n.id);
      }
    for (const id of expanded)
      for (const e of catalog.out.get(id) || [])
        if (e.kind === "catalog" && ids.size < 120) {
          include(e.from);
          include(e.to);
        }
    // Notes appear on the board when they actually relate to a visible claim, or when the learner opens one.
    for (const id of [...ids])
      for (const e of catalog.out.get(id) || []) if (e.kind === "binding" && ids.size < 150) include(e.to);
    if (!ids.size && vault.notes.length) include("note:" + vault.notes[0].path);
    return Array.from(catalog.items.values()).filter((node) => ids.has(node.id));
  }
  function refreshMap() {
    nodes = visibleItems();
    const ids = new Set(nodes.map((n) => n.id));
    edges = nodes.flatMap((n) => (catalog.out.get(n.id) || []).filter((e) =>
      ids.has(e.to) && (!topic || !e.topicId || e.topicId === topic.id) && (!topic || !e.relation || window.LearnTopics.inTopic(e.relation, topic.id))));
    reviewRows();
    positions = topic && !chapterFocus && !clipFocus && nodes.length >= 7
      ? window.LearnTopics.layout(nodes, topic, stage.clientWidth < 600) : layoutKnowledge(nodes, edges, Math.max(0.75, (stage.clientWidth || 900) / (stage.clientHeight || 600)));
    for (const n of nodes) {
      const saved = manual[storedKey(n.id)];
      if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y))
        positions.set(n.id, { x: saved.x, y: saved.y });
    }
    count.textContent =
      (library.status === "rejected" ? "资料目录暂时无法加载 · " : "") +
      nodes.length +
      " 个可见节点 · " +
      edges.length +
      " 条连线";
    if (topic) count.textContent += " · " + displayedLinks.filter(r => r.status === "pending").length + " 条剪藏关联待确认";
    cards.replaceChildren();
    if (!nodes.length) {
      cards.append(
        emptyState("network", "画布中还没有节点", "导入阅读资料、保存课程命题，或关联一个 Obsidian 库。"),
      );
    }
    for (const n of nodes) {
      const card = button(
        "",
        () => {
          if (!skipClick) selectNode(n.id);
        },
        true,
      );
      card.className = "atlas-card type-" + n.kind;
      card.dataset.node = n.id;
      card.setAttribute("aria-pressed", String(selected === n.id));
      card.title = n.title;
      const meta = element("span", "atlas-card-meta", n.record?.isExample ? "示例命题" : mapKinds[n.kind][0]);
      meta.prepend(icon(mapKinds[n.kind][1]));
      if (n.kind === "claim") meta.append(element("small", "atlas-state", statusNames[n.record.status]));
      if (n.kind === "book" && n.doc.kind === "web")
        meta.append(h("small", (n.doc.chapters?.length || 0) + " 章"));
      else if (n.kind === "book" && n.doc.kind === "markdown")
        meta.append(h("small", "Markdown"));
      card.append(meta, h("strong", n.title));
      const pos = positions.get(n.id);
      card.style.transform = "translate(" + pos.x + "px," + pos.y + "px)";
      cards.append(card);
    }
    drawEdges();
    transform();
  }
  function drawEdges() {
    lines.replaceChildren();
    lines.classList.remove("tracing");
    const ports = new Map(nodes.map(n => [n.id, new Set()]));
    const defs = svgNode("defs", {});
    lines.append(defs);
    for (const kind of ["catalog", "source", "dependency", "binding", "wikilink", "membership", "suggestion", "inference", "topicResource", "linkPending", "linkConfirmed", "material"]) {
      const marker = svgNode("marker", {
        id: "atlas-arrow-" + kind,
        viewBox: "0 0 10 10",
        refX: 9,
        refY: 5,
        markerWidth: 6,
        markerHeight: 6,
        orient: "auto-start-reverse",
      });
      marker.append(svgNode("path", { d: "M0 0 L10 5 L0 10 Z", class: "atlas-tip edge-" + kind }));
      defs.append(marker);
    }
    for (const e of edges) {
      const a = positions.get(e.from),
        b = positions.get(e.to);
      if (!a || !b) continue;
      const forward = b.x >= a.x,
        w = cardSize.width,
        sy = a.y + cardSize.height / 2,
        ey = b.y + cardSize.height / 2;
      const sameColumn = Math.abs(a.x-b.x)<2;
      const sx = a.x + (forward || sameColumn ? w : 0),
        ex = b.x + (!forward || sameColumn ? w : 0);
      ports.get(e.from).add(forward || sameColumn ? "right" : "left");
      ports.get(e.to).add(!forward || sameColumn ? "right" : "left");
      const bend = Math.max(30, Math.abs(ex - sx) * 0.48) * (forward ? 1 : -1);
      const path = svgNode("path", {
        d: `M ${sx} ${sy} C ${sx + bend} ${sy}, ${ex + (sameColumn ? bend : -bend)} ${ey}, ${ex} ${ey}`,
        class: "atlas-line edge-" + e.kind + (e.from === selected || e.to === selected ? " is-context" : ""),
        "marker-end": "url(#atlas-arrow-" + e.kind + ")",
      });
      const title = svgNode("title", {});
      title.textContent = e.label;
      path.append(title);
      path.dataset.from = e.from;
      path.dataset.to = e.to;
      lines.append(path);
      if (e.relation) {
        path.classList.add("reviewable");
        path.setAttribute("role", "button");
        path.setAttribute("tabindex", "0");
        path.setAttribute("aria-label", e.label + " · " + e.relation.targetTitle + "，查看依据");
        const openReview = () => reviewer.focus(e.relation.id);
        path.addEventListener("click", openReview);
        path.addEventListener("keydown", event => {
          if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openReview(); }
        });
      }
      if (edges.length <= 160 || e.from === selected || e.to === selected) {
        const label = svgNode("text", {
          x: (sx + ex) / 2 + (sameColumn ? 33 : 0),
          y: (sy + ey) / 2 - 7,
          class: "atlas-edge-label" + (edges.length > 12 && e.from !== selected && e.to !== selected ? " on-trace" : ""),
          "text-anchor": "middle",
        });
        label.dataset.from = e.from;
        label.dataset.to = e.to;
        label.textContent = e.kind === "wikilink" ? "笔记引用" : e.label;
        lines.append(label);
      }
    }
    for (const card of cards.querySelectorAll("[data-node]")) {
      card.dataset.ports = [...ports.get(card.dataset.node)].join(" ");
    }
  }
  function traceNode(node) {
    lines.classList.toggle("tracing", Boolean(node));
    for (const stroke of lines.querySelectorAll("[data-from]")) {
      stroke.classList.toggle("traced", Boolean(node && (stroke.dataset.from === node || stroke.dataset.to === node)));
    }
  }
  cards.onpointerover = e => {
    if (e.pointerType === "mouse") traceNode(e.target.closest("[data-node]")?.dataset.node);
  };
  cards.onpointerleave = () => traceNode(null);
  cards.onfocusin = e => traceNode(e.target.closest("[data-node]")?.dataset.node);
  cards.onfocusout = e => traceNode(e.relatedTarget?.closest?.("[data-node]")?.dataset.node);
  function transform() {
    world.style.transform = `translate(${dx}px,${dy}px) scale(${scale})`;

    zoomLabel.textContent = Math.round(scale * 100) + "%";
  }
  function bounds() {
    const pos = [...positions.values()];
    return {
      minX: Math.min(...pos.map((p) => p.x)),
      minY: Math.min(...pos.map((p) => p.y)),
      maxX: Math.max(...pos.map((p) => p.x + cardSize.width)),
      maxY: Math.max(...pos.map((p) => p.y + cardSize.height)),
    };
  }
  function fit(readable = false) {
    if (!nodes.length) {
      dx = 20;
      dy = 52;
      scale = 1;
      transform();
      return;
    }
    const b = bounds(),
      width = stage.clientWidth,
      height = stage.clientHeight;
    if (!width || !height) return;
    scale = Math.max(
      0.12,
      Math.min(1.15, (width - 38) / (b.maxX - b.minX), (height - 40) / (b.maxY - b.minY)),
    );
    dx = (width - (b.minX + b.maxX) * scale) / 2;
    dy = (height - (b.minY + b.maxY) * scale) / 2;
    const minimum = width < 600 ? 0.94 : 0.80;
    if (readable && scale < minimum) {
      const entry = positions.get(selected) || positions.get("topic:" + (topic?.id || topicList[0]?.id)) || positions.get("library") || positions.get(nodes[0].id);
      scale = minimum;
      const around = (start, size, min, max, screen) => {
        const centered = screen / 2 - (start + size / 2) * scale;
        if ((max - min) * scale < screen - 36) return (screen - (min + max) * scale) / 2;
        return Math.min(18 - min * scale, Math.max(screen - 18 - max * scale, centered));
      };
      dx = around(entry.x, cardSize.width, b.minX, b.maxX, width);
      dy = around(entry.y, cardSize.height, b.minY, b.maxY, height);
    }
    transform();
  }
  function zoom(factor, x = stage.clientWidth / 2, y = stage.clientHeight / 2) {
    const next = Math.max(0.12, Math.min(2.4, scale * factor));
    dx = x - ((x - dx) * next) / scale;
    dy = y - ((y - dy) * next) / scale;
    scale = next;
    transform();
  }
  function selectNode(id, center = false) {
    const target = catalog.items.get(id);
    if (!target || !permitted(id)) return;
    const before = selected, oldChapter = chapterFocus;
    if (target.kind === "clip") clipFocus = target.id;
    else if (clipFocus && !(catalog.out.get(clipFocus) || []).some(e => e.to === id && e.relation)) clipFocus = null;
    if (target.kind === "chapter") chapterFocus = target.id;
    else if (!chapterFocus || !(catalog.out.get(chapterFocus) || []).some(e => e.to === id && e.kind === "suggestion"))
      chapterFocus = null;
    if (oldChapter !== chapterFocus) rebuild();
    selected = id;
    const url = new URL(location.href);
    if (chapterFocus) {
      const chapter = catalog.items.get(chapterFocus);
      url.searchParams.set("doc", chapter.doc.id);
      url.searchParams.set("page", chapter.chapter.page);
    } else {
      url.searchParams.delete("doc");
      url.searchParams.delete("page");
    }
    if (clipFocus) url.searchParams.set("clip", clipFocus.slice(5));
    else url.searchParams.delete("clip");
    if (target.kind === "discovery") url.searchParams.set("discovery", target.record.id);
    else url.searchParams.delete("discovery");
    if (id.startsWith("claim:")) url.searchParams.set("claim", id.slice(6));
    else url.searchParams.delete("claim");
    history.replaceState(null, "", url);
    refreshMap();
    renderInspector();
    if (chapterFocus || target.kind === "discovery") { fit(true); return; }
    if (center || !before) {
      const p = positions.get(id);
      if (p) {
        scale = Math.max(0.75, scale);
        dx = stage.clientWidth / 2 - (p.x + cardSize.width / 2) * scale;
        dy = stage.clientHeight / 2 - (p.y + cardSize.height / 2) * scale;
        transform();
      }
    }
  }
  function exportCanvas() {
    const items = nodes.map((n) => {
      const p = positions.get(n.id),
        base = {
          id: n.id,
          x: Math.round(p.x),
          y: Math.round(p.y),
          width: cardSize.width,
          height: cardSize.height,
        };
      if (n.kind === "note") return { ...base, type: "file", file: n.note.path, color: "6" };
      if (n.kind === "discovery") {
        const text = [n.title, n.record.principle, n.record.transfer, "失效条件 · " + n.record.limit,
          "验证方法 · " + n.record.experiment, ...n.record.sources.map(s => "「" + s.quote + "」 — " + s.title)].join("\n\n");
        return { ...base, type: "text", text, color: "4" };
      }
      const href = n.href ? new URL(n.href, location.origin).href : null;
      return {
        ...base,
        type: "text",
        text: n.title + (href ? "\n\n[打开资料](" + href + ")" : ""),
        color: n.kind === "claim" ? "4" : "5",
      };
    });
    const exported = {
      nodes: items,
      edges: edges.map((e, i) => ({
        id: "edge:" + i,
        fromNode: e.from,
        toNode: e.to,
        label: e.label,
        toEnd: "arrow",
      })),
    };
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(exported, null, 2)], { type: "application/json" }),
    );
    const a = link("", url);
    a.download = "Learn Agent 知识图谱.canvas";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }
  function renderInspector() {
    const n = catalog.items.get(selected);
    inspector.replaceChildren();
    inspector.hidden = !n;
    frame.classList.toggle("has-selection", Boolean(n));
    if (!n) return;
    const bar = element("div", "atlas-detail-head");
    bar.append(element("strong", "", mapKinds[n.kind][0]));
    const close = button(
      "×",
      () => {
        selected = null;
        chapterFocus = null;
        clipFocus = null;
        rebuild();
        const url = new URL(location.href);
        url.searchParams.delete("doc");
        url.searchParams.delete("page");
        url.searchParams.delete("claim");
        url.searchParams.delete("discovery");
        url.searchParams.delete("clip");
        history.replaceState(null, "", url);
        refreshMap();
        renderInspector();
        fit();
      },
      true,
    );
    close.setAttribute("aria-label", "关闭节点详情");
    bar.append(close);
    inspector.append(bar);
    if (n.kind === "claim") {
      const detail = claimDetail(n.record, graph, (id) => selectNode("claim:" + id, true));
      inspector.append(detail);
      const notes = element("section", "atlas-note-bindings");
      inspector.append(notes);
      window.ObsidianNotes.renderClaim(notes, n.record, vault, refreshVault);
    } else {
      const body = element("div", "atlas-detail-body");
      if (n.kind === "discovery") {
        body.append(window.LearnDiscovery.detail(n.record),
          button("在发现联系中查看", () => { switchView("discoveries"); explorer.select(n.record.id); }, true));
      } else body.append(h("h2", n.title));
      if (n.kind === "topic") {
        body.append(h("p",n.topic.goal));
        if (topic?.id !== n.topic.id) body.append(link("打开课题图谱", window.LearnTopics.mapUrl(n.topic.id), "button"));
        if (n.topic.sessionId) body.append(link("进入课题学习", "/learn?session=" + encodeURIComponent(n.topic.sessionId), "button quiet"));
        if (window.AgentHomeBot) {
          window.AgentHomeBot.mountGraphCard(body, {
            mode: "topic",
            topicId: n.topic.id,
            topicTitle: n.topic.title,
          });
        }
      }
      if (n.kind === "clip") {
        const preview = n.clip.quote || n.clip.content || "";
        const clippedText = preview.length > 1600 ? preview.slice(0, 1600) + "\n…" : preview;
        const quoteBox = element("blockquote", "atlas-clip-preview");
        quoteBox.append(renderMarkdownBlock(clippedText, { compact: true, idPrefix: "atlas-clip-" }).node);
        body.append(quoteBox);
        const row = displayedLinks.find(r => r.status === "pending") || displayedLinks[0];
        if (row) body.append(button("查看关联理由与出处", () => reviewer.focus(row.id), true));
        if (n.clip.note) body.append(renderMarkdownBlock(n.clip.note, { compact: true, idPrefix: "atlas-note-" }).node);
        body.append(button("从这段摘录发现联系", () => switchView("discoveries"), true));
      }
      if (n.kind === "clips") body.append(textLink("查看网页摘录", tabUrl("library")));
      if (n.kind === "evidence") body.append(h("blockquote", n.source.quote));
      if (n.kind === "note") {
        body.append(
          element("p", "muted", n.note.path),
          link("在 Obsidian 打开", window.ObsidianNotes.openHref(n.vaultName || vault.vault, n.note.path), "button quiet"),
        );
      }
      if (n.kind === "vault")
        body.append(element("p", "muted", vault.notes.length + " 篇本地笔记，可按标题、标签或章节名搜索。"));
      if (n.kind === "library") body.append(textLink("打开阅读资料", tabUrl("library")));
      if (n.href) body.append(link(n.kind === "chapter" ? "阅读这一章" : n.kind === "clip" ? "查看摘录" : "打开阅读", n.href, "button"));
      if (n.kind === "book") {
        if (window.AgentHomeBot) {
          window.AgentHomeBot.mountGraphCard(body, {
            mode: "document",
            documentId: n.doc.id,
            documentTitle: n.doc.title,
          });
        }
        const materialEdges = [...(catalog.out.get(n.id) || []), ...(catalog.inc.get(n.id) || [])]
          .filter(edge => edge.connection && (!topic || edge.topicId === topic.id));
        if (materialEdges.length) {
          const related = element("section","topic-material-evidence");
          related.append(h("h3","资料之间的联系"));
          for (const edge of materialEdges) {
            const neighbour = catalog.items.get(edge.from === n.id ? edge.to : edge.from);
            const box = h("figure");
            box.append(h("figcaption",edge.label + " · " + neighbour.title), h("p",edge.connection.reason),
              h("blockquote",edge.connection.quote));
            const href = window.LearnTopics.safeHref(edge.connection.url);
            if (href) {
              const source = textLink("核对原文",href);
              source.target = "_blank"; source.rel = "noopener noreferrer";
              box.append(source);
            }
            related.append(box);
          }
          body.append(related);
        }
      }
      if (n.kind === "chapter")
        body.append(
          link(
            "学这一章",
            "/learn?" + new URLSearchParams({ doc: n.doc.id, page: n.chapter.page, chapter: n.title }),
            "button quiet",
          ),
        );
      if (n.kind === "chapter") {
        const notes = element("section", "atlas-related chapter-matches");
        const matches = (catalog.out.get(n.id) || []).filter(e => e.kind === "suggestion");
        notes.append(h("h3", "本章相关笔记" + (matches.length ? " · " + matches.length : "")));
        if (!matches.length) notes.append(element("p", "muted", vault.vault
          ? "当前索引中还没有匹配到本章的笔记。" : "连接 Obsidian 后，这里会显示本章的相关笔记。"));
        for (const edge of matches) {
          const note = catalog.items.get(edge.to);
          const row = button("", () => selectNode(note.id, true), true);
          row.append(h("strong", note.title), h("small", edge.reason));
          notes.append(row);
        }
        body.append(notes, button("从本章发现联系", () => switchView("discoveries"), true));
      }
      const children = (catalog.out.get(n.id) || []).filter((e) => e.kind === "catalog");
      if (children.length && n.kind !== "library") {
        const toggle = button(
          expanded.has(n.id) ? "收起分支" : "在画布展开目录",
          () => {
            if (expanded.has(n.id)) expanded.delete(n.id);
            else expanded.add(n.id);
            refreshMap();
            renderInspector();
            fit();
          },
          true,
        );
        body.append(toggle);
      }
      const relations = [
        ...(catalog.inc.get(n.id) || []).map((e) => [e.from, e.label]),
        ...(catalog.out.get(n.id) || []).filter(e => e.kind !== "suggestion").map((e) => [e.to, e.label]),
      ].filter(([id]) => permitted(id));
      if (relations.length) {
        const related = element("div", "atlas-related");
        related.append(h("h3", "相连节点"));
        for (const [id, relation] of relations.slice(0, 60)) {
          const neighbour = catalog.items.get(id);
          if (!neighbour) continue;
          const r = button("", () => selectNode(id, true), true);
          r.append(h("small", relation), h("span", neighbour.title), icon("chevron"));
          related.append(r);
        }
        if (relations.length > 60) related.append(element("p", "muted", "其余节点可通过上方搜索定位。"));
        body.append(related);
      }
      inspector.append(body);
    }
  }
  function find() {
    const needle = search.input.value.trim().toLocaleLowerCase();
    results.replaceChildren();
    results.hidden = !needle;
    if (!needle) return;
    const hits = [];
    for (const n of catalog.items.values())
      if (permitted(n.id) &&
        (n.title + " " + (n.clip?.quote || "") + " " + (n.clip?.note || "") + " " + (n.note?.path || "") + " " + (n.note?.keywords || []).join(" "))
          .toLocaleLowerCase()
          .includes(needle)
      ) {
        hits.push(n);
        if (hits.length === 30) break;
      }
    for (const n of hits) {
      const hit = button(
        "",
        () => {
          results.hidden = true;
          search.input.value = "";
          selectNode(n.id, true);
        },
        true,
      );
      hit.append(h("small", mapKinds[n.kind][0]), h("span", n.title));
      results.append(hit);
    }
    if (!hits.length) results.append(element("span", "muted", "没有匹配的节点"));
  }
  search.input.oninput = find;
  search.input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      results.hidden = true;
    }
    if (e.key === "Enter" && !results.hidden) {
      results.querySelector("button")?.click();
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      results.querySelector("button")?.focus();
    }
  });
  searchWrap.addEventListener("focusout", (e) => {
    if (!searchWrap.contains(e.relatedTarget)) results.hidden = true;
  });
  stage.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const r = stage.getBoundingClientRect();
      zoom(Math.exp(-Math.max(-160, Math.min(160, e.deltaY)) * 0.003), e.clientX - r.left, e.clientY - r.top);
    },
    { passive: false },
  );
  stage.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !e.isPrimary) return;
    const card = e.target.closest(".atlas-card");
    pressed = {
      pointer: e.pointerId,
      id: card?.dataset.node,
      x: e.clientX,
      y: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      moved: false,
    };
  });
  stage.addEventListener("pointermove", (e) => {
    if (!pressed || pressed.pointer !== e.pointerId) return;
    if (!pressed.moved && Math.hypot(e.clientX - pressed.x, e.clientY - pressed.y) < 4) return;
    if (!pressed.moved) {
      stage.setPointerCapture(e.pointerId);
      stage.classList.add("dragging");
      pressed.moved = true;
    }
    const mx = e.clientX - pressed.lastX,
      my = e.clientY - pressed.lastY;
    if (pressed.id) {
      const pos = positions.get(pressed.id);
      pos.x += mx / scale;
      pos.y += my / scale;
      const card = cards.querySelector('[data-node="' + CSS.escape(pressed.id) + '"]');
      card.style.transform = `translate(${pos.x}px,${pos.y}px)`;
      drawEdges();
    } else {
      dx += mx;
      dy += my;
      transform();
    }
    pressed.lastX = e.clientX;
    pressed.lastY = e.clientY;
  });
  function endDrag(e) {
    if (!pressed || pressed.pointer !== e.pointerId) return;
    if (pressed.moved) {
      skipClick = true;
      setTimeout(() => (skipClick = false), 0);
      if (pressed.id) {
        manual[storedKey(pressed.id)] = positions.get(pressed.id);
        storePositions();
      }
    }
    if (stage.hasPointerCapture(e.pointerId)) stage.releasePointerCapture(e.pointerId);
    stage.classList.remove("dragging");
    pressed = null;
  }
  stage.onpointerup = endDrag;
  stage.onpointercancel = endDrag;
  stage.onpointerleave = (e) => {
    if (pressed && !pressed.moved) endDrag(e);
  };
  stage.onkeydown = (e) => {
    const delta = { ArrowLeft: [50, 0], ArrowRight: [-50, 0], ArrowUp: [0, 50], ArrowDown: [0, -50] }[e.key];
    if (delta) {
      e.preventDefault();
      dx += delta[0];
      dy += delta[1];
      transform();
    } else if (e.key === "+") zoom(1.25);
    else if (e.key === "-") zoom(0.8);
  };
  const synced = () => {
    if (host.isConnected) refreshVault();
    else window.removeEventListener("obsidian-updated", synced);
  };
  window.addEventListener("obsidian-updated", synced);
  // A general map left open alongside the reader follows the last chapter read in another tab.
  if (!topic && !initialClip && !selectedDiscovery && !query.has("doc") && !validClaim) {
    const followReading = event => {
      if (!host.isConnected) { window.removeEventListener("storage", followReading); return; }
      if (event.key !== window.ChapterNotes.lastKey || (selected && selected !== chapterFocus)) return;
      const recent = window.ChapterNotes.recent();
      if (recent) selectNode("chapter:" + recent.doc + ":" + recent.page);
    };
    window.addEventListener("storage", followReading);
  }
  let linkSignature = JSON.stringify(clipLinks), polling = false;
  const pollLinks = async () => {
    if (!host.isConnected) { clearInterval(pollTimer); window.removeEventListener("focus", pollLinks); return; }
    if (document.hidden || polling) return;
    polling = true;
    try {
      const {links} = await readData("/api/learn/clip-links");
      if (!host.isConnected) return;
      const signature = JSON.stringify(links);
      if (signature === linkSignature) return;
      if (links.some(r => !clips.some(c => c.id === r.clipId))) {
        const list = await readData("/api/learn/clips");
        clips = list.clips;
      }
      linkSignature = signature;
      clipLinks = links;
      rebuild(); refreshMap(); renderInspector();
    } catch {} finally { polling = false; }
  };
  const pollTimer = setInterval(pollLinks,12000);
  window.addEventListener("focus", pollLinks);
  settingsLabel.textContent = vault.vault || "关联 Obsidian";
  settingsLabel.prepend(icon("network"));
  refreshMap();
  renderInspector();
  switchView(["discoveries", "list"].includes(query.get("view")) ? query.get("view") : "map");
}
