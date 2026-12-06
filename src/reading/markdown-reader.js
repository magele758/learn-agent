"use strict";

(function () {
  var body = document.body;
  var page = 1;
  var doc = document.getElementById("notes-panel").dataset.documentId;
  var docTitle = body.dataset.docTitle || document.querySelector(".book-title")?.textContent || "Markdown 文档";
  var nav = document.getElementById("web-toc");
  var copy = document.getElementById("chapter-copy");
  var rail = document.getElementById("tab-rail");
  var toolbar = document.getElementById("selection-toolbar");
  var scroll = document.getElementById("web-scroll");
  var message = document.getElementById("reader-message");

  window.__chapterLabels = { 1: docTitle };
  window.__pdfPage = page;

  if (window.ChapterNotes && typeof window.ChapterNotes.remember === "function") {
    window.ChapterNotes.remember(doc, page);
  }

  var noteMenu = document.getElementById("chapter-notes");
  var matchContext = JSON.parse(noteMenu.dataset.context || "{}");
  var noteList = document.getElementById("related-notes");

  fetch("/api/learn/topics", { cache: "no-store" })
    .then(async function (response) {
      if (!response.ok) return;
      var payload = await response.json();
      var topics = payload.topics || [];
      var chapterMap = noteMenu.querySelector(".chapter-map");
      for (var topic of topics.filter(function (t) { return t.documentIds.includes(doc); })) {
        var link = document.createElement("a");
        link.className = "chapter-map";
        link.href = "/learn?" + new URLSearchParams({ tab: "knowledge", topic: topic.id });
        link.textContent = topic.title + " · 课题图谱 →";
        chapterMap.after(link);
      }
    })
    .catch(function () {});

  var refreshNumber = 0;
  async function refreshRelatedNotes() {
    var number = ++refreshNumber;
    try {
      var vault = await window.ObsidianNotes.load();
      if (number !== refreshNumber) return;
      var matches = window.ChapterNotes.match(vault.notes, matchContext, docTitle);
      noteList.replaceChildren();
      document.getElementById("related-count").textContent = matches.length ? " · " + matches.length : "";
      if (!matches.length) {
        noteList.textContent = vault.vault ? "当前索引中还没有匹配到本文的笔记。" : "连接 Obsidian 后会自动显示相关笔记。";
      }
      for (var match of matches) {
        var item = document.createElement("a");
        item.href = window.ObsidianNotes.openHref(vault.vault, match.note.path);
        var title = document.createElement("span");
        title.textContent = match.note.title;
        var reason = document.createElement("small");
        reason.textContent = match.reason;
        item.append(title, reason);
        noteList.append(item);
      }
    } catch {
      noteList.textContent = "笔记索引暂时无法读取。";
    }
  }
  refreshRelatedNotes();
  window.addEventListener("obsidian-updated", refreshRelatedNotes);
  window.addEventListener("obsidian-scope-changed", function () {
    refreshNumber++;
    noteList.replaceChildren();
    document.getElementById("related-count").textContent = "";
    void refreshRelatedNotes();
  });
  document.addEventListener("click", function (event) {
    if (noteMenu.open && !noteMenu.contains(event.target)) noteMenu.open = false;
  });
  noteMenu.addEventListener("keydown", function (event) {
    if (event.key === "Escape") {
      noteMenu.open = false;
      noteMenu.querySelector("summary").focus();
    }
  });

  var mobile = matchMedia("(max-width: 840px)");
  if (mobile.matches) nav.open = false;
  mobile.addEventListener("change", function () {
    if (mobile.matches) nav.open = false;
  });

  // TOC click smooth navigation & scroll-spy
  var tocLinks = [...nav.querySelectorAll("a[data-heading-id]")];
  var headingEls = tocLinks
    .map(function (a) {
      return { link: a, el: document.getElementById(a.dataset.headingId) };
    })
    .filter(function (entry) { return Boolean(entry.el); });

  function highlightCurrentHeading() {
    if (!headingEls.length) return;
    var containerTop = scroll.getBoundingClientRect().top;
    var active = headingEls[0];
    for (var entry of headingEls) {
      if (entry.el.getBoundingClientRect().top - containerTop <= 88) active = entry;
      else break;
    }
    for (var row of headingEls) {
      if (row === active) row.link.setAttribute("aria-current", "location");
      else row.link.removeAttribute("aria-current");
    }
  }
  if (headingEls.length) {
    scroll.addEventListener("scroll", highlightCurrentHeading, { passive: true });
    requestAnimationFrame(highlightCurrentHeading);
  }
  nav.addEventListener("click", function (event) {
    var link = event.target.closest("a[data-heading-id]");
    if (!link) return;
    var target = document.getElementById(link.dataset.headingId);
    if (!target) return;
    event.preventDefault();
    target.scrollIntoView({ behavior: "smooth", block: "start" });
    history.replaceState(null, "", "#" + link.dataset.headingId);
    if (mobile.matches) nav.open = false;
  });
  document.addEventListener("click", function (event) {
    if (mobile.matches && nav.open && !nav.contains(event.target)) nav.open = false;
  });
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && mobile.matches && nav.open) {
      nav.open = false;
      nav.querySelector("summary").focus();
    }
  });

  function hideToolbar() {
    toolbar.hidden = true;
  }
  window.__hideSelectionToolbar = hideToolbar;
  var lastQuote = "";
  window.LearnHighlights.bindSelection({
    doc: document,
    win: window,
    toolbar: toolbar,
    getRoots: function () { return [copy]; },
    scrollTargets: [scroll],
    onSelect: function (quote, range) {
      window.__pendingHighlight = { page: page, quote: quote };
      document.getElementById("picked").textContent = quote;
      if (quote !== lastQuote) {
        document.getElementById("note").value = "";
        document.getElementById("question").value = "";
        lastQuote = quote;
      }
      window.LearnHighlights.positionToolbar(toolbar, range, null);
    },
    onHide: hideToolbar,
  });

  function markQuote(quote) {
    if (!String(quote || "").trim()) return;
    if (window.LearnHighlights.markQuote([copy], quote, document)) {
      message.textContent = "";
    } else {
      message.textContent = "已打开文档，当前正文中找不到这段原句。";
    }
  }

  window.__locateQuote = function (_targetPage, quote) {
    markQuote(quote);
  };

  rail.addEventListener("click", function (event) {
    var row = event.target.closest("button[data-id]");
    if (row && typeof window.findItem === "function") {
      var item = window.findItem(row.dataset.id);
      if (item) markQuote(item.quote);
    }
  });

  var at = new URLSearchParams(location.search).get("at");
  if (at && location.hash === "#note") window.__openAnnotationId = at;
  if (body.dataset.openQuote) markQuote(body.dataset.openQuote);
})();
