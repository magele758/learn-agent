"use strict";

window.LearnDiscovery = (() => {
  const endpoint = "/api/learn/discoveries";
  function sourceHref(source) {
    try {
      const url = new URL(source.url, location.origin);
      if (url.origin === location.origin && (url.pathname === "/" || url.pathname === "/learn"))
        return url.pathname + url.search + url.hash;
    } catch {}
    return null;
  }

  function detail(record) {
    const host = element("article", "discovery-detail");
    host.append(element("span", "discovery-status " + record.status,
      record.status === "confirmed" ? "我已确认的联系" : "AI 提出的假说"), h("h2", record.title));
    const labels = [["共同机制", "principle"], ["迁移场景", "transfer"], ["失效条件", "limit"], ["验证方法", "experiment"]];
    for (const [label, key] of labels) {
      const row = element("section", "discovery-field field-" + key);
      row.append(h("h3", label), renderMarkdownBlock(record[key], { compact: true, idPrefix: "disc-h-" }).node);
      host.append(row);
    }
    const sources = element("section", "discovery-sources");
    sources.append(h("h3", "原文依据"));
    for (const source of record.sources || []) {
      const row = element("figure", "discovery-source");
      const caption = h("figcaption");
      const href = sourceHref(source);
      caption.append(h("small", {chapter:"章节",claim:"命题",annotation:"批注",clip:"网页摘录"}[source.kind] || "资料"),
        href ? link(source.title + " ↗", href) : h("span", source.title));
      const quoteText = source.kind === "clip" ? markdownSnippet(source.quote, 380) : source.quote;
      row.append(caption, h("blockquote", quoteText));
      sources.append(row);
    }
    host.append(sources);
    return host;
  }

  function mount(host, initial, options) {
    let records = initial || [];
    let activeId = options.initialId || records[0]?.id;
    let busy = false;
    const write = element("form", "discovery-form");
    const scope = h("select");
    scope.id = "discovery-scope";
    const scopeTitle = h("label", "从哪里出发");
    scopeTitle.htmlFor = scope.id;
    scope.append(new Option("全部学习资料", ""));
    const chapterOptions = new Map();
    for (const doc of options.documents) {
      if (!doc.chapters?.length) continue;
      const group = h("optgroup");
      group.label = doc.title;
      for (const ch of doc.chapters) {
        const value = "chapter:" + doc.id + ":" + ch.page;
        group.append(new Option(ch.title, value));
        chapterOptions.set(value, { doc, ch });
      }
      scope.append(group);
    }
    const clips = new Map();
    if (options.clips.length) {
      const group = h("optgroup");
      group.label = "网页摘录";
      for (const clip of options.clips) {
        clips.set("clip:" + clip.id, clip.id);
        group.append(new Option(clip.title, "clip:" + clip.id));
      }
      scope.append(group);
    }
    const from = element("div", "discovery-control");
    from.append(scopeTitle, scope);
    const goal = h("input");
    goal.id = "discovery-question";
    goal.type = "text";
    goal.maxLength = 500;
    goal.placeholder = "例如，怎样把自动化测试的思路用到智能体评估？";
    const goalTitle = h("label", "想探索的问题（可选）");
    goalTitle.htmlFor = goal.id;
    const ask = element("div", "discovery-control");
    ask.append(goalTitle, goal);
    const generate = h("button", "寻找新联系");
    generate.type = "submit";
    write.append(from, ask, generate);
    write.append(element("p", "discovery-data-note", "AI 从已导入的章节、网页摘录、批注原句和已保存的命题中寻找联系。可迁移的机制与验证方法是待检验的推断。"));
    const local = element("details", "discovery-notes");
    const notesSummary = h("summary");
    const noteRows = h("div");
    local.append(notesSummary, noteRows);
    write.append(local);
    const status = element("p", "discovery-feedback");
    status.setAttribute("role", "status");
    const layout = element("div", "discovery-layout");
    const nav = element("nav", "discovery-library");
    nav.setAttribute("aria-label", "已发现的联系");
    const article = element("section", "discovery-article");
    layout.append(nav, article);
    host.append(write, status, layout);
    let selectedScope = null;
    function context(value) {
      if (value !== selectedScope) {
        scope.value = chapterOptions.has(value) || clips.has(value) ? value : "";
        selectedScope = value;
      }
      updateNotes();
    }
    function updateNotes() {
      const chapter = chapterOptions.get(scope.value);
      const vault = options.vault();
      const matched = chapter && vault.vault ? window.ChapterNotes.match(vault.notes, chapter.ch, chapter.doc.title) : [];
      local.hidden = !matched.length;
      noteRows.replaceChildren();
      if (!matched.length) return;
      notesSummary.textContent = "可对照的 Obsidian 笔记 · " + matched.length;
      for (const {note,reason} of matched) {
        const row = element("div", "discovery-local-note");
        row.append(link(note.title, window.ObsidianNotes.openHref(vault.vault, note.path)), h("small", reason));
        noteRows.append(row);
      }
      noteRows.append(element("p", "muted", "这些推荐由浏览器匹配，生成假说使用应用内的学习资料。"));
    }
    scope.addEventListener("change", updateNotes);
    async function post(url, body) {
      const response = await readJson(await fetch(url, {
        method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify(body),
      }));
      if (!response.ok) throw new Error(response.payload?.error || "请求失败，请重试。");
      return response.payload;
    }
    function sync(rows) {
      const merged = new Map(rows.map(r => [r.id, r]));
      for (const r of records) if (!merged.has(r.id)) merged.set(r.id, r);
      records = [...merged.values()];
      options.onChange(records);
    }
    function select(id, scroll = false) {
      activeId = id;
      if (host.isConnected && !host.hidden) {
        const url = new URL(location.href);
        url.searchParams.set("discovery", id);
        history.replaceState(null, "", url);
      }
      render();
      if (scroll && matchMedia("(max-width: 780px)").matches) article.scrollIntoView({block: "start"});
    }
    function render() {
      article.replaceChildren();
      nav.replaceChildren(h("h3", "已发现的联系 · " + records.length));
      for (const row of records) {
        const pick = button("", () => select(row.id, true), true);
        pick.setAttribute("aria-current", row.id === activeId ? "true" : "false");
        pick.append(h("small", row.status === "confirmed" ? "我已确认" : "待验证"), h("strong", row.title));
        nav.append(pick);
      }
      const record = records.find(r => r.id === activeId) || records[0];
      if (!record) {
        article.append(emptyState("network", "还没有发现记录", "选择一章或输入一个问题，从两份资料的原文中寻找可以检验的联系。"));
        return;
      }
      article.append(detail(record));
      if (record.status === "confirmed") {
        article.append(button("在关系画布上查看", () => options.openMap(record), true));
        const undo = button("撤回确认", async () => {
          undo.disabled = true;
          try {
            const {discovery} = await post(endpoint + "/" + encodeURIComponent(record.id) + "/unconfirm", {});
            sync([discovery]);
            status.textContent = "已恢复为待验证的假说。";
            render();
          } catch (err) { status.textContent = err.message; undo.disabled = false; }
        }, true);
        article.append(undo);
        return;
      }
      const confirm = button("确认这条联系并加入图谱", async () => {
        confirm.disabled = true;
        try {
          const {discovery} = await post(endpoint + "/" + encodeURIComponent(record.id) + "/confirm", {});
          sync([discovery]);
          status.textContent = "已加入图谱，并保留了原文依据。";
          render();
        } catch (err) {
          status.textContent = err.message;
          confirm.disabled = false;
        }
      });
      article.append(confirm);
    }
    write.addEventListener("submit", async event => {
      event.preventDefault();
      if (busy) return;
      const origin = chapterOptions.get(scope.value);
      const payload = origin ? {documentId:origin.doc.id, page:origin.ch.page} : {};
      if (clips.has(scope.value)) payload.clipId = clips.get(scope.value);
      if (goal.value.trim()) payload.question = goal.value.trim();
      busy = true;
      generate.disabled = true;
      generate.textContent = "正在寻找联系…";
      status.textContent = "正在比较学习资料并核对引用的原句。";
      try {
        const result = await post(endpoint, payload);
        const found = result.discoveries || [];
        sync(found);
        status.textContent = found.length ? "已生成 " + found.length + " 条待验证的联系。" : "本次没有找到证据充分的新联系。";
        if (found.length) select(found[0].id);
        else render();
      } catch (err) {
        status.textContent = err.message;
      } finally {
        busy = false;
        generate.disabled = false;
        generate.textContent = "寻找新联系";
      }
    });
    render();
    return { context, updateNotes, select };
  }
  return { sourceHref, detail, mount };
})();
