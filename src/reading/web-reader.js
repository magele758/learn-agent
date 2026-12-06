"use strict";

(function () {
  const body = document.body;
  const page = Number(body.dataset.openPage);
  const doc = document.getElementById("notes-panel").dataset.documentId;
  const nav = document.getElementById("web-toc");
  const copy = document.getElementById("chapter-copy");
  const rail = document.getElementById("tab-rail");
  const toolbar = document.getElementById("selection-toolbar");
  const scroll = document.getElementById("web-scroll");
  const message = document.getElementById("reader-message");
  const bookmark = "learn-agent:web-chapter:" + doc;
  const chapterLinks = new Map();
  const labels = Object.create(null);
  for (const link of nav.querySelectorAll("a[data-chapter-page]")) {
    const number = Number(link.dataset.chapterPage);
    chapterLinks.set(number, link);
    labels[number] = link.dataset.chapterTitle;
  }
  window.__chapterLabels = labels;
  window.__pdfPage = page;

  // Explicit lesson and annotation links always take precedence over a saved chapter.
  try {
    const saved = Number(localStorage.getItem(bookmark));
    if (body.dataset.explicitPage === "false" && saved !== page && chapterLinks.has(saved)) {
      location.replace(chapterLinks.get(saved).href);
      return;
    }
    localStorage.setItem(bookmark, String(page));
  } catch {}

  window.ChapterNotes.remember(doc, page);
  const noteMenu = document.getElementById("chapter-notes");
  const matchContext = JSON.parse(noteMenu.dataset.context);
  const noteList = document.getElementById("related-notes");
  fetch("/api/learn/topics", { cache: "no-store" }).then(async response => {
    if (!response.ok) return;
    const {topics} = await response.json();
    const chapterMap = noteMenu.querySelector(".chapter-map");
    for (const topic of topics.filter(t => t.documentIds.includes(doc))) {
      const link = document.createElement("a");
      link.className = "chapter-map";
      link.href = "/learn?" + new URLSearchParams({ tab:"knowledge", topic:topic.id });
      link.textContent = topic.title + " · 课题图谱 →";
      chapterMap.after(link);
    }
  }).catch(() => {});

  let refreshNumber = 0;
  async function refreshChapterNotes() {
    const number = ++refreshNumber;
    try {
      const vault = await window.ObsidianNotes.load();
      if (number !== refreshNumber) return;
      const matches = window.ChapterNotes.match(vault.notes, matchContext, document.querySelector(".book-title").textContent);
      noteList.replaceChildren();
      document.getElementById("related-count").textContent = matches.length ? " · " + matches.length : "";
      if (!matches.length) noteList.textContent = vault.vault ? "当前索引中还没有匹配到本章的笔记。" : "连接 Obsidian 后会自动显示相关笔记。";
      for (const match of matches) {
        const item = document.createElement("a");
        item.href = window.ObsidianNotes.openHref(vault.vault, match.note.path);
        const title = document.createElement("span");
        title.textContent = match.note.title;
        const reason = document.createElement("small");
        reason.textContent = match.reason;
        item.append(title, reason);
        noteList.append(item);
      }
    } catch {
      noteList.textContent = "笔记索引暂时无法读取。";
    }
  }
  refreshChapterNotes();
  window.addEventListener("obsidian-updated", refreshChapterNotes);
  window.addEventListener("obsidian-scope-changed", () => {
    refreshNumber++;
    noteList.replaceChildren();
    document.getElementById("related-count").textContent = "";
    void refreshChapterNotes();
  });
  document.addEventListener("click", event => {
    if (noteMenu.open && !noteMenu.contains(event.target)) noteMenu.open = false;
  });
  noteMenu.addEventListener("keydown", event => {
    if (event.key === "Escape") { noteMenu.open = false; noteMenu.querySelector("summary").focus(); }
  });

  const mobile = matchMedia("(max-width: 840px)");
  const viewPreference = "learn-agent:web-reader-view";
  const request = new URLSearchParams(location.search);
  const original = document.getElementById("web-original");
  const iframe = original.querySelector("iframe");
  const modeButtons = [...document.querySelectorAll(".reader-modes button")];
  const studyAnchorTarget = /^#(?:section-\d+|chapter-title)$/.test(location.hash);
  let mode = request.get("view");
  if (mode !== "study" && mode !== "original") {
    try { mode = localStorage.getItem(viewPreference); } catch {}
  }
  function hideToolbar() {
    toolbar.hidden = true;
  }
  window.__hideSelectionToolbar = hideToolbar;
  let iframeLoaded = false;
  let pendingOriginalQuote = "";
  let originalBinding = null;

  function showMode(next, remember = false) {
    hideToolbar();
    mode = next === "study" ? "study" : "original";
    const showOriginal = mode === "original";
    body.dataset.readerMode = mode;
    scroll.hidden = showOriginal;
    original.hidden = !showOriginal;
    if (showOriginal && !iframe.getAttribute("src")) {
      iframeLoaded = false;
      const url = new URL(iframe.dataset.src, location.origin);
      if (request.get("anchor")) url.hash = request.get("anchor");
      iframe.src = url.href;
    }
    for (const button of modeButtons)
      button.setAttribute("aria-pressed", String(button.dataset.readerMode === mode));
    nav.open = !showOriginal && !mobile.matches;
    if (remember) {
      try { localStorage.setItem(viewPreference, mode); } catch {}
      const url = new URL(location.href);
      url.searchParams.set("view", mode);
      if (showOriginal) {
        url.searchParams.delete("at");
        url.searchParams.delete("quote");
        url.hash = "";
      }
      history.replaceState(null, "", url);
    }
  }
  for (const button of modeButtons) button.addEventListener("click", () => showMode(button.dataset.readerMode, true));
  showMode(studyAnchorTarget ? "study" : mode);
  mobile.addEventListener("change", () => {
    nav.open = mode === "study" && !mobile.matches;
  });
  const active = chapterLinks.get(page);
  for (const toggle of nav.querySelectorAll(".branch-toggle")) {
    const children = document.getElementById(toggle.getAttribute("aria-controls"));
    function setExpanded(expanded) {
      children.hidden = !expanded;
      toggle.setAttribute("aria-expanded", String(expanded));
    }
    setExpanded(children.contains(active) || toggle.parentElement.contains(active));
    toggle.addEventListener("click", () => setExpanded(children.hidden));
  }
  function keepActiveInView() {
    if (!active || !nav.open) return;
    const popup = mode === "original" || mobile.matches;
    const area = popup ? nav.querySelector("nav") : nav;
    const bounds = area.getBoundingClientRect();
    const link = active.getBoundingClientRect();
    const top = bounds.top + (popup ? 0 : nav.querySelector("summary").offsetHeight);
    if (link.top < top || link.bottom > bounds.bottom) area.scrollTop += link.top - top;
  }
  requestAnimationFrame(keepActiveInView);
  nav.addEventListener("toggle", keepActiveInView);
  document.addEventListener("click", (event) => {
    if ((mobile.matches || mode === "original") && nav.open && !nav.contains(event.target)) nav.open = false;
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && (mobile.matches || mode === "original") && nav.open) {
      nav.open = false;
      nav.querySelector("summary").focus();
    }
  });

  let lastQuote = "";
  function handleSelect(quote, range, frameEl) {
    window.__pendingHighlight = { page, quote };
    document.getElementById("picked").textContent = quote;
    if (quote !== lastQuote) {
      document.getElementById("note").value = "";
      document.getElementById("question").value = "";
      lastQuote = quote;
    }
    window.LearnHighlights.positionToolbar(toolbar, range, frameEl);
  }

  window.LearnHighlights.bindSelection({
    doc: document,
    win: window,
    toolbar,
    getRoots: () => [copy],
    scrollTargets: [scroll],
    isActive: () => mode === "study",
    onSelect: handleSelect,
    onHide: hideToolbar,
  });

  function bindOriginalIframe() {
    if (originalBinding) {
      originalBinding.destroy();
      originalBinding = null;
    }
    let frameDoc = null;
    let frameWin = null;
    try {
      frameDoc = iframe.contentDocument;
      frameWin = iframe.contentWindow;
    } catch {
      return;
    }
    if (!frameDoc || !frameDoc.body || !frameWin) return;
    originalBinding = window.LearnHighlights.bindSelection({
      doc: frameDoc,
      win: frameWin,
      frameEl: iframe,
      toolbar,
      getRoots: () => [frameDoc.body],
      isActive: () => mode === "original",
      onSelect: handleSelect,
      onHide: hideToolbar,
      onEscape: () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })),
    });
  }

  iframe.addEventListener("load", () => {
    iframeLoaded = true;
    bindOriginalIframe();
    if (pendingOriginalQuote) {
      const queued = pendingOriginalQuote;
      pendingOriginalQuote = "";
      markQuote(queued);
    }
  });

  function originalBodyDoc() {
    try {
      if (iframeLoaded && iframe.contentDocument?.body) return iframe.contentDocument;
    } catch {}
    return null;
  }

  // Annotations use the same whitespace-insensitive comparison as the server; text can span DOM blocks.
  function markQuote(quote) {
    if (!String(quote || "").trim()) return;
    if (mode === "original") {
      const frameDoc = originalBodyDoc();
      if (frameDoc) {
        window.LearnHighlights.clearMarks([copy], document);
        if (window.LearnHighlights.markQuote([frameDoc.body], quote, frameDoc)) {
          message.textContent = "";
          return;
        }
        // Fallback to study view when a quote only exists in extracted study text.
        showMode("study");
      } else if (iframe.getAttribute("src")) {
        pendingOriginalQuote = quote;
        return;
      }
    }
    const frameDoc = originalBodyDoc();
    if (frameDoc) window.LearnHighlights.clearMarks([frameDoc.body], frameDoc);
    if (window.LearnHighlights.markQuote([copy], quote, document)) {
      message.textContent = "";
    } else {
      message.textContent = "已打开来源章节，当前正文中找不到这段原句。";
    }
  }

  window.__locateQuote = function (targetPage, quote, annotationId) {
    if (targetPage === page) {
      markQuote(quote);
      return;
    }
    const link = chapterLinks.get(targetPage);
    if (!link) {
      message.textContent = "这条批注所属的章节尚未导入。";
      return;
    }
    const url = new URL(link.href);
    if (annotationId) {
      url.searchParams.set("at", annotationId);
      url.hash = "note";
    }
    location.assign(url);
  };

  rail.addEventListener("click", (event) => {
    const row = event.target.closest("button[data-id]");
    if (row && typeof window.findItem === "function") {
      const item = window.findItem(row.dataset.id);
      if (item) markQuote(item.quote);
    }
  });
  const at = new URLSearchParams(location.search).get("at");
  if (at && location.hash === "#note") window.__openAnnotationId = at;
  if (body.dataset.openQuote) markQuote(body.dataset.openQuote);
})();
