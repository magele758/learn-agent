"use strict";

window.LearnHighlights = (function () {
  var STRIP_CHAR = /[\s\u00a0\u200b\u200c\u200d\ufeff\u00ad]/;
  var STRIP_ALL = /[\s\u00a0\u200b\u200c\u200d\ufeff\u00ad]+/g;
  var HARD_EXCLUDED_SELECTOR =
    'input:not([type="checkbox"][disabled]), textarea, [contenteditable=""], [contenteditable="true"], #notes-panel, #selection-toolbar';
  var CHROME_EXCLUDED_SELECTOR =
    '.web-toc, .clip-toc, .clip-review, .chapter-neighbors, .chapter-tools, .reader-header, .sidebar, .topbar, .clip-actions, .clip-section-title';
  var SKIP_MARK_TAGS = {
    STYLE: 1,
    SCRIPT: 1,
    NOSCRIPT: 1,
    TEMPLATE: 1,
    TITLE: 1,
    SVG: 1,
    TEXTAREA: 1,
    OPTION: 1,
    SELECT: 1,
    BUTTON: 1,
  };

  function compactText(value) {
    return String(value || "").replace(STRIP_ALL, "");
  }

  function elementOf(node) {
    if (!node) return null;
    return node.nodeType === 1 ? node : node.parentElement;
  }

  function matchesSelector(node, selector) {
    var el = elementOf(node);
    return Boolean(el && typeof el.closest === "function" && el.closest(selector));
  }

  function isHardExcluded(node) {
    return matchesSelector(node, HARD_EXCLUDED_SELECTOR);
  }

  function isChromeExcluded(node) {
    return matchesSelector(node, CHROME_EXCLUDED_SELECTOR);
  }

  function rectFromRange(range) {
    if (!range) return null;
    var rect = range.getBoundingClientRect();
    if (rect && (rect.width > 0 || rect.height > 0)) return rect;
    var rects = typeof range.getClientRects === "function" ? range.getClientRects() : [];
    for (var i = 0; i < rects.length; i += 1) {
      if (rects[i].width > 0 || rects[i].height > 0) return rects[i];
    }
    return null;
  }

  function positionToolbar(toolbar, range, frameEl) {
    if (!toolbar) return false;
    var rect = rectFromRange(range);
    if (!rect) return false;
    var top = rect.top;
    var bottom = rect.bottom;
    var left = rect.left;
    if (frameEl) {
      var frameRect = frameEl.getBoundingClientRect();
      top = Math.max(frameRect.top, Math.min(frameRect.bottom, frameRect.top + rect.top));
      bottom = Math.max(frameRect.top, Math.min(frameRect.bottom, frameRect.top + rect.bottom));
      left = Math.max(frameRect.left, Math.min(frameRect.right, frameRect.left + rect.left));
    }
    toolbar.hidden = false;
    var width = toolbar.offsetWidth || 260;
    var height = toolbar.offsetHeight || 38;
    var preferredTop = top - height - 8;
    var placedTop =
      preferredTop < 8
        ? Math.min(bottom + 8, window.innerHeight - height - 8)
        : preferredTop;
    toolbar.style.top = Math.max(8, Math.min(placedTop, window.innerHeight - height - 8)) + "px";
    toolbar.style.left = Math.max(8, Math.min(left, window.innerWidth - width - 8)) + "px";
    return true;
  }

  function bindSelection(options) {
    var doc = options.doc || document;
    var win = options.win || window;
    var frameEl = options.frameEl || null;
    var toolbar = options.toolbar || document.getElementById("selection-toolbar");
    var getRoots = options.getRoots;
    var scrollTargets = Array.isArray(options.scrollTargets) ? options.scrollTargets : [];
    var onSelect = options.onSelect;
    var onHide = options.onHide || function () { if (toolbar) toolbar.hidden = true; };
    var onEscape = options.onEscape;
    var isActive = typeof options.isActive === "function" ? options.isActive : null;
    var cleanups = [];
    var dragging = false;
    var selectionTimer = null;

    function active() {
      return !isActive || Boolean(isActive());
    }

    function listen(target, type, handler, opts) {
      if (!target || typeof target.addEventListener !== "function") return;
      target.addEventListener(type, handler, opts);
      cleanups.push(function () {
        target.removeEventListener(type, handler, opts);
      });
    }

    function extractSelection() {
      var sel;
      try {
        sel = win.getSelection();
      } catch {
        return null;
      }
      if (!sel || !sel.rangeCount || sel.isCollapsed) return null;
      var range = sel.getRangeAt(0);
      if (isHardExcluded(range.startContainer) || isHardExcluded(range.endContainer)) return null;
      if (isChromeExcluded(range.startContainer) && isChromeExcluded(range.endContainer)) return null;
      var roots = (typeof getRoots === "function" ? getRoots() : []).filter(Boolean);
      if (!roots.length) return null;

      for (var i = 0; i < roots.length; i += 1) {
        if (roots[i].contains(range.startContainer) && roots[i].contains(range.endContainer)) {
          var direct = sel.toString().trim();
          return direct ? { quote: direct, range: range } : null;
        }
      }

      var intersecting = [];
      for (var j = 0; j < roots.length; j += 1) {
        try {
          if (range.intersectsNode(roots[j])) intersecting.push(roots[j]);
        } catch {}
      }
      if (!intersecting.length) return null;

      var targetRoot =
        intersecting.find(function (root) {
          return root.contains(range.startContainer) || root.contains(range.endContainer);
        }) || intersecting[0];
      var clamped = range.cloneRange();
      if (!targetRoot.contains(clamped.startContainer)) {
        try { clamped.setStart(targetRoot, 0); } catch {}
      }
      if (!targetRoot.contains(clamped.endContainer)) {
        try { clamped.setEnd(targetRoot, targetRoot.childNodes.length); } catch {}
      }

      var rawSel = sel.toString().trim();
      var clampedText = clamped.toString().trim();
      var quote =
        rawSel && compactText(rawSel) === compactText(clampedText)
          ? rawSel
          : clampedText;
      if (!quote) return null;
      return { quote: quote, range: clamped };
    }

    function capture() {
      if (!active()) return false;
      var found = extractSelection();
      if (!found) return false;
      onSelect(found.quote, found.range, frameEl);
      return true;
    }

    if (toolbar && toolbar.getAttribute("data-keep-selection") !== "1") {
      toolbar.setAttribute("data-keep-selection", "1");
      listen(toolbar, "mousedown", function (event) {
        event.preventDefault();
      });
    }

    function resetDragging() {
      dragging = false;
    }

    listen(doc, "pointerdown", function (event) {
      if (doc === document && toolbar && toolbar.contains(event.target)) return;
      dragging = active();
      onHide();
    });

    listen(doc, "pointercancel", resetDragging);
    listen(doc, "dragstart", resetDragging);
    listen(win, "blur", resetDragging);

    listen(doc, "mouseup", function (event) {
      dragging = false;
      if (!active()) return;
      if (doc === document && toolbar && toolbar.contains(event.target)) return;
      if (!capture()) onHide();
    });

    listen(window, "mouseup", function (event) {
      if (!dragging) return;
      dragging = false;
      if (!active()) return;
      if (doc === document && toolbar && toolbar.contains(event.target)) return;
      capture();
    });

    if (frameEl) {
      listen(win, "scroll", onHide, { passive: true });
    }

    listen(doc, "keyup", function (event) {
      if (event.key === "Escape") {
        onHide();
        if (typeof onEscape === "function") onEscape();
        return;
      }
      if (!active()) return;
      if (event.shiftKey || event.key === "Shift" || ((event.metaKey || event.ctrlKey) && String(event.key).toLowerCase() === "a")) {
        capture();
      }
    });

    listen(doc, "selectionchange", function () {
      clearTimeout(selectionTimer);
      if (!active()) return;
      var sel;
      try {
        sel = win.getSelection();
      } catch {
        return;
      }
      if (!sel || !sel.rangeCount || sel.isCollapsed) {
        if (!(toolbar && toolbar.contains(document.activeElement))) onHide();
        return;
      }
      if (dragging) return;
      var coarse = window.matchMedia("(pointer: coarse)").matches;
      selectionTimer = setTimeout(capture, coarse ? 180 : 120);
    });

    for (var s = 0; s < scrollTargets.length; s += 1) {
      listen(scrollTargets[s], "scroll", onHide, { passive: true });
    }

    return {
      capture: capture,
      destroy: function () {
        clearTimeout(selectionTimer);
        for (var k = 0; k < cleanups.length; k += 1) cleanups[k]();
        cleanups.length = 0;
      },
    };
  }

  function clearMarks(roots, doc) {
    var targetDoc = doc || document;
    var list = Array.isArray(roots) ? roots : roots ? [roots] : [];
    for (var i = 0; i < list.length; i += 1) {
      var root = list[i];
      if (!root || typeof root.querySelectorAll !== "function") continue;
      var marks = root.querySelectorAll("mark.located-quote");
      for (var j = 0; j < marks.length; j += 1) {
        var mark = marks[j];
        var parent = mark.parentNode;
        if (!parent) continue;
        mark.replaceWith(targetDoc.createTextNode(mark.textContent || ""));
        parent.normalize();
      }
    }
  }

  function ensureFrameMarkStyle(targetDoc) {
    if (!targetDoc || targetDoc === document || !targetDoc.head) return;
    if (targetDoc.querySelector('style[data-learn-highlight-style="1"]')) return;
    var style = targetDoc.createElement("style");
    style.setAttribute("data-learn-highlight-style", "1");
    style.textContent = "mark.located-quote{background:#f6df9f;color:inherit;border-radius:2px;}";
    targetDoc.head.append(style);
  }

  function isSkippedForMark(node, root) {
    var cur = node.parentElement;
    while (cur && cur !== root) {
      if (SKIP_MARK_TAGS[cur.tagName] || cur.hidden || cur.getAttribute("data-highlight-ignore") === "true") {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  function markQuote(roots, quote, doc) {
    var targetDoc = doc || document;
    var list = (Array.isArray(roots) ? roots : roots ? [roots] : []).filter(Boolean);
    clearMarks(list, targetDoc);
    var needle = compactText(quote);
    if (!needle || !list.length) return false;

    var flat = "";
    var segments = [];
    for (var r = 0; r < list.length; r += 1) {
      var root = list[r];
      var walker = targetDoc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        var node = walker.currentNode;
        if (isSkippedForMark(node, root)) continue;
        var compact = compactText(node.data);
        if (!compact) continue;
        segments.push({ node: node, start: flat.length, end: flat.length + compact.length });
        flat += compact;
      }
    }

    var start = flat.indexOf(needle);
    if (start < 0) return false;
    ensureFrameMarkStyle(targetDoc);

    var end = start + needle.length;
    var marks = [];
    for (var s = 0; s < segments.length; s += 1) {
      var segment = segments[s];
      if (segment.start >= end) break;
      if (segment.end <= start) continue;
      var textNode = segment.node;
      var offsets = [];
      for (var c = 0; c < textNode.length; c += 1) {
        if (!STRIP_CHAR.test(textNode.data[c])) offsets.push(c);
      }
      var from = offsets[Math.max(0, start - segment.start)];
      var to = offsets[Math.min(segment.end, end) - segment.start - 1] + 1;
      if (typeof from !== "number" || typeof to !== "number" || to <= from) continue;
      try {
        var range = targetDoc.createRange();
        range.setStart(textNode, from);
        range.setEnd(textNode, to);
        var mark = targetDoc.createElement("mark");
        mark.className = "located-quote";
        range.surroundContents(mark);
        marks.push(mark);
      } catch {}
    }
    if (marks.length) {
      requestAnimationFrame(function () {
        if (marks[0] && typeof marks[0].scrollIntoView === "function") {
          marks[0].scrollIntoView({ block: "center" });
        }
      });
      return true;
    }
    return false;
  }

  function createEl(tag, text, className) {
    var node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function mountClipReader(config) {
    var docId = config.documentId;
    var docTitle = config.title || "网页剪藏";
    var getRoots = typeof config.getRoots === "function" ? config.getRoots : function () { return config.roots || []; };
    var notesToggle = config.notesToggle;
    var notesCount = config.notesCount;
    var rail = config.rail;
    var message = config.message;
    var sessionId = config.sessionId || "";
    var openAnnotationId = config.openAnnotationId || "";
    var cleanups = [];

    function listen(target, type, handler, opts) {
      if (!target || typeof target.addEventListener !== "function") return;
      target.addEventListener(type, handler, opts);
      cleanups.push(function () {
        target.removeEventListener(type, handler, opts);
      });
    }

    var toolbar = createEl("div");
    toolbar.id = "selection-toolbar";
    toolbar.setAttribute("role", "group");
    toolbar.setAttribute("aria-label", "选中文本操作");
    toolbar.hidden = true;
    var skillButtons = [
      ["note", "写批注"],
      ["ask", "旁注追问"],
      ["analogy", "通俗类比"],
      ["example", "举个例子"],
      ["principle", "深挖原理"],
    ];
    for (var sb = 0; sb < skillButtons.length; sb += 1) {
      var btn = createEl("button", skillButtons[sb][1]);
      btn.type = "button";
      btn.setAttribute("data-skill", skillButtons[sb][0]);
      toolbar.append(btn);
    }

    var aside = createEl("aside", undefined, "clip-notes-drawer");
    aside.id = "notes-panel";
    aside.hidden = true;
    aside.setAttribute("data-document-id", docId);
    aside.setAttribute("aria-label", "阅读批注");

    var panelHead = createEl("div", undefined, "panel-head");
    var panelTitle = createEl("h2", "阅读批注");
    panelTitle.id = "panel-title";
    var tabClose = createEl("button", "×");
    tabClose.type = "button";
    tabClose.id = "tab-close";
    tabClose.setAttribute("aria-label", "收起批注");
    tabClose.title = "收起批注";
    panelHead.append(panelTitle, tabClose);

    var notesIndex = createEl("div");
    notesIndex.id = "notes-index";
    notesIndex.hidden = true;

    var composer = createEl("div");
    composer.id = "composer";
    var picked = createEl("p");
    picked.id = "picked";
    var noteLabel = createEl("label", "我的笔记");
    noteLabel.htmlFor = "note";
    var note = createEl("textarea");
    note.id = "note";
    note.rows = 3;
    note.placeholder = "写下这句话让你想到什么";
    var questionLabel = createEl("label", "问题");
    questionLabel.htmlFor = "question";
    var question = createEl("textarea");
    question.id = "question";
    question.rows = 2;
    question.placeholder = "想问老师什么？";
    var composerActions = createEl("div", undefined, "actions");
    var saveButton = createEl("button", "保存批注");
    saveButton.type = "button";
    saveButton.id = "save";
    var askButton = createEl("button", "保存并提问");
    askButton.type = "button";
    askButton.id = "ask";
    composerActions.append(saveButton, askButton);
    composer.append(picked, noteLabel, note, questionLabel, question, composerActions);

    var statusLine = createEl("p");
    statusLine.id = "status";
    statusLine.setAttribute("role", "status");

    var detail = createEl("section");
    detail.id = "detail";
    detail.hidden = true;
    var detailBadge = createEl("p");
    detailBadge.id = "detail-badge";
    var detailQuote = createEl("p");
    detailQuote.id = "detail-quote";
    var detailNote = createEl("p");
    detailNote.id = "detail-note";
    detailNote.hidden = true;
    var detailPin = createEl("p");
    detailPin.id = "detail-pin";
    detailPin.hidden = true;
    var detailTurns = createEl("div");
    detailTurns.id = "detail-turns";
    var skillRow = createEl("div", undefined, "actions");
    var detailSkills = [
      ["analogy", "通俗类比"],
      ["example", "举个例子"],
      ["principle", "深挖原理"],
      ["distill", "凝练一句话"],
    ];
    for (var ds = 0; ds < detailSkills.length; ds += 1) {
      var sBtn = createEl("button", detailSkills[ds][1]);
      sBtn.type = "button";
      sBtn.setAttribute("data-skill", detailSkills[ds][0]);
      skillRow.append(sBtn);
    }
    var followLabel = createEl("label", "继续问");
    followLabel.htmlFor = "follow-up";
    var followUp = createEl("textarea");
    followUp.id = "follow-up";
    followUp.rows = 2;
    var detailActions = createEl("div", undefined, "actions");
    var followAsk = createEl("button", "追问");
    followAsk.type = "button";
    followAsk.id = "follow-ask";
    var markMastered = createEl("button", "标记已掌握");
    markMastered.type = "button";
    markMastered.id = "mark-mastered";
    var locateBtn = createEl("button", "定位原文");
    locateBtn.type = "button";
    locateBtn.id = "locate";
    var promoteBtn = createEl("button", "收成命题");
    promoteBtn.type = "button";
    promoteBtn.id = "promote";
    var deleteBtn = createEl("button", "删除批注", "danger-action");
    deleteBtn.type = "button";
    deleteBtn.id = "delete-annotation";
    detailActions.append(followAsk, markMastered, locateBtn, promoteBtn, deleteBtn);
    var also = createEl("div");
    also.id = "also";
    detail.append(detailBadge, detailQuote, detailNote, detailPin, detailTurns, skillRow, followLabel, followUp, detailActions, also);

    aside.append(panelHead, notesIndex, composer, statusLine, detail);
    document.body.append(toolbar, aside);

    var botBar = window.AgentHomeBot
      ? window.AgentHomeBot.mountReaderBar(aside, { documentId: docId, documentTitle: docTitle })
      : null;

    var items = [];
    var saving = false;
    var openId = null;
    var pendingHighlight = null;
    var draftId = "";
    var draftKey = "";
    var lastQuote = "";
    var disposed = false;

    function setStatus(text, retryFn) {
      statusLine.replaceChildren();
      if (!text) return;
      statusLine.append(document.createTextNode(String(text)));
      if (typeof retryFn === "function") {
        statusLine.append(document.createElement("br"));
        var btn = createEl("button", "临时改用本地模型重试", "ah-retry-local");
        btn.type = "button";
        btn.addEventListener("click", function () {
          if (botBar) botBar.setLocalMode(true);
          retryFn();
        });
        statusLine.append(btn);
      }
    }

    function createStreamCard(questionLabel) {
      var wrap = createEl("div", undefined, "ah-turn-streaming");
      if (questionLabel) wrap.append(createEl("p", questionLabel, "turn-question"));
      var metaEl = createEl("span", "", "ah-turn-meta");
      metaEl.hidden = true;
      var stEl = createEl("p", (botBar ? botBar.getActiveLabel() : "助手") + " 正在思考…", "ah-stream-status");
      var bodyEl = createEl("div", undefined, "turn-answer md-body md-compact");
      wrap.append(metaEl, stEl, bodyEl);
      detailTurns.append(wrap);
      aside.scrollTop = aside.scrollHeight;
      return {
        setMeta: function (meta) {
          if (meta && meta.botName) {
            metaEl.textContent = meta.botName;
            metaEl.hidden = false;
          }
        },
        setStatusText: function (text) {
          stEl.textContent = text || "";
          stEl.hidden = !text;
        },
        setMarkdown: function (fullText) {
          stEl.hidden = true;
          if (window.LearnMarkdown && typeof window.LearnMarkdown.renderInto === "function") {
            window.LearnMarkdown.renderInto(bodyEl, fullText, { compact: true, idPrefix: "clip-stream-" });
          } else {
            bodyEl.textContent = fullText;
          }
          aside.scrollTop = aside.scrollHeight;
        },
        reset: function () { bodyEl.replaceChildren(); },
        remove: function () { wrap.remove(); },
      };
    }

    function badge(item) {
      if (item.status === "mastered") return "已掌握";
      if (item.status === "distilled") return "已凝练";
      return "思考中";
    }
    function findItem(id) {
      for (var i = 0; i < items.length; i += 1) {
        if (items[i].id === id) return items[i];
      }
      return null;
    }
    function fullLabel(item) {
      return item.pinnedNote ? String(item.pinnedNote) : String(item.quote || "");
    }
    function shortLabel(item) {
      return item.pinnedNote ? String(item.pinnedNote) : String(item.quote || "").slice(0, 12);
    }
    function tabPrefix(item) {
      if (item.status === "distilled") return "◆ ";
      if (item.status === "mastered") return "✓";
      return "";
    }
    function hideToolbar() {
      toolbar.hidden = true;
    }
    function locate(quote) {
      var found = markQuote(getRoots(), quote, document);
      if (message) {
        message.textContent = found ? "" : "已打开剪藏，当前正文中找不到这段原句。";
      }
      return found;
    }
    function renderRail() {
      if (!rail) return;
      rail.replaceChildren();
      for (var i = 0; i < items.length; i += 1) {
        var item = items[i];
        var button = createEl("button", undefined, "margin-tab");
        button.type = "button";
        button.setAttribute("data-id", item.id);
        var label = shortLabel(item);
        var prefix = tabPrefix(item);
        button.textContent = prefix ? prefix + label : label;
        button.title = fullLabel(item);
        button.setAttribute("aria-pressed", item.id === openId && !aside.hidden ? "true" : "false");
        rail.append(button);
      }
    }
    function renderIndex() {
      notesIndex.replaceChildren();
      if (!items.length) {
        notesIndex.append(createEl("p", "这里会收集这篇剪藏的批注。选中一段原文，再点「写批注」保存第一条。"));
      }
      for (var i = 0; i < items.length; i += 1) {
        var item = items[i];
        var wrap = createEl("div", undefined, "note-row");
        var row = createEl("button", undefined, "note-open");
        row.type = "button";
        row.setAttribute("data-id", item.id);
        row.append(createEl("small", docTitle + " · " + badge(item)), createEl("strong", item.note || fullLabel(item)));
        var del = createEl("button", "删除", "note-delete");
        del.type = "button";
        del.setAttribute("data-delete-id", item.id);
        del.setAttribute("aria-label", "删除批注");
        del.title = "删除这条批注";
        wrap.append(row, del);
        notesIndex.append(wrap);
      }
    }
    function showConversation() {
      aside.hidden = false;
      document.body.classList.add("clip-chat-open");
      if (notesToggle) notesToggle.setAttribute("aria-expanded", "true");
      renderRail();
    }
    function hideConversation() {
      aside.hidden = true;
      document.body.classList.remove("clip-chat-open");
      if (notesToggle) notesToggle.setAttribute("aria-expanded", "false");
      openId = null;
      detail.hidden = true;
      also.replaceChildren();
      renderRail();
    }
    function renderDetail(item) {
      openId = item.id;
      notesIndex.hidden = true;
      panelTitle.textContent = "剪藏批注";
      detail.hidden = false;
      also.replaceChildren();
      detailBadge.textContent = badge(item);
      detailQuote.textContent = item.quote;
      detailNote.textContent = item.note;
      detailNote.hidden = !item.note;
      detailPin.hidden = !item.pinnedNote;
      detailPin.textContent = item.pinnedNote || "";
      detailTurns.replaceChildren();
      var thread = Array.isArray(item.turns) ? item.turns : [];
      for (var i = 0; i < thread.length; i += 1) {
        var turn = thread[i];
        var qLine = createEl("p", turn.question, "turn-question");
        var aBox = createEl("div", undefined, "turn-answer md-body md-compact");
        if (window.LearnMarkdown && typeof window.LearnMarkdown.renderInto === "function") {
          window.LearnMarkdown.renderInto(aBox, turn.answer, { compact: true, idPrefix: "clip-side-h-" + String(i) + "-" });
        } else {
          aBox.append(createEl("p", turn.answer));
        }
        detailTurns.append(qLine);
        if (turn.botName) detailTurns.append(createEl("span", turn.botName, "ah-turn-meta"));
        detailTurns.append(aBox);
      }
      markMastered.textContent = item.status === "mastered" ? "重新打开" : "标记已掌握";
    }
    function openThread(item) {
      statusLine.textContent = "";
      composer.classList.remove("open");
      showConversation();
      renderDetail(item);
      renderRail();
    }
    function renderAlso(proposition) {
      also.replaceChildren();
      if (!proposition || !Array.isArray(proposition.sources)) return;
      for (var i = 0; i < proposition.sources.length; i += 1) {
        var source = proposition.sources[i];
        if (!source || typeof source !== "object") continue;
        var sourceDoc = typeof source.documentId === "string" ? source.documentId : "";
        var page = Number(source.page);
        if (!sourceDoc || sourceDoc === docId || !Number.isInteger(page) || page < 1) continue;
        var other = createEl("a");
        if (sourceDoc.indexOf("clip-") === 0) {
          var clipArgs = new URLSearchParams({ tab: "library", clip: sourceDoc });
          if (source.annotationId) clipArgs.set("at", source.annotationId);
          if (sessionId) clipArgs.set("session", sessionId);
          other.href = "/learn?" + clipArgs.toString();
          other.textContent = source.chapterTitle || "查看另一条剪藏";
        } else {
          var args = new URLSearchParams({ doc: sourceDoc, page: String(page) });
          if (source.annotationId) args.set("at", source.annotationId);
          if (sessionId) args.set("session", sessionId);
          other.href = "/?" + args.toString();
          other.textContent = source.chapterTitle || ("查看另一份资料的第 " + String(page) + " 页");
        }
        also.append(other);
      }
      if (typeof proposition.id === "string" && proposition.id) {
        var learn = createEl("a", "从这条开始学");
        learn.href = "/learn?doc=" + encodeURIComponent(docId) + "&page=1&target=" + encodeURIComponent(proposition.id);
        also.append(learn);
      }
    }

    async function refresh() {
      var response = await fetch("/api/highlights?doc=" + encodeURIComponent(docId), { cache: "no-store" });
      if (disposed) return;
      if (!response.ok) {
        statusLine.textContent = await response.text();
        return;
      }
      var next = await response.json();
      if (disposed) return;
      items = Array.isArray(next) ? next : [];
      if (notesCount) notesCount.textContent = String(items.length);
      if (!notesIndex.hidden) renderIndex();
      renderRail();
      if (!openId && openAnnotationId) {
        var initial = findItem(openAnnotationId);
        openAnnotationId = "";
        if (initial) {
          locate(initial.quote);
          openThread(initial);
        }
      }
      if (!openId) return;
      var current = findItem(openId);
      if (current) renderDetail(current);
      else hideConversation();
    }

    async function ensureDraft(pending) {
      var key = "1\n" + pending.quote;
      if (draftId && draftKey === key) return draftId;
      var response = await fetch("/api/highlights?doc=" + encodeURIComponent(docId), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ page: 1, quote: pending.quote, note: note.value, question: "" }),
      });
      var text = await response.text();
      if (!response.ok) throw new Error(text);
      var payload = JSON.parse(text);
      draftId = payload.annotation.id;
      draftKey = key;
      return draftId;
    }

    async function postSkill(id, skill, asked, extraOpts) {
      var reqBody = Object.assign({ skill: skill, question: asked || "" }, botBar ? botBar.getRequestOptions() : {}, extraOpts || {});
      var url = "/api/sidechats/" + encodeURIComponent(id) + "/skill";
      var labelMap = { analogy: "通俗类比", example: "举个例子", principle: "深挖原理" };
      var qLabel = skill === "ask" ? (asked || "").trim() : (labelMap[skill] || "");
      if (skill !== "distill" && window.AgentHomeBot && typeof window.AgentHomeBot.postStream === "function") {
        var streamCard = !detail.hidden && openId === id ? createStreamCard(qLabel) : null;
        var lastError = null;
        var payload = await window.AgentHomeBot.postStream(url, reqBody, {
          onMeta: function (meta) {
            if (streamCard) streamCard.setMeta(meta);
            if (meta && meta.botName) setStatus("正在由「" + meta.botName + "」回答…");
          },
          onStatus: function (ev) {
            if (streamCard) streamCard.setStatusText(ev && ev.message ? ev.message : "");
            if (ev && ev.message) setStatus(ev.message);
          },
          onDelta: function (ev) {
            if (streamCard && ev && typeof ev.fullText === "string") streamCard.setMarkdown(ev.fullText);
          },
          onReset: function () { if (streamCard) streamCard.reset(); },
          onError: function (ev) { lastError = ev; },
        });
        if (streamCard) streamCard.remove();
        var result = lastError || payload;
        if (result && result.annotation) openId = result.annotation.id;
        if (result && result.error) {
          setStatus(
            result.error,
            result.agentHomeOffline ? function () { runOpenSkill(skill, asked, { mode: "local" }); } : null,
          );
        } else {
          setStatus("");
        }
        return;
      }
      var response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(reqBody),
      });
      var text = await response.text();
      var payload = null;
      try { payload = JSON.parse(text); } catch {}
      if (!response.ok) throw new Error(text);
      if (payload && payload.error) {
        setStatus(
          payload.error,
          payload.agentHomeOffline ? function () { runOpenSkill(skill, asked, { mode: "local" }); } : null,
        );
      } else {
        setStatus("");
      }
      if (payload && payload.annotation) openId = payload.annotation.id;
    }

    async function save(withQuestion) {
      if (!pendingHighlight || saving) return;
      saving = true;
      saveButton.disabled = true;
      askButton.disabled = true;
      var askedText = withQuestion ? question.value : "";
      var asked = withQuestion && askedText.trim().length > 0;
      setStatus(asked ? (botBar ? botBar.getActiveLabel() : "助手") + " 正在结合原文回答…" : "正在保存…");
      try {
        var reqBody = Object.assign(
          {
            page: 1,
            quote: pendingHighlight.quote,
            note: note.value,
            question: askedText,
          },
          botBar ? botBar.getRequestOptions() : {},
        );
        var url = "/api/highlights?doc=" + encodeURIComponent(docId);
        var payload = null;
        var streamCard = null;
        if (asked && window.AgentHomeBot && typeof window.AgentHomeBot.postStream === "function") {
          var errEv = null;
          payload = await window.AgentHomeBot.postStream(url, reqBody, {
            onAnnotation: function (ev) {
              if (ev && ev.annotation) {
                note.value = "";
                question.value = "";
                pendingHighlight = null;
                draftId = "";
                draftKey = "";
                composer.classList.remove("open");
                picked.textContent = "";
                hideToolbar();
                openId = ev.annotation.id;
                items.push(ev.annotation);
                showConversation();
                renderDetail(ev.annotation);
                streamCard = createStreamCard(askedText.trim());
              }
            },
            onMeta: function (meta) {
              if (streamCard) streamCard.setMeta(meta);
              if (meta && meta.botName) setStatus("正在由「" + meta.botName + "」回答…");
            },
            onStatus: function (ev) {
              if (streamCard) streamCard.setStatusText(ev && ev.message ? ev.message : "");
              if (ev && ev.message) setStatus(ev.message);
            },
            onDelta: function (ev) {
              if (streamCard && ev && typeof ev.fullText === "string") streamCard.setMarkdown(ev.fullText);
            },
            onReset: function () { if (streamCard) streamCard.reset(); },
            onError: function (ev) { errEv = ev; },
          });
          if (streamCard) streamCard.remove();
          payload = errEv || payload;
        } else {
          var response = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(reqBody),
          });
          if (!response.ok) {
            setStatus(await response.text());
            return;
          }
          payload = await response.json();
        }
        note.value = "";
        question.value = "";
        pendingHighlight = null;
        draftId = "";
        draftKey = "";
        composer.classList.remove("open");
        picked.textContent = "";
        hideToolbar();
        if (payload && payload.annotation) {
          openId = payload.annotation.id;
          showConversation();
        }
        await refresh();
        if (payload && payload.error) {
          var retryId = payload.annotation ? payload.annotation.id : openId;
          setStatus(
            payload.error,
            payload.agentHomeOffline && retryId
              ? function () { openId = retryId; runOpenSkill("ask", askedText, { mode: "local" }); }
              : null,
          );
        } else if (withQuestion && !asked) setStatus("没有写问题，只保存了批注。");
        else setStatus(asked ? "" : "批注已保存。");
      } catch (error) {
        setStatus(error && error.message ? error.message : String(error));
      } finally {
        saving = false;
        saveButton.disabled = false;
        askButton.disabled = false;
      }
    }

    async function runPendingSkill(skill) {
      if (!pendingHighlight || saving) return;
      saving = true;
      try {
        var id = await ensureDraft(pendingHighlight);
        note.value = "";
        pendingHighlight = null;
        draftId = "";
        draftKey = "";
        composer.classList.remove("open");
        picked.textContent = "";
        hideToolbar();
        openId = id;
        showConversation();
        await refresh();
        await postSkill(id, skill, "");
        await refresh();
      } catch (error) {
        setStatus(error && error.message ? error.message : String(error));
      } finally {
        saving = false;
      }
    }

    async function runOpenSkill(skill, asked, extraOpts) {
      if (!openId || saving) return;
      saving = true;
      try {
        setStatus((botBar ? botBar.getActiveLabel() : "助手") + " 正在结合原文回答…");
        await postSkill(openId, skill, asked, extraOpts);
        followUp.value = "";
        await refresh();
      } catch (error) {
        setStatus(error && error.message ? error.message : String(error));
      } finally {
        saving = false;
      }
    }

    var selectionBinding = bindSelection({
      doc: document,
      win: window,
      toolbar: toolbar,
      getRoots: getRoots,
      scrollTargets: [window],
      onSelect: function (quote, range) {
        pendingHighlight = { page: 1, quote: quote };
        picked.textContent = quote;
        if (quote !== lastQuote) {
          note.value = "";
          question.value = "";
          lastQuote = quote;
        }
        positionToolbar(toolbar, range, null);
      },
      onHide: hideToolbar,
    });

    listen(saveButton, "click", function () { save(false); });
    listen(askButton, "click", function () { save(true); });
    listen(toolbar, "click", function (event) {
      var button = event.target.closest("button");
      if (!button) return;
      var skill = button.getAttribute("data-skill");
      openId = null;
      detail.hidden = true;
      notesIndex.hidden = true;
      panelTitle.textContent = "新批注";
      composer.classList.add("open");
      statusLine.textContent = "";
      showConversation();
      hideToolbar();
      if (skill === "ask" || skill === "note") {
        (skill === "ask" ? question : note).focus();
        return;
      }
      statusLine.textContent = "正在结合原文回答…";
      runPendingSkill(skill);
    });
    if (rail) {
      listen(rail, "click", function (event) {
        var button = event.target.closest(".margin-tab");
        if (!button) return;
        var id = button.getAttribute("data-id");
        if (id === openId && !aside.hidden) {
          hideConversation();
          return;
        }
        var item = findItem(id);
        if (item) {
          locate(item.quote);
          openThread(item);
        }
      });
    }
    listen(tabClose, "click", hideConversation);
    listen(detail, "click", function (event) {
      var button = event.target.closest("[data-skill]");
      if (!button || !detail.contains(button)) return;
      runOpenSkill(button.getAttribute("data-skill"), "");
    });
    listen(followAsk, "click", function () { runOpenSkill("ask", followUp.value); });
    listen(markMastered, "click", async function () {
      if (!openId || saving) return;
      var current = findItem(openId);
      var next = current && current.status === "mastered" ? "thinking" : "mastered";
      var response = await fetch("/api/sidechats/" + encodeURIComponent(openId) + "/status", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: next }),
      });
      if (!response.ok) {
        statusLine.textContent = await response.text();
        return;
      }
      await refresh();
    });
    listen(locateBtn, "click", function () {
      var current = findItem(openId);
      if (current) locate(current.quote);
    });
    listen(promoteBtn, "click", async function () {
      if (!openId || saving) return;
      saving = true;
      try {
        var response = await fetch("/api/sidechats/" + encodeURIComponent(openId) + "/proposition", { method: "POST" });
        var text = await response.text();
        var payload = null;
        try { payload = JSON.parse(text); } catch {}
        if (!response.ok) {
          statusLine.textContent = text;
          return;
        }
        statusLine.textContent = "已收成命题";
        renderAlso(payload && payload.proposition);
      } catch (error) {
        statusLine.textContent = error && error.message ? error.message : String(error);
      } finally {
        saving = false;
      }
    });
    async function removeAnnotation(id) {
      if (!id || saving) return;
      if (!window.confirm("确定删除这条批注及其问答记录吗？")) return;
      saving = true;
      try {
        var response = await fetch("/api/sidechats/" + encodeURIComponent(id), { method: "DELETE" });
        if (!response.ok) {
          setStatus(await response.text());
          return;
        }
        if (openId === id) {
          openId = null;
          detail.hidden = true;
          also.replaceChildren();
          notesIndex.hidden = false;
          panelTitle.textContent = "全部批注";
        }
        clearMarks(document);
        await refresh();
        setStatus("批注已删除。");
      } catch (error) {
        setStatus(error && error.message ? error.message : String(error));
      } finally {
        saving = false;
      }
    }
    listen(deleteBtn, "click", function () { removeAnnotation(openId); });
    if (notesToggle) {
      listen(notesToggle, "click", function () {
        if (!aside.hidden && !notesIndex.hidden) {
          hideConversation();
          return;
        }
        openId = null;
        detail.hidden = true;
        composer.classList.remove("open");
        notesIndex.hidden = false;
        panelTitle.textContent = "全部批注";
        statusLine.textContent = "";
        renderIndex();
        showConversation();
      });
    }
    listen(notesIndex, "click", function (event) {
      var del = event.target.closest("button[data-delete-id]");
      if (del) {
        event.stopPropagation();
        removeAnnotation(del.getAttribute("data-delete-id"));
        return;
      }
      var row = event.target.closest("button[data-id]");
      if (!row) return;
      var item = findItem(row.getAttribute("data-id"));
      if (!item) return;
      locate(item.quote);
      openThread(item);
    });
    listen(document, "keydown", function (event) {
      if (event.key !== "Escape") return;
      hideToolbar();
      if (!aside.hidden) {
        hideConversation();
        if (notesToggle) notesToggle.focus();
      }
    });

    void refresh();

    return function destroy() {
      disposed = true;
      if (botBar) botBar.destroy();
      selectionBinding.destroy();
      for (var i = 0; i < cleanups.length; i += 1) cleanups[i]();
      cleanups.length = 0;
      document.body.classList.remove("clip-chat-open");
      toolbar.remove();
      aside.remove();
    };
  }

  return {
    compactText: compactText,
    positionToolbar: positionToolbar,
    bindSelection: bindSelection,
    clearMarks: clearMarks,
    markQuote: markQuote,
    mountClipReader: mountClipReader,
  };
})();
