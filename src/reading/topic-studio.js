"use strict";

window.LearnTopicStudio = (() => {
  let instanceCounter = 0;

  function nextId(prefix) {
    instanceCounter += 1;
    return prefix + "-" + instanceCounter;
  }

  function setData(node, attr, value) {
    const str = String(value);
    node.setAttribute("data-" + attr, str);
    if (node.dataset && typeof node.dataset === "object") {
      const camel = attr.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      if (node.dataset[camel] !== str) {
        node.dataset[camel] = str;
      }
    }
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clearNode(node) {
    if (typeof node.replaceChildren === "function") {
      node.replaceChildren();
      return;
    }
    while (node.firstChild) {
      node.removeChild(node.firstChild);
    }
  }

  function appendChildren(parent, ...children) {
    for (const child of children) {
      if (child === null || child === undefined || child === false) continue;
      if (typeof child === "string" || typeof child === "number") {
        if (typeof parent.append === "function") {
          parent.append(String(child));
        } else if (typeof document.createTextNode === "function") {
          parent.appendChild(document.createTextNode(String(child)));
        }
      } else if (typeof parent.appendChild === "function") {
        parent.appendChild(child);
      } else if (typeof parent.append === "function") {
        parent.append(child);
      }
    }
  }

  function createOption(value, label, selected) {
    const option = document.createElement("option");
    option.value = String(value);
    option.textContent = String(label);
    if (selected) option.selected = true;
    return option;
  }

  function setSelectValue(select, value) {
    const target = String(value);
    if (select.options && select.options.length) {
      for (let i = 0; i < select.options.length; i += 1) {
        select.options[i].selected = select.options[i].value === target;
      }
    } else if (select.children && select.children.length) {
      for (let i = 0; i < select.children.length; i += 1) {
        select.children[i].selected = select.children[i].value === target;
      }
    }
    select.value = target;
  }

  function focusSafe(node) {
    if (node && typeof node.focus === "function") {
      try {
        node.focus();
      } catch {}
    }
  }

  function safeHref(raw) {
    if (typeof raw !== "string" || !raw.trim()) return null;
    try {
      const base =
        typeof location !== "undefined" && location && location.href
          ? location.href
          : "http://localhost/";
      const parsed = new URL(raw.trim(), base);
      if (
        (parsed.protocol === "https:" || parsed.protocol === "http:") &&
        !parsed.username &&
        !parsed.password
      ) {
        return parsed.href;
      }
      if (parsed.protocol === "obsidian:" && parsed.hostname === "open") {
        return parsed.href;
      }
    } catch {}
    return null;
  }

  function readerUrl(docId) {
    return "/?doc=" + encodeURIComponent(String(docId));
  }

  function topicGraphUrl(topicId) {
    return "/learn?tab=knowledge&topic=" + encodeURIComponent(String(topicId));
  }

  function uniqueList(values) {
    const seen = new Set();
    const out = [];
    if (!Array.isArray(values)) return out;
    for (const item of values) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
    return out;
  }

  function parseTerms(raw) {
    if (typeof raw !== "string") return [];
    const seen = new Set();
    const out = [];
    for (const part of raw.split(/[,，、;；\n]+/)) {
      const clean = part.trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    }
    return out;
  }

  function normalizeTopics(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    const seen = new Set();
    for (const topic of list) {
      if (!topic || typeof topic !== "object" || typeof topic.id !== "string" || !topic.id) continue;
      if (seen.has(topic.id)) continue;
      seen.add(topic.id);
      out.push(topic);
    }
    return out;
  }

  function normalizeDocuments(docs) {
    if (!docs) return [];
    if (Array.isArray(docs)) return docs.filter((d) => d && typeof d.id === "string" && d.id);
    if (docs instanceof Map) {
      return Array.from(docs.values()).filter((d) => d && typeof d.id === "string" && d.id);
    }
    if (typeof docs.values === "function") {
      return Array.from(docs.values()).filter((d) => d && typeof d.id === "string" && d.id);
    }
    return [];
  }

  function shortenUrl(raw) {
    if (typeof raw !== "string" || !raw.trim()) return "";
    const href = safeHref(raw);
    if (!href) return raw.trim();
    try {
      const parsed = new URL(href);
      const path = parsed.pathname === "/" ? "" : parsed.pathname;
      const text = parsed.hostname + path;
      return text.length > 56 ? text.slice(0, 53) + "…" : text;
    } catch {
      return raw.trim();
    }
  }

  function formatDocMeta(doc) {
    if (!doc || typeof doc !== "object") return "";
    const parts = [];
    if (doc.kind === "web") {
      parts.push("网页");
    } else if (doc.kind === "markdown") {
      parts.push("Markdown");
    } else {
      parts.push("PDF");
    }

    const count =
      typeof doc.pageCount === "number"
        ? doc.pageCount
        : Array.isArray(doc.pages)
          ? doc.pages.length
          : 0;
    if (doc.kind === "markdown") {
      if (typeof doc.headingCount === "number" && doc.headingCount > 0) {
        parts.push(doc.headingCount + " 节");
      }
    } else if (count > 0) {
      parts.push(doc.kind === "web" ? count + " 章" : count + " 页");
    }

    if (typeof doc.sourceName === "string" && doc.sourceName.trim()) {
      parts.push(doc.sourceName.trim());
    } else if (typeof doc.sourceUrl === "string" && doc.sourceUrl.trim()) {
      parts.push(shortenUrl(doc.sourceUrl));
    }
    return parts.join(" · ");
  }

  function matchesDocQuery(doc, query) {
    const q = String(query || "").trim().toLowerCase();
    if (!q) return true;
    const fields = [doc.title, doc.sourceUrl, doc.sourceName, doc.id];
    for (const field of fields) {
      if (typeof field === "string" && field.toLowerCase().includes(q)) return true;
    }
    return false;
  }

  function kindLabel(kind) {
    if (kind === "arxiv-pdf") return "arXiv PDF";
    if (kind === "arxiv-html") return "arXiv HTML";
    if (kind === "remote-pdf") return "PDF";
    return "网页";
  }

  function extractYear(raw) {
    if (typeof raw !== "string") return "";
    const match = raw.match(/\b(\d{4})\b/);
    return match ? match[1] : "";
  }

  function formatPreviewMeta(entry) {
    const parts = [];
    if (Array.isArray(entry.authors) && entry.authors.length > 0) {
      const cleaned = entry.authors
        .map((a) => (typeof a === "string" ? a.trim() : ""))
        .filter(Boolean);
      if (cleaned.length > 0) {
        const shown = cleaned.slice(0, 3).join(", ");
        parts.push(cleaned.length > 3 ? shown + " 等" : shown);
      }
    }
    const year = extractYear(entry.published);
    if (year) parts.push(year);
    if (parts.length > 0) return parts.join(" · ");
    return entry.url || entry.absUrl || "";
  }

  function invalidateTopicsCache() {
    try {
      if (
        typeof window !== "undefined" &&
        window.LearnTopics &&
        typeof window.LearnTopics.invalidateTopics === "function"
      ) {
        window.LearnTopics.invalidateTopics();
      }
    } catch {}
  }

  function doFetch(url, init) {
    if (typeof window !== "undefined" && typeof window.fetch === "function") {
      return window.fetch(url, init);
    }
    if (typeof fetch === "function") {
      return fetch(url, init);
    }
    return Promise.reject(new Error("当前环境不支持网络请求。"));
  }

  async function parseResponseBody(res) {
    if (!res) return { data: null, text: "" };
    if (typeof res.text === "function") {
      const text = await res.text();
      if (!text) return { data: null, text: "" };
      try {
        return { data: JSON.parse(text), text };
      } catch {
        return { data: null, text: text.trim() };
      }
    }
    if (typeof res.json === "function") {
      try {
        const data = await res.json();
        return { data, text: "" };
      } catch {
        return { data: null, text: "" };
      }
    }
    return { data: null, text: "" };
  }

  function extractErrorMessage(data, text, fallback) {
    if (data && typeof data === "object") {
      if (typeof data.error === "string" && data.error.trim()) return data.error.trim();
      if (typeof data.message === "string" && data.message.trim()) return data.message.trim();
    }
    if (typeof text === "string" && text.trim()) return text.trim();
    return fallback;
  }

  async function requestJson(url, options) {
    const opts = options || {};
    const init = {
      method: opts.method || "GET",
      cache: "no-store",
    };
    if (opts.body !== undefined) {
      init.headers = { "Content-Type": "application/json" };
      init.body = JSON.stringify(opts.body);
    }
    if (opts.signal) {
      init.signal = opts.signal;
    }

    const res = await doFetch(url, init);
    const { data, text } = await parseResponseBody(res);
    if (!res || !res.ok) {
      const message = extractErrorMessage(
        data,
        text,
        opts.fallbackError || "请求失败，请稍后重试。"
      );
      const error = new Error(message);
      error.status = res ? res.status : 0;
      error.data = data;
      throw error;
    }
    return data;
  }

  function extractTopic(payload) {
    if (!payload || typeof payload !== "object") return null;
    if (payload.topic && typeof payload.topic === "object" && payload.topic.id) {
      return payload.topic;
    }
    if (typeof payload.id === "string" && payload.id) {
      return payload;
    }
    return null;
  }

  function setStatus(node, message, state) {
    const clean = typeof message === "string" ? message.trim() : "";
    if (!clean) {
      node.textContent = "";
      node.hidden = true;
      node.removeAttribute("data-state");
      if (node.dataset && "state" in node.dataset) delete node.dataset.state;
      return;
    }
    node.textContent = clean;
    node.hidden = false;
    setData(node, "state", state || "info");
  }

  function toImportRequestItem(entry) {
    const item = {
      url: entry.url,
      kind: entry.kind,
    };
    if (entry.arxivId) item.arxivId = entry.arxivId;
    if (entry.title) item.title = entry.title;
    if (entry.summary) item.summary = entry.summary;
    if (entry.absUrl) item.sourceUrl = entry.absUrl;
    return item;
  }

  function matchBatchResults(targetEntries, results) {
    const list = Array.isArray(results) ? results : [];
    const matched = new Map();
    const used = new Set();

    for (let i = 0; i < targetEntries.length; i += 1) {
      const entry = targetEntries[i];
      const byIndex = list[i];
      if (
        byIndex &&
        !used.has(i) &&
        (!byIndex.url || byIndex.url === entry.url || (entry.arxivId && byIndex.arxivId === entry.arxivId))
      ) {
        used.add(i);
        matched.set(entry, byIndex);
      }
    }

    for (let i = 0; i < targetEntries.length; i += 1) {
      const entry = targetEntries[i];
      if (matched.has(entry)) continue;
      let foundIdx = list.findIndex((r, idx) => !used.has(idx) && r && r.url === entry.url);
      if (foundIdx === -1 && entry.arxivId) {
        foundIdx = list.findIndex((r, idx) => !used.has(idx) && r && r.arxivId === entry.arxivId);
      }
      if (foundIdx === -1 && i < list.length && !used.has(i)) {
        foundIdx = i;
      }
      if (foundIdx >= 0) {
        used.add(foundIdx);
        matched.set(entry, list[foundIdx]);
      }
    }

    return matched;
  }

  function createBatchImportPanel(options) {
    const opts = options || {};
    const panelId = nextId("ts-batch-panel");

    let topics = normalizeTopics(opts.topics);
    let selectedTopicValue = "";
    let pendingTopicId = null;
    let entries = [];
    let invalidEntries = [];
    let isPreviewing = false;
    let isImporting = false;
    let createdTopicForBatch = null;
    let previewController = null;

    if (opts.defaultTopicId !== undefined && opts.defaultTopicId !== null) {
      const defId = String(opts.defaultTopicId);
      if (defId === "" || defId === "__new__" || topics.some((t) => t.id === defId)) {
        selectedTopicValue = defId;
      } else {
        pendingTopicId = defId;
      }
    }

    // Toggle button
    const toggle = el("button", "quiet ts-toggle", opts.buttonLabel || "批量粘贴 / arXiv");
    toggle.type = "button";
    setData(toggle, "role", "batch-toggle");
    toggle.setAttribute("aria-expanded", "false");
    toggle.setAttribute("aria-controls", panelId);

    // Root section
    const section = el("section", "ts-batch-panel");
    section.id = panelId;
    setData(section, "component", "batch-import-panel");
    section.hidden = true;

    // Header
    const head = el("div", "ts-batch-head");
    const headCopy = el("div", "ts-batch-head-copy");
    const heading = el("h2", "ts-title", "批量粘贴导入");
    const guide = el(
      "p",
      "ts-guide",
      "支持多行粘贴 arXiv ID（如 1706.03762）、https://arxiv.org/abs/...、PDF 链接、网页文档或 Markdown 链接列表，一次识别并导入书架。"
    );
    appendChildren(headCopy, heading, guide);

    const closeBtn = el("button", "ts-btn ts-btn-quiet", "收起");
    closeBtn.type = "button";
    setData(closeBtn, "action", "close");
    appendChildren(head, headCopy, closeBtn);

    // Input area
    const inputWrap = el("div", "ts-batch-input-wrap");
    const textId = nextId("ts-batch-text");
    const textLabel = el("label", "ts-field-label", "论文 ID / 资料链接清单");
    textLabel.setAttribute("for", textId);

    const textarea = el("textarea", "ts-textarea");
    textarea.id = textId;
    textarea.rows = 5;
    setData(textarea, "field", "batch-text");
    textarea.placeholder =
      "每行粘贴一条，例如：\n1706.03762\nhttps://arxiv.org/abs/2303.08774\nhttps://example.com/paper.pdf\n- [文档标题](https://docs.example.com/guide)";

    const inputActions = el("div", "ts-batch-input-actions");
    const shortcutHint = el("span", "ts-shortcut-hint", "Ctrl / ⌘ + Enter 识别");
    const clearBtn = el("button", "ts-btn ts-btn-quiet", "清空");
    clearBtn.type = "button";
    setData(clearBtn, "action", "clear");
    const previewBtn = el("button", "ts-btn ts-btn-primary", "识别清单");
    previewBtn.type = "button";
    setData(previewBtn, "action", "preview");
    appendChildren(inputActions, shortcutHint, clearBtn, previewBtn);
    appendChildren(inputWrap, textLabel, textarea, inputActions);

    // Target topic box
    const topicBox = el("div", "ts-batch-topic-box");
    const topicRow = el("div", "ts-batch-topic-row");
    const topicField = el("div", "ts-field");
    const topicSelectId = nextId("ts-batch-topic-select");
    const topicLabel = el("label", "ts-field-label", "加入课题");
    topicLabel.setAttribute("for", topicSelectId);
    const topicSelect = el("select", "ts-select");
    topicSelect.id = topicSelectId;
    setData(topicSelect, "role", "topic-select");
    appendChildren(topicField, topicLabel, topicSelect);

    // Conditional stage field (sits beside topic selector on wide screens)
    const stageField = el("div", "ts-stage-field");
    stageField.hidden = true;
    const stageId = nextId("ts-stage-title");
    const stageLabel = el("label", "ts-field-label", "阶段名称（可选）");
    stageLabel.setAttribute("for", stageId);
    const stageTitleInput = el("input", "ts-input");
    stageTitleInput.type = "text";
    stageTitleInput.id = stageId;
    setData(stageTitleInput, "field", "stage-title");
    stageTitleInput.placeholder = "例如：奠基论文 / 核心方法";
    appendChildren(stageField, stageLabel, stageTitleInput);

    appendChildren(topicRow, topicField, stageField);

    // Conditional new-topic fields
    const newTopicFields = el("div", "ts-new-topic-fields");
    newTopicFields.hidden = true;

    const newTitleWrap = el("div", "ts-field");
    const newTitleId = nextId("ts-new-topic-title");
    const newTitleLabel = el("label", "ts-field-label", "课题名称");
    newTitleLabel.setAttribute("for", newTitleId);
    const newTopicTitleInput = el("input", "ts-input");
    newTopicTitleInput.type = "text";
    newTopicTitleInput.id = newTitleId;
    setData(newTopicTitleInput, "field", "new-topic-title");
    newTopicTitleInput.placeholder = "例如：Transformer 与注意力机制";
    appendChildren(newTitleWrap, newTitleLabel, newTopicTitleInput);

    const newTermsWrap = el("div", "ts-field");
    const newTermsId = nextId("ts-new-topic-terms");
    const newTermsLabel = el("label", "ts-field-label", "关键词（逗号 / 顿号分隔）");
    newTermsLabel.setAttribute("for", newTermsId);
    const newTopicTermsInput = el("input", "ts-input");
    newTopicTermsInput.type = "text";
    newTopicTermsInput.id = newTermsId;
    setData(newTopicTermsInput, "field", "new-topic-terms");
    newTopicTermsInput.placeholder = "例如：Attention, Transformer, 位置编码";
    appendChildren(newTermsWrap, newTermsLabel, newTopicTermsInput);

    const newGoalWrap = el("div", "ts-field");
    const newGoalId = nextId("ts-new-topic-goal");
    const newGoalLabel = el("label", "ts-field-label", "学习目标（可选）");
    newGoalLabel.setAttribute("for", newGoalId);
    const newTopicGoalInput = el("textarea", "ts-textarea");
    newTopicGoalInput.id = newGoalId;
    newTopicGoalInput.rows = 2;
    setData(newTopicGoalInput, "field", "new-topic-goal");
    newTopicGoalInput.placeholder = "希望通过这批资料掌握的核心问题";
    appendChildren(newGoalWrap, newGoalLabel, newTopicGoalInput);

    appendChildren(newTopicFields, newTitleWrap, newTermsWrap, newGoalWrap);

    appendChildren(topicBox, topicRow, newTopicFields);

    // Status banner
    const statusEl = el("p", "ts-status");
    setData(statusEl, "role", "batch-status");
    statusEl.setAttribute("role", "status");
    statusEl.setAttribute("aria-live", "polite");
    statusEl.hidden = true;

    // Invalid box
    const invalidBox = el("div", "ts-invalid-box");
    setData(invalidBox, "role", "invalid-box");
    invalidBox.hidden = true;
    const invalidTitle = el("p", "ts-invalid-title");
    const invalidList = el("ul", "ts-invalid-list");
    appendChildren(invalidBox, invalidTitle, invalidList);

    // Preview section
    const previewSection = el("div", "ts-preview-section");
    setData(previewSection, "role", "preview-section");
    previewSection.hidden = true;

    const previewToolbar = el("div", "ts-preview-toolbar");
    const selectAllLabel = el("label", "ts-check-label");
    const selectAllInput = el("input", "ts-checkbox");
    selectAllInput.type = "checkbox";
    setData(selectAllInput, "role", "select-all");
    const selectAllText = el("span", "", "全选");
    appendChildren(selectAllLabel, selectAllInput, selectAllText);

    const selectionCountEl = el("span", "ts-count");
    setData(selectionCountEl, "role", "selection-count");
    appendChildren(previewToolbar, selectAllLabel, selectionCountEl);

    const previewList = el("ul", "ts-preview-list");
    setData(previewList, "role", "preview-list");

    const previewFooter = el("div", "ts-preview-footer");
    const progressNote = el("span", "ts-progress-note");
    setData(progressNote, "role", "progress-note");
    const previewFooterActions = el("div", "ts-preview-footer-actions");

    const retryFailedBtn = el("button", "ts-btn ts-btn-secondary", "重试失败项（0 篇）");
    retryFailedBtn.type = "button";
    setData(retryFailedBtn, "action", "retry-failed");
    retryFailedBtn.hidden = true;

    const importBtn = el("button", "ts-btn ts-btn-primary", "导入所选（0 篇）");
    importBtn.type = "button";
    setData(importBtn, "action", "import");
    importBtn.disabled = true;

    appendChildren(previewFooterActions, retryFailedBtn, importBtn);
    appendChildren(previewFooter, progressNote, previewFooterActions);
    appendChildren(previewSection, previewToolbar, previewList, previewFooter);

    // Outcome bar
    const outcomeBar = el("div", "ts-outcome-bar");
    setData(outcomeBar, "role", "outcome-bar");
    outcomeBar.hidden = true;

    appendChildren(
      section,
      head,
      inputWrap,
      topicBox,
      statusEl,
      invalidBox,
      previewSection,
      outcomeBar
    );

    function isEntrySelected(entry) {
      if (entry.checkbox) return Boolean(entry.checkbox.checked);
      return Boolean(entry.selected);
    }

    function syncCardSelectionAttr(entry) {
      if (!entry.cardEl) return;
      if (isEntrySelected(entry)) {
        setData(entry.cardEl, "selected", "true");
      } else {
        entry.cardEl.removeAttribute("data-selected");
        if (entry.cardEl.dataset && "selected" in entry.cardEl.dataset) {
          delete entry.cardEl.dataset.selected;
        }
      }
    }

    function setEntrySelected(entry, checked) {
      entry.selected = Boolean(checked);
      if (entry.checkbox) entry.checkbox.checked = Boolean(checked);
      syncCardSelectionAttr(entry);
    }

    function syncTopicFields() {
      const value = topicSelect.value;
      newTopicFields.hidden = value !== "__new__";
      stageField.hidden = value === "";
    }

    function rebuildTopicSelect() {
      clearNode(topicSelect);
      appendChildren(topicSelect, createOption("", "暂不加入课题", selectedTopicValue === ""));
      for (const topic of topics) {
        appendChildren(
          topicSelect,
          createOption(topic.id, topic.title || topic.id, selectedTopicValue === topic.id)
        );
      }
      appendChildren(
        topicSelect,
        createOption("__new__", "+ 同时新建一个课题", selectedTopicValue === "__new__")
      );
      setSelectValue(topicSelect, selectedTopicValue);
      syncTopicFields();
    }

    function upsertTopic(topic) {
      if (!topic || typeof topic.id !== "string" || !topic.id) return;
      const idx = topics.findIndex((t) => t.id === topic.id);
      if (idx >= 0) {
        topics = topics.slice();
        topics[idx] = topic;
      } else {
        topics = [topic, ...topics];
      }
      selectedTopicValue = topic.id;
      pendingTopicId = null;
      rebuildTopicSelect();
    }

    function syncDisabledState() {
      const busy = isPreviewing || isImporting;
      textarea.disabled = busy;
      clearBtn.disabled = busy;
      previewBtn.disabled = busy;
      closeBtn.disabled = isImporting;
      topicSelect.disabled = isImporting;
      newTopicTitleInput.disabled = isImporting;
      newTopicTermsInput.disabled = isImporting;
      newTopicGoalInput.disabled = isImporting;
      stageTitleInput.disabled = isImporting;
      selectAllInput.disabled = busy;

      for (const entry of entries) {
        if (entry.checkbox) entry.checkbox.disabled = busy;
        if (entry.pdfBtn) entry.pdfBtn.disabled = busy;
        if (entry.htmlBtn) entry.htmlBtn.disabled = busy;
      }

      syncPreviewSummary();
    }

    function syncPreviewSummary() {
      const total = entries.length;
      let selectedCount = 0;
      let failedCount = 0;
      for (const entry of entries) {
        if (isEntrySelected(entry)) selectedCount += 1;
        if (entry.importState === "error") failedCount += 1;
      }

      selectionCountEl.textContent = "已选 " + selectedCount + " / " + total + " 条";
      selectAllInput.checked = total > 0 && selectedCount === total;
      selectAllInput.indeterminate = selectedCount > 0 && selectedCount < total;

      importBtn.textContent = isImporting
        ? "导入中…"
        : "导入所选（" + selectedCount + " 篇）";
      importBtn.disabled = isImporting || isPreviewing || selectedCount === 0;

      retryFailedBtn.hidden = failedCount === 0;
      retryFailedBtn.textContent = "重试失败项（" + failedCount + " 篇）";
      retryFailedBtn.disabled = isImporting || isPreviewing || failedCount === 0;
    }

    function renderInvalidBox() {
      clearNode(invalidList);
      if (!invalidEntries.length) {
        invalidBox.hidden = true;
        return;
      }
      invalidTitle.textContent =
        "有 " + invalidEntries.length + " 条内容无法识别，已自动跳过：";
      for (const item of invalidEntries) {
        const li = el("li", "ts-invalid-item");
        const rawCode = el("code", "ts-invalid-raw", item.raw || "");
        const reasonSpan = el("span", "ts-invalid-reason", item.reason || "格式无法识别");
        appendChildren(li, rawCode, reasonSpan);
        appendChildren(invalidList, li);
      }
      invalidBox.hidden = false;
    }

    function renderItemResultRow(entry) {
      if (!entry.resultRow) return;
      clearNode(entry.resultRow);
      if (entry.cardEl) {
        setData(entry.cardEl, "import-state", entry.importState);
      }

      if (entry.importState === "idle") {
        entry.resultRow.hidden = true;
        entry.resultRow.removeAttribute("data-result-state");
        if (entry.resultRow.dataset && "resultState" in entry.resultRow.dataset) {
          delete entry.resultRow.dataset.resultState;
        }
        return;
      }

      entry.resultRow.hidden = false;
      setData(entry.resultRow, "result-state", entry.importState);

      if (entry.importState === "ok") {
        const already = Boolean(entry.importResult && entry.importResult.alreadyImported);
        const msg = already ? "已在书架中（无需重复导入）" : "导入成功";
        appendChildren(entry.resultRow, el("span", "ts-item-result-text", msg));
        const docId =
          entry.importResult && entry.importResult.document && entry.importResult.document.id
            ? entry.importResult.document.id
            : "";
        if (docId) {
          const openLink = el("a", "ts-result-link", "打开阅读");
          setData(openLink, "action", "open-doc");
          openLink.href = readerUrl(docId);
          appendChildren(entry.resultRow, openLink);
        }
      } else {
        const errText = entry.importError || "导入失败，请稍后重试。";
        appendChildren(entry.resultRow, el("span", "ts-item-result-text", "失败：" + errText));
      }
    }

    function renderPreviewList() {
      clearNode(previewList);
      if (!entries.length) {
        previewSection.hidden = true;
        syncPreviewSummary();
        return;
      }

      previewSection.hidden = false;
      for (const entry of entries) {
        const card = el("li", "ts-preview-card");
        setData(card, "item-id", entry.id);
        setData(card, "import-state", entry.importState);
        if (entry.selected) setData(card, "selected", "true");
        entry.cardEl = card;

        const checkbox = el("input", "ts-checkbox");
        checkbox.type = "checkbox";
        checkbox.checked = Boolean(entry.selected);
        checkbox.disabled = isPreviewing || isImporting;
        setData(checkbox, "role", "item-check");
        checkbox.setAttribute("aria-label", "选择 " + entry.title);
        checkbox.addEventListener("change", () => {
          entry.selected = Boolean(checkbox.checked);
          syncCardSelectionAttr(entry);
          syncPreviewSummary();
        });
        entry.checkbox = checkbox;

        const body = el("div", "ts-preview-body");

        const top = el("div", "ts-preview-top");
        const titleEl = el("strong", "ts-preview-title", entry.title);
        const badges = el("div", "ts-badges");

        const kindBadge = el("span", "ts-badge ts-badge-kind", kindLabel(entry.kind));
        setData(kindBadge, "kind", entry.kind);
        appendChildren(badges, kindBadge);

        if (entry.arxivId) {
          appendChildren(badges, el("span", "ts-badge ts-badge-id", "arXiv:" + entry.arxivId));
        }
        if (entry.alreadyImported) {
          appendChildren(badges, el("span", "ts-badge ts-badge-shelf", "已在书架"));
        }
        appendChildren(top, titleEl, badges);

        const metaRow = el("div", "ts-preview-meta-row");
        const metaEl = el("div", "ts-preview-meta", formatPreviewMeta(entry));
        appendChildren(metaRow, metaEl);

        if (entry.arxivId) {
          const switcher = el("div", "ts-format-switch");
          switcher.setAttribute("role", "group");
          switcher.setAttribute("aria-label", "导入格式");

          const pdfBtn = el("button", "ts-format-btn", "PDF");
          pdfBtn.type = "button";
          setData(pdfBtn, "format", "arxiv-pdf");
          pdfBtn.setAttribute("aria-pressed", String(entry.kind === "arxiv-pdf"));
          pdfBtn.disabled = isPreviewing || isImporting;

          const htmlBtn = el("button", "ts-format-btn", "HTML");
          htmlBtn.type = "button";
          setData(htmlBtn, "format", "arxiv-html");
          htmlBtn.setAttribute("aria-pressed", String(entry.kind === "arxiv-html"));
          htmlBtn.disabled = isPreviewing || isImporting;

          const applyFormat = (nextKind) => {
            if (isImporting || isPreviewing) return;
            entry.kind = nextKind;
            entry.url =
              nextKind === "arxiv-html"
                ? entry.htmlUrl || "https://arxiv.org/html/" + entry.arxivId
                : entry.pdfUrl || "https://arxiv.org/pdf/" + entry.arxivId + ".pdf";
            kindBadge.textContent = kindLabel(entry.kind);
            setData(kindBadge, "kind", entry.kind);
            pdfBtn.setAttribute("aria-pressed", String(entry.kind === "arxiv-pdf"));
            htmlBtn.setAttribute("aria-pressed", String(entry.kind === "arxiv-html"));
            metaEl.textContent = formatPreviewMeta(entry);
          };

          pdfBtn.addEventListener("click", () => applyFormat("arxiv-pdf"));
          htmlBtn.addEventListener("click", () => applyFormat("arxiv-html"));
          entry.pdfBtn = pdfBtn;
          entry.htmlBtn = htmlBtn;

          appendChildren(switcher, pdfBtn, htmlBtn);
          appendChildren(metaRow, switcher);
        }

        appendChildren(body, top, metaRow);

        if (entry.warning) {
          appendChildren(body, el("p", "ts-item-warning", entry.warning));
        }

        if (entry.summary) {
          const details = el("details", "ts-abstract");
          const summary = el("summary", "", "查看摘要");
          const summaryText = el("p", "ts-abstract-text", entry.summary);
          appendChildren(details, summary, summaryText);
          appendChildren(body, details);
        }

        const resultRow = el("div", "ts-item-result");
        resultRow.hidden = true;
        entry.resultRow = resultRow;
        renderItemResultRow(entry);
        appendChildren(body, resultRow);

        appendChildren(card, checkbox, body);
        appendChildren(previewList, card);
      }

      syncPreviewSummary();
    }

    function renderOutcomeBar(topic, succeededCount, failedCount) {
      clearNode(outcomeBar);
      if (!topic || !topic.id) {
        outcomeBar.hidden = true;
        outcomeBar.removeAttribute("data-state");
        if (outcomeBar.dataset && "state" in outcomeBar.dataset) delete outcomeBar.dataset.state;
        return;
      }

      if (failedCount > 0) {
        setData(outcomeBar, "state", "partial");
      } else {
        outcomeBar.removeAttribute("data-state");
        if (outcomeBar.dataset && "state" in outcomeBar.dataset) delete outcomeBar.dataset.state;
      }

      const copy = el("div", "ts-outcome-copy");
      const title = el(
        "strong",
        "ts-outcome-title",
        "已加入课题「" + (topic.title || topic.id) + "」"
      );
      const totalDocs = Array.isArray(topic.documentIds) ? topic.documentIds.length : 0;
      const descText =
        failedCount > 0
          ? "成功导入 " +
            succeededCount +
            " 篇，另有 " +
            failedCount +
            " 篇失败（可一键重试）；课题当前共 " +
            totalDocs +
            " 篇资料。"
          : succeededCount > 0
            ? "本次导入 " +
              succeededCount +
              " 篇资料" +
              (totalDocs > 0 ? "，该课题当前共 " + totalDocs + " 篇资料。" : "。")
            : "课题已就绪，可随时继续整理或开始学习。";
      const desc = el("p", "ts-outcome-desc", descText);
      appendChildren(copy, title, desc);

      const actions = el("div", "ts-outcome-actions");
      const startBtn = el("button", "ts-btn ts-btn-primary", "开始课题学习 →");
      startBtn.type = "button";
      setData(startBtn, "action", "start-topic-lesson");
      startBtn.addEventListener("click", () => {
        if (typeof opts.onStartTopicLesson === "function") {
          opts.onStartTopicLesson(topic);
        }
      });

      const graphLink = el("a", "ts-btn ts-btn-quiet", "打开课题图谱");
      setData(graphLink, "action", "open-topic-graph");
      graphLink.href = topicGraphUrl(topic.id);

      appendChildren(actions, startBtn, graphLink);
      appendChildren(outcomeBar, copy, actions);
      outcomeBar.hidden = false;
    }

    async function handlePreview() {
      if (isPreviewing || isImporting) return;
      const rawText = textarea.value;
      if (!rawText || !rawText.trim()) {
        setStatus(statusEl, "请先粘贴至少一条 arXiv ID、PDF 地址或网页链接。", "error");
        focusSafe(textarea);
        return;
      }

      isPreviewing = true;
      createdTopicForBatch = null;
      progressNote.textContent = "";
      renderOutcomeBar(null, 0);
      setStatus(statusEl, "正在识别清单并读取论文元数据…", "pending");
      syncDisabledState();

      if (previewController && typeof previewController.abort === "function") {
        try {
          previewController.abort();
        } catch {}
      }
      previewController = typeof AbortController === "function" ? new AbortController() : null;

      try {
        const data = await requestJson("/api/learn/library/batch/preview", {
          method: "POST",
          body: { text: rawText },
          signal: previewController ? previewController.signal : undefined,
          fallbackError: "识别清单失败，请检查输入后重试。",
        });

        const rawItems = Array.isArray(data && data.items) ? data.items : [];
        invalidEntries = Array.isArray(data && data.invalid) ? data.invalid : [];
        entries = rawItems.map((item, idx) => {
          const arxivId = typeof item.arxivId === "string" ? item.arxivId.trim() : "";
          const kind = item.kind || "web-page";
          const pdfUrl =
            item.pdfUrl || (arxivId ? "https://arxiv.org/pdf/" + arxivId + ".pdf" : "");
          const htmlUrl =
            item.htmlUrl || (arxivId ? "https://arxiv.org/html/" + arxivId : "");
          const absUrl =
            item.absUrl || (arxivId ? "https://arxiv.org/abs/" + arxivId : "");
          const url = item.url || (kind === "arxiv-html" ? htmlUrl : pdfUrl);
          return {
            id: item.id || "item-" + idx,
            raw: item.raw || "",
            kind,
            url,
            arxivId,
            pdfUrl,
            htmlUrl,
            absUrl,
            title: item.title || url || item.raw || "未命名资料",
            authors: Array.isArray(item.authors) ? item.authors : [],
            published: item.published || "",
            summary: item.summary || "",
            alreadyImported: Boolean(item.alreadyImported),
            existingDocumentId: item.existingDocumentId || "",
            warning: item.warning || "",
            selected: true,
            importState: "idle",
            importResult: null,
            importError: "",
            checkbox: null,
            cardEl: null,
            resultRow: null,
            pdfBtn: null,
            htmlBtn: null,
          };
        });

        renderInvalidBox();
        renderPreviewList();

        if (entries.length > 0 && invalidEntries.length > 0) {
          setStatus(
            statusEl,
            "已识别 " +
              entries.length +
              " 条可导入资料，另有 " +
              invalidEntries.length +
              " 条无法识别。",
            "info"
          );
        } else if (entries.length > 0) {
          setStatus(statusEl, "已识别 " + entries.length + " 条可导入资料，确认后点击导入。", "info");
        } else if (invalidEntries.length > 0) {
          setStatus(statusEl, "未识别到可导入的资料，请检查下方无法识别的条目。", "error");
        } else {
          setStatus(statusEl, "未检测到可导入的链接或 arXiv ID。", "info");
        }
      } catch (error) {
        if (error && error.name === "AbortError") return;
        setStatus(
          statusEl,
          (error && error.message) || "识别清单失败，请稍后重试。",
          "error"
        );
      } finally {
        isPreviewing = false;
        previewController = null;
        syncDisabledState();
      }
    }

    async function handleImport(retryOnly) {
      if (isImporting || isPreviewing) return;

      const targetEntries = retryOnly
        ? entries.filter((entry) => entry.importState === "error")
        : entries.filter((entry) => isEntrySelected(entry));

      if (!targetEntries.length) {
        setStatus(
          statusEl,
          retryOnly ? "当前没有需要重试的失败项。" : "请至少选择一条要导入的资料。",
          "error"
        );
        return;
      }

      const payload = {
        items: targetEntries.map(toImportRequestItem),
      };

      const currentTopicSelection = topicSelect.value;
      const shouldReuseCreatedTopic =
        Boolean(createdTopicForBatch && createdTopicForBatch.id) &&
        (currentTopicSelection === "__new__" ||
          currentTopicSelection === createdTopicForBatch.id);

      if (shouldReuseCreatedTopic) {
        payload.topicId = createdTopicForBatch.id;
      } else if (currentTopicSelection === "__new__") {
        const newTitle = newTopicTitleInput.value.trim();
        if (!newTitle) {
          setStatus(statusEl, "请先填写新建课题的名称。", "error");
          focusSafe(newTopicTitleInput);
          return;
        }
        const newTopic = { title: newTitle };
        const goal = newTopicGoalInput.value.trim();
        if (goal) newTopic.goal = goal;
        const terms = parseTerms(newTopicTermsInput.value);
        if (terms.length) newTopic.terms = terms;
        payload.newTopic = newTopic;
      } else if (currentTopicSelection) {
        payload.topicId = currentTopicSelection;
      }

      if (payload.topicId || payload.newTopic) {
        const stageTitle = stageTitleInput.value.trim();
        if (stageTitle) payload.stageTitle = stageTitle;
      }

      isImporting = true;
      progressNote.textContent = "正在导入 " + targetEntries.length + " 篇资料…";
      setStatus(statusEl, "正在导入 " + targetEntries.length + " 篇资料，请稍候…", "pending");
      syncDisabledState();

      try {
        const result = await requestJson("/api/learn/library/batch/import", {
          method: "POST",
          body: payload,
          fallbackError: "批量导入失败，请稍后重试。",
        });

        const matched = matchBatchResults(targetEntries, result && result.results);
        let batchSucceeded = 0;
        let batchFailed = 0;

        for (const entry of targetEntries) {
          const itemResult = matched.get(entry);
          if (itemResult && itemResult.ok) {
            batchSucceeded += 1;
            entry.importState = "ok";
            entry.importResult = itemResult;
            entry.importError = "";
            setEntrySelected(entry, false);
          } else {
            batchFailed += 1;
            entry.importState = "error";
            entry.importResult = itemResult || null;
            entry.importError =
              (itemResult && itemResult.error) || "导入失败，请稍后重试。";
            setEntrySelected(entry, true);
          }
          renderItemResultRow(entry);
        }

        const succeededCount =
          result && typeof result.succeededCount === "number"
            ? result.succeededCount
            : batchSucceeded;
        const failedCount =
          result && typeof result.failedCount === "number"
            ? result.failedCount
            : batchFailed;

        const topicWarning =
          result && typeof result.topicWarning === "string" ? result.topicWarning.trim() : "";

        if (topicWarning) {
          setStatus(statusEl, topicWarning, "error");
          progressNote.textContent =
            succeededCount > 0
              ? "已导入书架 " + succeededCount + " 篇，但未能归入目标课题。"
              : "未能归入目标课题。";
        } else if (failedCount === 0) {
          setStatus(statusEl, "导入完成：成功 " + succeededCount + " 篇。", "success");
          progressNote.textContent = "本次 " + succeededCount + " 篇已全部导入。";
        } else if (succeededCount > 0) {
          setStatus(
            statusEl,
            "已导入 " + succeededCount + " 篇，另有 " + failedCount + " 篇失败，可直接点击重试。",
            "info"
          );
          progressNote.textContent =
            "成功 " + succeededCount + " 篇，失败 " + failedCount + " 篇。";
        } else {
          setStatus(
            statusEl,
            "本次 " + failedCount + " 篇均导入失败，请查看原因后重试。",
            "error"
          );
          progressNote.textContent = "失败 " + failedCount + " 篇。";
        }

        const returnedTopic =
          result && result.topic && typeof result.topic === "object" && result.topic.id
            ? result.topic
            : null;

        if (returnedTopic) {
          createdTopicForBatch = returnedTopic;
          upsertTopic(returnedTopic);
          invalidateTopicsCache();
          renderOutcomeBar(returnedTopic, succeededCount, failedCount);
        } else if (payload.topicId || payload.newTopic) {
          invalidateTopicsCache();
        }

        if (typeof opts.onImported === "function") {
          opts.onImported(result);
        }
        if (returnedTopic && typeof opts.onTopicCreated === "function") {
          opts.onTopicCreated(returnedTopic);
        }
      } catch (error) {
        progressNote.textContent = "";
        setStatus(
          statusEl,
          (error && error.message) || "批量导入失败，请稍后重试。",
          "error"
        );
      } finally {
        isImporting = false;
        syncDisabledState();
      }
    }

    function handleClear() {
      if (isPreviewing || isImporting) return;
      textarea.value = "";
      entries = [];
      invalidEntries = [];
      createdTopicForBatch = null;
      progressNote.textContent = "";
      setStatus(statusEl, "", "");
      renderInvalidBox();
      renderPreviewList();
      renderOutcomeBar(null, 0);
      focusSafe(textarea);
    }

    function open(topicId) {
      section.hidden = false;
      toggle.setAttribute("aria-expanded", "true");
      if (topicId !== undefined) {
        const nextVal = topicId === null ? "" : String(topicId);
        if (nextVal === "" || nextVal === "__new__" || topics.some((t) => t.id === nextVal)) {
          selectedTopicValue = nextVal;
          pendingTopicId = null;
          setSelectValue(topicSelect, selectedTopicValue);
        } else {
          pendingTopicId = nextVal;
        }
      }
      syncTopicFields();
      focusSafe(textarea);
    }

    function close() {
      if (isImporting) return;
      section.hidden = true;
      toggle.setAttribute("aria-expanded", "false");
    }

    function setTopics(nextTopics) {
      topics = normalizeTopics(nextTopics);
      if (pendingTopicId !== null) {
        if (
          pendingTopicId === "" ||
          pendingTopicId === "__new__" ||
          topics.some((t) => t.id === pendingTopicId)
        ) {
          selectedTopicValue = pendingTopicId;
          pendingTopicId = null;
        }
      } else if (
        selectedTopicValue &&
        selectedTopicValue !== "__new__" &&
        !topics.some((t) => t.id === selectedTopicValue)
      ) {
        selectedTopicValue = "";
      }
      rebuildTopicSelect();
    }

    // Wire events
    toggle.addEventListener("click", () => {
      if (section.hidden) open();
      else close();
    });
    closeBtn.addEventListener("click", () => {
      close();
      if (section.hidden) focusSafe(toggle);
    });
    clearBtn.addEventListener("click", () => handleClear());
    previewBtn.addEventListener("click", () => {
      void handlePreview();
    });
    textarea.addEventListener("keydown", (event) => {
      if (event && (event.ctrlKey || event.metaKey) && event.key === "Enter") {
        if (typeof event.preventDefault === "function") event.preventDefault();
        void handlePreview();
      }
    });
    topicSelect.addEventListener("change", () => {
      selectedTopicValue = topicSelect.value;
      pendingTopicId = null;
      if (
        createdTopicForBatch &&
        selectedTopicValue !== createdTopicForBatch.id &&
        selectedTopicValue !== "__new__"
      ) {
        createdTopicForBatch = null;
      }
      syncTopicFields();
    });
    selectAllInput.addEventListener("change", () => {
      if (isImporting || isPreviewing) return;
      const checked = Boolean(selectAllInput.checked);
      for (const entry of entries) {
        setEntrySelected(entry, checked);
      }
      syncPreviewSummary();
    });
    importBtn.addEventListener("click", () => {
      void handleImport(false);
    });
    retryFailedBtn.addEventListener("click", () => {
      void handleImport(true);
    });

    rebuildTopicSelect();

    return {
      toggle,
      section,
      open,
      close,
      setTopics,
    };
  }

  function createTopicDrawer(options) {
    const opts = options || {};

    const state = {
      mode: opts.mode === "edit" ? "edit" : "create",
      topic: opts.topic || null,
      documents: normalizeDocuments(opts.documents),
    };

    let isSubmitting = false;
    let isDeleting = false;
    let createdTopicDraft = null;
    let pickedDocIds = new Set();
    let createSearchQuery = "";
    let editSearchQuery = "";
    let stages = [];
    let initialDocumentIds = [];
    let addTargetStageIndex = 0;

    // Live DOM refs updated per render
    let titleInput = null;
    let goalInput = null;
    let termsInput = null;
    let pasteLinksInput = null;
    let pasteStageInput = null;
    let startLessonInput = null;
    let submitBtn = null;
    let cancelBtn = null;
    let closeBtn = null;
    let statusEl = null;
    let importReportEl = null;
    let pickedCountEl = null;
    let docChecklistEl = null;
    let totalDocsCountEl = null;
    let newStageNameInput = null;
    let addStageBtn = null;
    let stagesListEl = null;
    let editDocSearchInput = null;
    let addTargetStageSelect = null;
    let addDocListEl = null;
    let deleteRequestBtn = null;
    let deleteConfirmBox = null;
    let deleteConfirmBtn = null;
    let deleteCancelBtn = null;
    let stageTitleInputs = [];

    const panel = el("section", "ts-drawer");
    setData(panel, "component", "topic-drawer");
    setData(panel, "mode", state.mode);

    function docLookup(docId) {
      const found = state.documents.find((d) => d.id === docId);
      if (found) return found;
      return { id: docId, title: docId };
    }

    function initEditModel() {
      const topic = state.topic || {};
      initialDocumentIds = uniqueList(topic.documentIds || []);
      const cloned = [];
      const grouped = new Set();

      if (Array.isArray(topic.stages) && topic.stages.length > 0) {
        for (const stage of topic.stages) {
          const ids = uniqueList(stage && stage.documentIds ? stage.documentIds : []);
          for (const id of ids) grouped.add(id);
          cloned.push({
            title: (stage && typeof stage.title === "string" && stage.title.trim()) || "未命名阶段",
            documentIds: ids,
          });
        }
        const ungrouped = initialDocumentIds.filter((id) => !grouped.has(id));
        if (ungrouped.length > 0) {
          cloned.push({ title: "默认阶段", documentIds: ungrouped });
        }
      } else {
        cloned.push({ title: "默认阶段", documentIds: initialDocumentIds.slice() });
      }

      stages = cloned;
      addTargetStageIndex = 0;
    }

    function getAllStageDocIds() {
      const seen = new Set();
      const out = [];
      for (const stage of stages) {
        for (const id of stage.documentIds) {
          if (!seen.has(id)) {
            seen.add(id);
            out.push(id);
          }
        }
      }
      return out;
    }

    function handleClose() {
      if (isSubmitting || isDeleting) return;
      createdTopicDraft = null;
      if (typeof opts.onClose === "function") {
        opts.onClose();
      }
    }

    function syncCreateSubmitLabel() {
      if (!submitBtn || state.mode !== "create") return;
      if (isSubmitting) {
        submitBtn.textContent = "处理中…";
        return;
      }
      const hasPaste = Boolean(pasteLinksInput && pasteLinksInput.value.trim());
      if (createdTopicDraft) {
        submitBtn.textContent = hasPaste ? "重新导入资料到已建课题" : "完成";
        return;
      }
      submitBtn.textContent = hasPaste ? "创建课题并导入资料" : "创建课题";
    }

    function syncDrawerDisabled() {
      const busy = isSubmitting || isDeleting;
      if (titleInput) titleInput.disabled = busy;
      if (goalInput) goalInput.disabled = busy;
      if (termsInput) termsInput.disabled = busy;
      if (pasteLinksInput) pasteLinksInput.disabled = busy;
      if (pasteStageInput) pasteStageInput.disabled = busy;
      if (startLessonInput) startLessonInput.disabled = busy;
      if (submitBtn) submitBtn.disabled = busy;
      if (cancelBtn) cancelBtn.disabled = busy;
      if (closeBtn) closeBtn.disabled = busy;
      if (newStageNameInput) newStageNameInput.disabled = busy;
      if (addStageBtn) addStageBtn.disabled = busy;
      if (editDocSearchInput) editDocSearchInput.disabled = busy;
      if (addTargetStageSelect) addTargetStageSelect.disabled = busy || stages.length === 0;
      if (deleteRequestBtn) deleteRequestBtn.disabled = busy;
      if (deleteConfirmBtn) deleteConfirmBtn.disabled = busy;
      if (deleteCancelBtn) deleteCancelBtn.disabled = busy;

      if (state.mode === "create") {
        syncCreateSubmitLabel();
        if (docChecklistEl && typeof docChecklistEl.querySelectorAll === "function") {
          const boxes = docChecklistEl.querySelectorAll('input[type="checkbox"]');
          for (let i = 0; i < boxes.length; i += 1) {
            boxes[i].disabled = busy;
          }
        }
      } else {
        if (submitBtn) {
          submitBtn.textContent = isSubmitting ? "保存中…" : "保存课题整理";
        }
        if (stagesListEl && typeof stagesListEl.querySelectorAll === "function") {
          const inputs = stagesListEl.querySelectorAll("input, select, button");
          for (let i = 0; i < inputs.length; i += 1) {
            const ctrl = inputs[i];
            if (busy) {
              ctrl.disabled = true;
            } else {
              const action = ctrl.getAttribute("data-action");
              if (action === "delete-stage") {
                const card = typeof ctrl.closest === "function" ? ctrl.closest(".ts-stage-card") : null;
                const sIdx = card ? Number(card.getAttribute("data-stage-index")) : -1;
                ctrl.disabled = Number.isInteger(sIdx) && stages[sIdx] ? stages[sIdx].documentIds.length > 0 : false;
              } else if (action === "move-up") {
                const row = typeof ctrl.closest === "function" ? ctrl.closest(".ts-stage-doc-row") : null;
                const dIdx = row ? Number(row.getAttribute("data-doc-index")) : -1;
                ctrl.disabled = dIdx === 0;
              } else if (action === "move-down") {
                const card = typeof ctrl.closest === "function" ? ctrl.closest(".ts-stage-card") : null;
                const row = typeof ctrl.closest === "function" ? ctrl.closest(".ts-stage-doc-row") : null;
                const sIdx = card ? Number(card.getAttribute("data-stage-index")) : -1;
                const dIdx = row ? Number(row.getAttribute("data-doc-index")) : -1;
                const len = Number.isInteger(sIdx) && stages[sIdx] ? stages[sIdx].documentIds.length : 0;
                ctrl.disabled = dIdx >= len - 1;
              } else {
                ctrl.disabled = false;
              }
            }
          }
        }
        if (addDocListEl && typeof addDocListEl.querySelectorAll === "function") {
          const addButtons = addDocListEl.querySelectorAll('button[data-action="add-existing-doc"]');
          for (let i = 0; i < addButtons.length; i += 1) {
            addButtons[i].disabled = busy;
          }
        }
      }
    }

    function renderCreateDocChecklist() {
      if (!docChecklistEl || !pickedCountEl) return;
      pickedCountEl.textContent = "已选 " + pickedDocIds.size + " 篇";
      clearNode(docChecklistEl);

      if (!state.documents.length) {
        appendChildren(
          docChecklistEl,
          el("p", "ts-empty-hint", "书架暂无资料，可以直接粘贴论文或链接导入。")
        );
        return;
      }

      const filtered = state.documents.filter((doc) => matchesDocQuery(doc, createSearchQuery));
      if (!filtered.length) {
        appendChildren(docChecklistEl, el("p", "ts-empty-hint", "没有匹配的书架资料。"));
        return;
      }

      for (const doc of filtered) {
        const option = el("label", "ts-doc-option");
        setData(option, "doc-id", doc.id);

        const cb = el("input", "ts-checkbox");
        cb.type = "checkbox";
        cb.value = doc.id;
        cb.checked = pickedDocIds.has(doc.id);
        cb.disabled = isSubmitting;
        setData(cb, "role", "pick-doc");
        cb.addEventListener("change", () => {
          if (cb.checked) pickedDocIds.add(doc.id);
          else pickedDocIds.delete(doc.id);
          pickedCountEl.textContent = "已选 " + pickedDocIds.size + " 篇";
        });

        const body = el("div", "ts-doc-option-body");
        const title = el("strong", "ts-doc-option-title", doc.title || doc.id);
        const meta = el("small", "ts-doc-option-meta", formatDocMeta(doc));
        appendChildren(body, title, meta);

        appendChildren(option, cb, body);
        appendChildren(docChecklistEl, option);
      }
    }

    function renderImportReport(summaryText, issues, isError) {
      if (!importReportEl) return;
      clearNode(importReportEl);
      if (!summaryText && (!issues || !issues.length)) {
        importReportEl.hidden = true;
        importReportEl.removeAttribute("data-state");
        if (importReportEl.dataset && "state" in importReportEl.dataset) delete importReportEl.dataset.state;
        return;
      }
      if (isError || (Array.isArray(issues) && issues.length > 0)) {
        setData(importReportEl, "state", "error");
      } else {
        importReportEl.removeAttribute("data-state");
        if (importReportEl.dataset && "state" in importReportEl.dataset) delete importReportEl.dataset.state;
      }
      if (summaryText) {
        appendChildren(importReportEl, el("p", "ts-report-summary", summaryText));
      }
      if (Array.isArray(issues) && issues.length > 0) {
        const ul = el("ul", "ts-report-list");
        for (const issue of issues) {
          const li = el("li", "ts-report-item");
          appendChildren(
            li,
            el("code", "ts-report-raw", issue.label || ""),
            el("span", "ts-report-reason", issue.reason || "未能导入")
          );
          appendChildren(ul, li);
        }
        appendChildren(importReportEl, ul);
      }
      importReportEl.hidden = false;
    }

    function syncStageSelectLabels() {
      if (!panel) return;
      if (addTargetStageSelect) {
        const optsList = addTargetStageSelect.options || addTargetStageSelect.children || [];
        for (let i = 0; i < optsList.length; i += 1) {
          const idx = Number(optsList[i].value);
          if (Number.isInteger(idx) && stages[idx]) {
            optsList[i].textContent = stages[idx].title || "阶段 " + (idx + 1);
          }
        }
      }
      if (stagesListEl && typeof stagesListEl.querySelectorAll === "function") {
        const moveSelects = stagesListEl.querySelectorAll('select[data-role="doc-stage-select"]');
        for (let s = 0; s < moveSelects.length; s += 1) {
          const sel = moveSelects[s];
          const optsList = sel.options || sel.children || [];
          for (let i = 0; i < optsList.length; i += 1) {
            const idx = Number(optsList[i].value);
            if (Number.isInteger(idx) && stages[idx]) {
              optsList[i].textContent = stages[idx].title || "阶段 " + (idx + 1);
            }
          }
        }
      }
    }

    function renderAddTargetStageSelect() {
      if (!addTargetStageSelect) return;
      clearNode(addTargetStageSelect);
      if (!stages.length) {
        appendChildren(addTargetStageSelect, createOption("0", "默认阶段", true));
        setSelectValue(addTargetStageSelect, "0");
        addTargetStageSelect.disabled = isSubmitting || isDeleting;
        return;
      }
      if (addTargetStageIndex < 0 || addTargetStageIndex >= stages.length) {
        addTargetStageIndex = 0;
      }
      for (let i = 0; i < stages.length; i += 1) {
        appendChildren(
          addTargetStageSelect,
          createOption(
            String(i),
            stages[i].title || "阶段 " + (i + 1),
            i === addTargetStageIndex
          )
        );
      }
      setSelectValue(addTargetStageSelect, String(addTargetStageIndex));
      addTargetStageSelect.disabled = isSubmitting || isDeleting;
    }

    function renderEditAddDocsList() {
      if (!addDocListEl) return;
      clearNode(addDocListEl);

      const currentIds = new Set(getAllStageDocIds());
      const available = state.documents.filter((doc) => !currentIds.has(doc.id));

      if (!available.length) {
        appendChildren(
          addDocListEl,
          el("p", "ts-empty-hint", "书架中的所有资料均已加入本课题。")
        );
        return;
      }

      const filtered = available.filter((doc) => matchesDocQuery(doc, editSearchQuery));
      if (!filtered.length) {
        appendChildren(addDocListEl, el("p", "ts-empty-hint", "没有匹配的未加入资料。"));
        return;
      }

      for (const doc of filtered) {
        const row = el("div", "ts-doc-add-row");
        setData(row, "doc-id", doc.id);

        const info = el("div", "ts-doc-option-body");
        appendChildren(
          info,
          el("strong", "ts-doc-option-title", doc.title || doc.id),
          el("small", "ts-doc-option-meta", formatDocMeta(doc))
        );

        const addBtn = el("button", "ts-btn ts-btn-quiet ts-btn-sm", "+ 加入");
        addBtn.type = "button";
        setData(addBtn, "action", "add-existing-doc");
        addBtn.disabled = isSubmitting || isDeleting;
        addBtn.addEventListener("click", () => {
          if (isSubmitting || isDeleting) return;
          if (!stages.length) {
            stages.push({ title: "默认阶段", documentIds: [] });
            addTargetStageIndex = 0;
          }
          const rawTarget = addTargetStageSelect ? Number(addTargetStageSelect.value) : addTargetStageIndex;
          const idx =
            Number.isInteger(rawTarget) && rawTarget >= 0 && rawTarget < stages.length
              ? rawTarget
              : 0;
          if (!stages[idx].documentIds.includes(doc.id)) {
            stages[idx].documentIds.push(doc.id);
          }
          renderEditStages();
          renderAddTargetStageSelect();
          renderEditAddDocsList();
        });

        appendChildren(row, info, addBtn);
        appendChildren(addDocListEl, row);
      }
    }

    function renderEditStages() {
      if (!stagesListEl || !totalDocsCountEl) return;
      const totalDocs = getAllStageDocIds().length;
      totalDocsCountEl.textContent = "共 " + totalDocs + " 篇资料";
      clearNode(stagesListEl);
      stageTitleInputs = [];

      if (!stages.length) {
        appendChildren(
          stagesListEl,
          el("p", "ts-empty-hint", "当前还没有阶段，可点击上方新增阶段或从下方添加资料。")
        );
        return;
      }

      for (let stageIndex = 0; stageIndex < stages.length; stageIndex += 1) {
        const stage = stages[stageIndex];
        const card = el("div", "ts-stage-card");
        setData(card, "stage-index", String(stageIndex));

        const stageHead = el("div", "ts-stage-head");
        const stageTitleInput = el("input", "ts-input ts-stage-title-input");
        stageTitleInput.type = "text";
        stageTitleInput.value = stage.title;
        stageTitleInput.disabled = isSubmitting || isDeleting;
        stageTitleInput.setAttribute("aria-label", "阶段名称");
        setData(stageTitleInput, "role", "stage-title");
        stageTitleInput.addEventListener("input", () => {
          stage.title = stageTitleInput.value;
          syncStageSelectLabels();
        });
        stageTitleInputs[stageIndex] = stageTitleInput;

        const countBadge = el(
          "span",
          "ts-badge ts-badge-count",
          stage.documentIds.length + " 篇"
        );

        const deleteStageBtn = el("button", "ts-btn ts-btn-quiet ts-btn-sm", "删除空阶段");
        deleteStageBtn.type = "button";
        setData(deleteStageBtn, "action", "delete-stage");
        deleteStageBtn.disabled = isSubmitting || isDeleting || stage.documentIds.length > 0;
        deleteStageBtn.addEventListener("click", () => {
          if (isSubmitting || isDeleting || stage.documentIds.length > 0) return;
          stages.splice(stageIndex, 1);
          if (addTargetStageIndex >= stages.length) {
            addTargetStageIndex = Math.max(0, stages.length - 1);
          }
          renderEditStages();
          renderAddTargetStageSelect();
          renderEditAddDocsList();
        });

        appendChildren(stageHead, stageTitleInput, countBadge, deleteStageBtn);

        const docsOl = el("ol", "ts-stage-docs");
        if (!stage.documentIds.length) {
          appendChildren(
            docsOl,
            el("li", "ts-empty-hint ts-stage-empty", "此阶段暂无资料，可从其他阶段移入或从下方书架添加。")
          );
        } else {
          for (let docIndex = 0; docIndex < stage.documentIds.length; docIndex += 1) {
            const docId = stage.documentIds[docIndex];
            const doc = docLookup(docId);

            const row = el("li", "ts-stage-doc-row");
            setData(row, "doc-id", docId);
            setData(row, "doc-index", String(docIndex));

            const orderEl = el(
              "span",
              "ts-doc-order",
              String(docIndex + 1).padStart(2, "0")
            );

            const info = el("div", "ts-stage-doc-info");
            appendChildren(
              info,
              el("span", "ts-stage-doc-title", doc.title || docId),
              el("small", "ts-stage-doc-meta", formatDocMeta(doc))
            );

            const controls = el("div", "ts-stage-doc-controls");

            const moveSelect = el("select", "ts-select ts-stage-move-select");
            setData(moveSelect, "role", "doc-stage-select");
            moveSelect.setAttribute("aria-label", "所属阶段");
            moveSelect.disabled = isSubmitting || isDeleting;
            for (let sIdx = 0; sIdx < stages.length; sIdx += 1) {
              appendChildren(
                moveSelect,
                createOption(
                  String(sIdx),
                  stages[sIdx].title || "阶段 " + (sIdx + 1),
                  sIdx === stageIndex
                )
              );
            }
            setSelectValue(moveSelect, String(stageIndex));
            moveSelect.addEventListener("change", () => {
              if (isSubmitting || isDeleting) return;
              const targetIdx = Number(moveSelect.value);
              if (!Number.isInteger(targetIdx) || targetIdx < 0 || targetIdx >= stages.length) return;
              if (targetIdx === stageIndex) return;
              stage.documentIds.splice(docIndex, 1);
              if (!stages[targetIdx].documentIds.includes(docId)) {
                stages[targetIdx].documentIds.push(docId);
              }
              renderEditStages();
              renderAddTargetStageSelect();
            });

            const upBtn = el("button", "ts-btn ts-btn-quiet ts-btn-sm", "上移");
            upBtn.type = "button";
            setData(upBtn, "action", "move-up");
            upBtn.disabled = isSubmitting || isDeleting || docIndex === 0;
            upBtn.addEventListener("click", () => {
              if (isSubmitting || isDeleting || docIndex === 0) return;
              const prev = stage.documentIds[docIndex - 1];
              stage.documentIds[docIndex - 1] = stage.documentIds[docIndex];
              stage.documentIds[docIndex] = prev;
              renderEditStages();
            });

            const downBtn = el("button", "ts-btn ts-btn-quiet ts-btn-sm", "下移");
            downBtn.type = "button";
            setData(downBtn, "action", "move-down");
            downBtn.disabled =
              isSubmitting || isDeleting || docIndex === stage.documentIds.length - 1;
            downBtn.addEventListener("click", () => {
              if (isSubmitting || isDeleting || docIndex >= stage.documentIds.length - 1) return;
              const next = stage.documentIds[docIndex + 1];
              stage.documentIds[docIndex + 1] = stage.documentIds[docIndex];
              stage.documentIds[docIndex] = next;
              renderEditStages();
            });

            const removeBtn = el("button", "ts-btn ts-btn-danger-quiet ts-btn-sm", "移除");
            removeBtn.type = "button";
            setData(removeBtn, "action", "remove-doc");
            removeBtn.disabled = isSubmitting || isDeleting;
            removeBtn.addEventListener("click", () => {
              if (isSubmitting || isDeleting) return;
              stage.documentIds.splice(docIndex, 1);
              renderEditStages();
              renderAddTargetStageSelect();
              renderEditAddDocsList();
            });

            appendChildren(controls, moveSelect, upBtn, downBtn, removeBtn);
            appendChildren(row, orderEl, info, controls);
            appendChildren(docsOl, row);
          }
        }

        appendChildren(card, stageHead, docsOl);
        appendChildren(stagesListEl, card);
      }
    }

    async function handleCreateSubmit() {
      const title = titleInput ? titleInput.value.trim() : "";
      if (!title) {
        setStatus(statusEl, "请先填写课题名称。", "error");
        focusSafe(titleInput);
        return;
      }

      const goal = goalInput ? goalInput.value.trim() : "";
      const terms = parseTerms(termsInput ? termsInput.value : "");
      const pasteLinks = pasteLinksInput ? pasteLinksInput.value.trim() : "";
      const pasteStage = pasteStageInput ? pasteStageInput.value.trim() : "";
      const startLesson = Boolean(startLessonInput && startLessonInput.checked);

      // Preserve library ordering for picked document IDs
      const orderedPicked = [];
      const seenPicked = new Set();
      for (const doc of state.documents) {
        if (pickedDocIds.has(doc.id) && !seenPicked.has(doc.id)) {
          seenPicked.add(doc.id);
          orderedPicked.push(doc.id);
        }
      }
      for (const id of pickedDocIds) {
        if (!seenPicked.has(id)) {
          seenPicked.add(id);
          orderedPicked.push(id);
        }
      }

      const createPayload = { title };
      if (goal) createPayload.goal = goal;
      if (terms.length) createPayload.terms = terms;
      if (orderedPicked.length) createPayload.documentIds = orderedPicked;

      isSubmitting = true;
      renderImportReport("", []);
      setStatus(
        statusEl,
        createdTopicDraft ? "正在为已建课题识别粘贴的资料…" : "正在创建课题…",
        "pending"
      );
      syncDrawerDisabled();

      let latestTopic = createdTopicDraft;
      let importedResult = null;
      let hasImportWarning = false;
      let topicMissingAfterImport = false;

      if (!latestTopic) {
        try {
          const createdPayload = await requestJson("/api/learn/topics", {
            method: "POST",
            body: createPayload,
            fallbackError: "创建课题失败，请重试。",
          });
          const createdTopic = extractTopic(createdPayload);
          if (!createdTopic) {
            throw new Error("创建课题响应无效，请稍后重试。");
          }
          latestTopic = createdTopic;
          createdTopicDraft = createdTopic;
          invalidateTopicsCache();
        } catch (error) {
          setStatus(
            statusEl,
            (error && error.message) || "创建课题失败，请重试。",
            "error"
          );
          isSubmitting = false;
          syncDrawerDisabled();
          return;
        }
      }

      if (pasteLinks) {
        setStatus(statusEl, "课题已创建，正在识别粘贴的资料…", "pending");
        try {
          const previewData = await requestJson("/api/learn/library/batch/preview", {
            method: "POST",
            body: { text: pasteLinks },
            fallbackError: "识别粘贴链接失败。",
          });

          const previewItems = Array.isArray(previewData && previewData.items)
            ? previewData.items
            : [];
          const invalidItems = Array.isArray(previewData && previewData.invalid)
            ? previewData.invalid
            : [];

          if (previewItems.length > 0) {
            setStatus(
              statusEl,
              "课题已创建，正在导入 " + previewItems.length + " 篇资料…",
              "pending"
            );

            const importPayload = {
              items: previewItems.map((item) => {
                const req = { url: item.url, kind: item.kind };
                if (item.arxivId) req.arxivId = item.arxivId;
                if (item.title) req.title = item.title;
                if (item.summary) req.summary = item.summary;
                if (item.absUrl) req.sourceUrl = item.absUrl;
                return req;
              }),
              topicId: latestTopic.id,
            };
            if (pasteStage) importPayload.stageTitle = pasteStage;

            importedResult = await requestJson("/api/learn/library/batch/import", {
              method: "POST",
              body: importPayload,
              fallbackError: "导入粘贴资料失败。",
            });

            if (
              importedResult &&
              importedResult.topic &&
              typeof importedResult.topic === "object" &&
              importedResult.topic.id
            ) {
              latestTopic = importedResult.topic;
              invalidateTopicsCache();
            }

            const failedResults = Array.isArray(importedResult && importedResult.results)
              ? importedResult.results.filter((r) => !r || !r.ok)
              : [];
            const issues = [];
            for (const inv of invalidItems) {
              issues.push({
                label: inv.raw || "无效条目",
                reason: inv.reason || "格式无法识别",
              });
            }
            for (const fail of failedResults) {
              issues.push({
                label: (fail && (fail.arxivId ? "arXiv:" + fail.arxivId : fail.url)) || "导入失败",
                reason: (fail && fail.error) || "导入失败",
              });
            }

            const okCount =
              importedResult && typeof importedResult.succeededCount === "number"
                ? importedResult.succeededCount
                : previewItems.length - failedResults.length;
            const topicWarning =
              importedResult && typeof importedResult.topicWarning === "string"
                ? importedResult.topicWarning.trim()
                : "";

            if (topicWarning) {
              hasImportWarning = true;
              topicMissingAfterImport = true;
              invalidateTopicsCache();
              renderImportReport(topicWarning, issues, true);
              setStatus(statusEl, topicWarning, "error");
            } else if (issues.length > 0) {
              hasImportWarning = true;
              renderImportReport(
                "课题「" +
                  latestTopic.title +
                  "」已创建并可用，成功导入 " +
                  okCount +
                  " 篇，以下 " +
                  issues.length +
                  " 条未能导入：",
                issues,
                true
              );
              setStatus(
                statusEl,
                "课题已创建，已导入 " + okCount + " 篇，另有 " + issues.length + " 条未成功。",
                "info"
              );
            } else {
              setStatus(
                statusEl,
                "课题「" + latestTopic.title + "」已创建，并导入 " + okCount + " 篇资料。",
                "success"
              );
            }
          } else {
            hasImportWarning = true;
            const issues = invalidItems.map((inv) => ({
              label: inv.raw || "无效条目",
              reason: inv.reason || "格式无法识别",
            }));
            renderImportReport(
              "课题「" +
                latestTopic.title +
                "」已创建并可用，但粘贴内容中未识别到可导入的链接。",
              issues,
              true
            );
            setStatus(statusEl, "课题已创建，但粘贴内容未识别到可导入资料。", "info");
          }
        } catch (importErr) {
          hasImportWarning = true;
          renderImportReport(
            "课题「" +
              latestTopic.title +
              "」已创建并可用，但资料导入未能完成：" +
              ((importErr && importErr.message) || "请稍后重试。"),
            [],
            true
          );
          setStatus(statusEl, "课题已创建，后续资料导入失败，可稍后补充导入。", "info");
        }
      } else {
        setStatus(statusEl, "课题「" + latestTopic.title + "」已创建。", "success");
      }

      createdTopicDraft = hasImportWarning && !topicMissingAfterImport ? latestTopic : null;
      isSubmitting = false;
      syncDrawerDisabled();

      if (typeof opts.onSaved === "function") {
        if (topicMissingAfterImport) {
          opts.onSaved(null, { startLesson: false, importedResult });
        } else {
          opts.onSaved(latestTopic, { startLesson, importedResult });
        }
      }
    }

    async function handleEditSubmit() {
      if (!state.topic || !state.topic.id) {
        setStatus(statusEl, "缺少课题信息，无法保存。", "error");
        return;
      }

      const title = titleInput ? titleInput.value.trim() : "";
      if (!title) {
        setStatus(statusEl, "请填写课题名称。", "error");
        focusSafe(titleInput);
        return;
      }

      // Sync any programmatic edits to stage title inputs
      for (let i = 0; i < stages.length; i += 1) {
        if (stageTitleInputs[i]) {
          stages[i].title = stageTitleInputs[i].value;
        }
      }

      for (let i = 0; i < stages.length; i += 1) {
        if (stages[i].documentIds.length > 0 && !stages[i].title.trim()) {
          setStatus(statusEl, "包含资料的阶段名称不能为空。", "error");
          focusSafe(stageTitleInputs[i]);
          return;
        }
      }

      const goal = goalInput ? goalInput.value.trim() : "";
      const terms = parseTerms(termsInput ? termsInput.value : "");
      const stagesToSend = stages
        .filter((stage) => stage.documentIds.length > 0)
        .map((stage) => ({
          title: stage.title.trim(),
          documentIds: uniqueList(stage.documentIds),
        }));
      const documentIds = uniqueList(stagesToSend.flatMap((stage) => stage.documentIds));
      const currentSet = new Set(documentIds);
      const removeDocumentIds = initialDocumentIds.filter((id) => !currentSet.has(id));

      const patchPayload = {
        title,
        goal,
        terms,
        documentIds,
        stages: stagesToSend,
      };
      if (removeDocumentIds.length > 0) {
        patchPayload.removeDocumentIds = removeDocumentIds;
      }

      isSubmitting = true;
      setStatus(statusEl, "正在保存课题整理…", "pending");
      syncDrawerDisabled();

      try {
        const resData = await requestJson(
          "/api/learn/topics/" + encodeURIComponent(state.topic.id),
          {
            method: "PATCH",
            body: patchPayload,
            fallbackError: "保存课题整理失败，请重试。",
          }
        );

        const updatedTopic =
          extractTopic(resData) || Object.assign({}, state.topic, patchPayload);
        state.topic = updatedTopic;
        initialDocumentIds = uniqueList(updatedTopic.documentIds || documentIds);
        invalidateTopicsCache();
        setStatus(statusEl, "课题整理已保存。", "success");

        isSubmitting = false;
        syncDrawerDisabled();

        if (typeof opts.onSaved === "function") {
          opts.onSaved(updatedTopic, { startLesson: false, importedResult: null });
        }
      } catch (error) {
        setStatus(
          statusEl,
          (error && error.message) || "保存课题整理失败，请重试。",
          "error"
        );
        isSubmitting = false;
        syncDrawerDisabled();
      }
    }

    async function handleDeleteConfirm() {
      if (isSubmitting || isDeleting) return;
      if (!state.topic || !state.topic.id) {
        setStatus(statusEl, "找不到要删除的课题。", "error");
        return;
      }

      const targetTopicId = state.topic.id;
      isDeleting = true;
      setStatus(statusEl, "正在删除课题…", "pending");
      syncDrawerDisabled();

      try {
        await requestJson("/api/learn/topics/" + encodeURIComponent(targetTopicId), {
          method: "DELETE",
          fallbackError: "删除课题失败，请重试。",
        });
        invalidateTopicsCache();
        if (deleteConfirmBox) deleteConfirmBox.hidden = true;
        setStatus(statusEl, "课题已删除。", "success");

        isDeleting = false;
        syncDrawerDisabled();

        if (typeof opts.onDeleted === "function") {
          opts.onDeleted(targetTopicId);
        }
      } catch (error) {
        setStatus(
          statusEl,
          (error && error.message) || "删除课题失败，请重试。",
          "error"
        );
        isDeleting = false;
        syncDrawerDisabled();
      }
    }

    async function handleSubmit() {
      if (isSubmitting || isDeleting) return;
      if (state.mode === "edit") {
        await handleEditSubmit();
      } else {
        await handleCreateSubmit();
      }
    }

    function handleAddStage() {
      if (isSubmitting || isDeleting || !newStageNameInput) return;
      const name = newStageNameInput.value.trim();
      if (!name) {
        setStatus(statusEl, "请先输入新阶段名称。", "error");
        focusSafe(newStageNameInput);
        return;
      }
      setStatus(statusEl, "", "");
      stages.push({ title: name, documentIds: [] });
      addTargetStageIndex = stages.length - 1;
      newStageNameInput.value = "";
      renderEditStages();
      renderAddTargetStageSelect();
      renderEditAddDocsList();
    }

    function renderDrawer() {
      setData(panel, "mode", state.mode);
      clearNode(panel);

      // Reset refs
      pasteLinksInput = null;
      pasteStageInput = null;
      startLessonInput = null;
      importReportEl = null;
      pickedCountEl = null;
      docChecklistEl = null;
      totalDocsCountEl = null;
      newStageNameInput = null;
      addStageBtn = null;
      stagesListEl = null;
      editDocSearchInput = null;
      addTargetStageSelect = null;
      addDocListEl = null;
      deleteRequestBtn = null;
      deleteConfirmBox = null;
      deleteConfirmBtn = null;
      deleteCancelBtn = null;
      stageTitleInputs = [];

      // Header
      const head = el("div", "ts-drawer-head");
      const headCopy = el("div", "ts-drawer-head-copy");
      const eyebrow = el("span", "ts-eyebrow", state.mode === "edit" ? "课题整理" : "新建课题");
      const titleHeading = el(
        "h2",
        "ts-title",
        state.mode === "edit" ? "整理学习课题" : "新建学习课题"
      );
      appendChildren(headCopy, eyebrow, titleHeading);

      closeBtn = el("button", "ts-btn ts-btn-quiet", "关闭");
      closeBtn.type = "button";
      setData(closeBtn, "action", "close");
      closeBtn.addEventListener("click", () => handleClose());
      appendChildren(head, headCopy, closeBtn);

      // Form body
      const form = el("form", "ts-drawer-body");
      form.addEventListener("submit", (event) => {
        if (event && typeof event.preventDefault === "function") event.preventDefault();
        void handleSubmit();
      });

      // Metadata section
      const metaSection = el("div", "ts-meta-section");

      const titleField = el("div", "ts-field");
      const titleId = nextId("ts-topic-title");
      const titleLabel = el("label", "ts-field-label", "课题名称");
      titleLabel.setAttribute("for", titleId);
      titleInput = el("input", "ts-input");
      titleInput.type = "text";
      titleInput.id = titleId;
      titleInput.required = true;
      setData(titleInput, "field", "topic-title");
      titleInput.placeholder = "例如：Transformer 架构与演进";
      titleInput.value =
        state.mode === "edit" && state.topic && typeof state.topic.title === "string"
          ? state.topic.title
          : "";
      appendChildren(titleField, titleLabel, titleInput);

      const goalField = el("div", "ts-field");
      const goalId = nextId("ts-topic-goal");
      const goalLabel = el("label", "ts-field-label", "学习目标（可选）");
      goalLabel.setAttribute("for", goalId);
      goalInput = el("textarea", "ts-textarea");
      goalInput.id = goalId;
      goalInput.rows = 2;
      setData(goalInput, "field", "topic-goal");
      goalInput.placeholder = "希望通过这个课题理解或产出的核心内容";
      goalInput.value =
        state.mode === "edit" && state.topic && typeof state.topic.goal === "string"
          ? state.topic.goal
          : "";
      appendChildren(goalField, goalLabel, goalInput);

      const termsField = el("div", "ts-field");
      const termsId = nextId("ts-topic-terms");
      const termsLabel = el("label", "ts-field-label", "关键词（逗号 / 顿号分隔，可选）");
      termsLabel.setAttribute("for", termsId);
      termsInput = el("input", "ts-input");
      termsInput.type = "text";
      termsInput.id = termsId;
      setData(termsInput, "field", "topic-terms");
      termsInput.placeholder = "例如：Attention, KV Cache, FlashAttention";
      termsInput.value =
        state.mode === "edit" && state.topic && Array.isArray(state.topic.terms)
          ? state.topic.terms.join("，")
          : "";
      appendChildren(termsField, termsLabel, termsInput);

      appendChildren(metaSection, titleField, goalField, termsField);
      appendChildren(form, metaSection);

      if (state.mode === "create") {
        // Source 1: Paste papers / links
        const pasteBlock = el("div", "ts-source-block");
        setData(pasteBlock, "source", "paste");
        appendChildren(
          pasteBlock,
          el("h3", "ts-section-title", "直接粘贴论文 / 链接"),
          el(
            "p",
            "ts-guide",
            "支持每行粘贴 arXiv ID、PDF 地址或网页链接，创建课题后会自动识别并导入。"
          )
        );

        pasteLinksInput = el("textarea", "ts-textarea");
        pasteLinksInput.rows = 4;
        setData(pasteLinksInput, "field", "paste-links");
        pasteLinksInput.placeholder = "1706.03762\nhttps://arxiv.org/abs/2303.08774";
        pasteLinksInput.addEventListener("input", () => {
          syncCreateSubmitLabel();
        });

        const pasteStageField = el("div", "ts-field");
        const pasteStageId = nextId("ts-paste-stage");
        const pasteStageLabel = el("label", "ts-field-label", "初始阶段名称（可选）");
        pasteStageLabel.setAttribute("for", pasteStageId);
        pasteStageInput = el("input", "ts-input");
        pasteStageInput.type = "text";
        pasteStageInput.id = pasteStageId;
        setData(pasteStageInput, "field", "paste-stage");
        pasteStageInput.placeholder = "例如：奠基论文 / 入门必读";
        appendChildren(pasteStageField, pasteStageLabel, pasteStageInput);

        appendChildren(pasteBlock, pasteLinksInput, pasteStageField);

        // Source 2: Existing library docs
        const libraryBlock = el("div", "ts-source-block");
        setData(libraryBlock, "source", "library");

        const libHead = el("div", "ts-section-head");
        const libTitle = el("h3", "ts-section-title", "从书架勾选已有资料");
        pickedCountEl = el("span", "ts-count", "已选 0 篇");
        setData(pickedCountEl, "role", "picked-count");
        appendChildren(libHead, libTitle, pickedCountEl);

        const docSearchInput = el("input", "ts-input");
        docSearchInput.type = "search";
        setData(docSearchInput, "field", "doc-search");
        docSearchInput.placeholder = "按标题或来源筛选书架资料…";
        docSearchInput.value = createSearchQuery;
        docSearchInput.addEventListener("input", () => {
          createSearchQuery = docSearchInput.value;
          renderCreateDocChecklist();
        });

        docChecklistEl = el("div", "ts-doc-checklist");
        setData(docChecklistEl, "role", "doc-checklist");

        appendChildren(libraryBlock, libHead, docSearchInput, docChecklistEl);

        // Import feedback report
        importReportEl = el("div", "ts-drawer-import-report");
        setData(importReportEl, "role", "import-report");
        importReportEl.hidden = true;

        // Status
        statusEl = el("p", "ts-status");
        setData(statusEl, "role", "drawer-status");
        statusEl.setAttribute("role", "status");
        statusEl.setAttribute("aria-live", "polite");
        statusEl.hidden = true;

        // Footer
        const footer = el("div", "ts-drawer-footer");
        const startLabel = el("label", "ts-check-label");
        startLessonInput = el("input", "ts-checkbox");
        startLessonInput.type = "checkbox";
        setData(startLessonInput, "field", "start-lesson");
        const startSpan = el("span", "", "创建后直接开始课题学习");
        appendChildren(startLabel, startLessonInput, startSpan);

        const actions = el("div", "ts-drawer-actions");
        cancelBtn = el("button", "ts-btn ts-btn-quiet", "取消");
        cancelBtn.type = "button";
        setData(cancelBtn, "action", "cancel");
        cancelBtn.addEventListener("click", () => handleClose());

        submitBtn = el("button", "ts-btn ts-btn-primary", "创建课题");
        submitBtn.type = "submit";
        setData(submitBtn, "action", "submit");
        submitBtn.addEventListener("click", (event) => {
          if (event && typeof event.preventDefault === "function") event.preventDefault();
          void handleSubmit();
        });

        appendChildren(actions, cancelBtn, submitBtn);
        appendChildren(footer, startLabel, actions);

        appendChildren(form, pasteBlock, libraryBlock, importReportEl, statusEl, footer);
        renderCreateDocChecklist();
      } else {
        initEditModel();

        // Stages section
        const stagesSection = el("div", "ts-stages-section");
        const stagesHead = el("div", "ts-section-head");
        const stagesTitle = el("h3", "ts-section-title", "阶段与资料编排");
        totalDocsCountEl = el("span", "ts-count", "共 0 篇资料");
        setData(totalDocsCountEl, "role", "total-docs-count");
        appendChildren(stagesHead, stagesTitle, totalDocsCountEl);

        const addStageRow = el("div", "ts-add-stage-row");
        newStageNameInput = el("input", "ts-input");
        newStageNameInput.type = "text";
        setData(newStageNameInput, "field", "new-stage-name");
        newStageNameInput.placeholder = "新阶段名称，如：核心方法 / 进阶延伸";
        newStageNameInput.addEventListener("keydown", (event) => {
          if (event && event.key === "Enter") {
            if (typeof event.preventDefault === "function") event.preventDefault();
            handleAddStage();
          }
        });

        addStageBtn = el("button", "ts-btn ts-btn-quiet", "新增阶段");
        addStageBtn.type = "button";
        setData(addStageBtn, "action", "add-stage");
        addStageBtn.addEventListener("click", () => handleAddStage());
        appendChildren(addStageRow, newStageNameInput, addStageBtn);

        stagesListEl = el("div", "ts-stages-list");
        setData(stagesListEl, "role", "stages-list");

        appendChildren(stagesSection, stagesHead, addStageRow, stagesListEl);

        // Add more existing docs box
        const addDocsBox = el("div", "ts-add-docs-box");
        const addDocsHead = el("div", "ts-section-head");
        appendChildren(addDocsHead, el("h3", "ts-section-title", "从书架添加资料"));

        const addDocsToolbar = el("div", "ts-add-docs-toolbar");
        editDocSearchInput = el("input", "ts-input");
        editDocSearchInput.type = "search";
        setData(editDocSearchInput, "field", "edit-doc-search");
        editDocSearchInput.placeholder = "搜索书架中尚未加入的资料…";
        editDocSearchInput.value = editSearchQuery;
        editDocSearchInput.addEventListener("input", () => {
          editSearchQuery = editDocSearchInput.value;
          renderEditAddDocsList();
        });

        addTargetStageSelect = el("select", "ts-select");
        setData(addTargetStageSelect, "role", "add-target-stage");
        addTargetStageSelect.setAttribute("aria-label", "加入目标阶段");
        addTargetStageSelect.addEventListener("change", () => {
          const parsed = Number(addTargetStageSelect.value);
          if (Number.isInteger(parsed) && parsed >= 0) {
            addTargetStageIndex = parsed;
          }
        });
        appendChildren(addDocsToolbar, editDocSearchInput, addTargetStageSelect);

        addDocListEl = el("div", "ts-doc-add-list");
        setData(addDocListEl, "role", "add-doc-list");

        appendChildren(addDocsBox, addDocsHead, addDocsToolbar, addDocListEl);

        // Status
        statusEl = el("p", "ts-status");
        setData(statusEl, "role", "drawer-status");
        statusEl.setAttribute("role", "status");
        statusEl.setAttribute("aria-live", "polite");
        statusEl.hidden = true;

        // Footer
        const footer = el("div", "ts-drawer-footer");
        const dangerZone = el("div", "ts-danger-zone");
        if (state.topic && state.topic.hubManaged) {
          deleteRequestBtn = null;
          deleteConfirmBox = null;
          deleteConfirmBtn = null;
          deleteCancelBtn = null;
          const hubHint = el(
            "span",
            "ts-hint",
            "此课题同步自 Obsidian「学习课题」标签，如需移除请在 Obsidian 中取消该标签。"
          );
          appendChildren(dangerZone, hubHint);
        } else {
          deleteRequestBtn = el("button", "ts-btn ts-btn-danger-quiet", "删除课题");
          deleteRequestBtn.type = "button";
          setData(deleteRequestBtn, "action", "delete-request");

          deleteConfirmBox = el("div", "ts-delete-confirm");
          setData(deleteConfirmBox, "role", "delete-confirm");
          deleteConfirmBox.hidden = true;

          const confirmText = el(
            "span",
            "ts-delete-confirm-text",
            "确认删除该课题？书架中的原始资料不会被删除。"
          );
          deleteConfirmBtn = el("button", "ts-btn ts-btn-danger ts-btn-sm", "确认删除");
          deleteConfirmBtn.type = "button";
          setData(deleteConfirmBtn, "action", "delete-confirm");
          deleteCancelBtn = el("button", "ts-btn ts-btn-quiet ts-btn-sm", "取消");
          deleteCancelBtn.type = "button";
          setData(deleteCancelBtn, "action", "delete-cancel");

          deleteRequestBtn.addEventListener("click", () => {
            if (isSubmitting || isDeleting) return;
            deleteConfirmBox.hidden = false;
            focusSafe(deleteConfirmBtn);
          });
          deleteCancelBtn.addEventListener("click", () => {
            if (isDeleting) return;
            deleteConfirmBox.hidden = true;
            focusSafe(deleteRequestBtn);
          });
          deleteConfirmBtn.addEventListener("click", () => {
            void handleDeleteConfirm();
          });

          appendChildren(deleteConfirmBox, confirmText, deleteConfirmBtn, deleteCancelBtn);
          appendChildren(dangerZone, deleteRequestBtn, deleteConfirmBox);
        }

        const actions = el("div", "ts-drawer-actions");
        cancelBtn = el("button", "ts-btn ts-btn-quiet", "取消");
        cancelBtn.type = "button";
        setData(cancelBtn, "action", "cancel");
        cancelBtn.addEventListener("click", () => handleClose());

        submitBtn = el("button", "ts-btn ts-btn-primary", "保存课题整理");
        submitBtn.type = "submit";
        setData(submitBtn, "action", "submit");
        submitBtn.addEventListener("click", (event) => {
          if (event && typeof event.preventDefault === "function") event.preventDefault();
          void handleSubmit();
        });

        appendChildren(actions, cancelBtn, submitBtn);
        appendChildren(footer, dangerZone, actions);

        appendChildren(form, stagesSection, addDocsBox, statusEl, footer);
        renderEditStages();
        renderAddTargetStageSelect();
        renderEditAddDocsList();
      }

      appendChildren(panel, head, form);
      syncDrawerDisabled();
    }

    function focus() {
      focusSafe(titleInput);
    }

    function update(next) {
      const cfg = next || {};
      if (cfg.mode !== undefined) {
        state.mode = cfg.mode === "edit" ? "edit" : "create";
      }
      if (cfg.topic !== undefined) {
        state.topic = cfg.topic || null;
      }
      if (cfg.documents !== undefined) {
        state.documents = normalizeDocuments(cfg.documents);
      }
      isSubmitting = false;
      isDeleting = false;
      createdTopicDraft = null;
      pickedDocIds = new Set();
      createSearchQuery = "";
      editSearchQuery = "";
      renderDrawer();
    }

    renderDrawer();

    return {
      panel,
      focus,
      update,
    };
  }

  return { createBatchImportPanel, createTopicDrawer };
})();
