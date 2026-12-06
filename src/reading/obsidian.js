"use strict";

window.ObsidianNotes = (function () {
  const empty = () => ({ vault: "", notes: [], bindings: {} });
  let memory = empty();
  let volatile = false;
  let database;
  let writes = Promise.resolve();

  function openDatabase() {
    if (!database)
      database = new Promise((resolve, reject) => {
        const open = indexedDB.open("learn-agent-obsidian", 1);
        open.onupgradeneeded = () => open.result.createObjectStore("catalog");
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
    return database;
  }
  async function loadLocal() {
    if (volatile) return memory;
    try {
      const db = await openDatabase();
      const value = await new Promise((resolve, reject) => {
        const read = db.transaction("catalog").objectStore("catalog").get("active");
        read.onsuccess = () => resolve(read.result);
        read.onerror = () => reject(read.error);
      });
      memory = value || empty();
    } catch {
      volatile = true;
    }
    return memory;
  }
  // Keep the synced index in memory. Only the user's explicit bindings belong in IndexedDB.
  let synced = null, revisionTag = "", syncRequest, checkedAt = 0, observing = false;
  const refreshInterval = 15000;
  function remoteNote(raw) {
    const keywords = [...new Set([raw.title, stem(raw.path), ...raw.aliases, ...raw.tags, ...raw.headings])];
    return { ...raw, keywords };
  }
  const scopeSignal = "learn-agent-obsidian-scope-updated";
  let scopeVersion = null, policy = null, generation = 0;
  let blocked = false, denied = false, pairedVault = "";
  const pairedKey = "learn-agent-obsidian-paired-vault";
  try { pairedVault = localStorage.getItem(pairedKey) || ""; } catch {}
  function noteAllowed(path, ruleSet = policy) {
    if (!ruleSet) return true;
    path = path.normalize("NFC");
    let slash = path.lastIndexOf("/");
    if (slash < 0) return ruleSet.rootIncluded;
    while (slash >= 0) {
      const folder = path.slice(0, slash);
      if (ruleSet.rules.has(folder)) return ruleSet.rules.get(folder);
      slash = folder.lastIndexOf("/");
    }
    return ruleSet.defaultIncluded;
  }
  function filterBindings(bindings, scope) {
    return Object.fromEntries(Object.entries(bindings || {}).flatMap(([key, paths]) => {
      const keep = paths.filter(path => noteAllowed(path, scope));
      return keep.length ? [[key, keep]] : [];
    }));
  }
  function filterNotes(notes, scope) {
    return notes.filter(note => noteAllowed(note.path, scope)).map(note => ({
      ...note, links: note.links.filter(path => noteAllowed(path, scope)),
    }));
  }
  async function applyScope(data) {
    const next = { vault: data.vault, defaultIncluded: data.defaultIncluded, rootIncluded: data.rootIncluded,
      rules: new Map(data.rules.map(row => [row.path.normalize("NFC"), row.included])) };
    policy = next;
    scopeVersion = data.revision;
    if (next.rootIncluded && next.defaultIncluded && !next.rules.size) return;
    if (synced?.vault === next.vault) synced = { ...synced, notes: filterNotes(synced.notes, next) };
    await update(old => {
      const value = { ...old };
      if (old.vault === next.vault) {
        value.notes = filterNotes(old.notes, next);
        value.bindings = filterBindings(old.bindings, next);
      }
      if (old.syncBindings && Object.hasOwn(old.syncBindings, next.vault)) {
        value.syncBindings = { ...old.syncBindings, [next.vault]: filterBindings(old.syncBindings[next.vault], next) };
      }
      return value;
    });
    try {
      const key = "learn-agent-map-positions-v1";
      const positions = JSON.parse(localStorage.getItem(key) || "{}");
      let changed = false;
      for (const id of Object.keys(positions)) {
        const name = id.replace(/^topic\/[^/]+\//, "");
        for (const prefix of [next.vault + "/note:", "topicNote:" + next.vault + "/"]) {
          if (name.startsWith(prefix) && !noteAllowed(name.slice(prefix.length), next)) {
            delete positions[id]; changed = true;
          }
        }
      }
      if (changed) localStorage.setItem(key, JSON.stringify(positions));
    } catch {}
  }
  function scopeChanged() {
    window.dispatchEvent(new Event("obsidian-scope-changed"));
    if (document.body.dataset.tab !== "knowledge" && !document.querySelector(".clip-reader")) return;
    // Topic membership, link evidence and graph positions all depend on the scope.
    // Discard these views together, including already rendered search results.
    document.querySelector("main")?.replaceChildren();
    const dialog = document.querySelector(".obsidian-folder-dialog[open]");
    if (dialog) dialog.addEventListener("close", () => location.reload(), { once: true });
    else location.reload();
  }
  function invalidate() {
    generation++;
    synced = null;
    checkedAt = 0;
    revisionTag = "";
    blocked = true;
  }
  async function saved(data) {
    // Drop in-flight snapshots before persisting the new policy to all open same-origin tabs.
    invalidate();
    await applyScope(data);
    try { localStorage.setItem(scopeSignal, JSON.stringify([data.vault, data.revision])); } catch {}
    try { sessionStorage.setItem(scopeSignal, "已保存同步范围。服务器当前保留 " + data.noteCount.toLocaleString("zh-CN") + " 篇笔记。"); } catch {}
    const url = new URL(location.href);
    if (url.searchParams.get("settings") === "obsidian-folders") {
      url.searchParams.delete("settings");
      history.replaceState(null, "", url);
    }
    scopeChanged();
  }
  window.addEventListener("storage", event => {
    if (event.key !== scopeSignal) return;
    invalidate();
    scopeVersion = null;
    policy = null;
    scopeChanged();
    void (async () => { await syncRequest; await refreshRemote(); })();
  });
  function refreshRemote() {
    if (syncRequest) return syncRequest;
    const epoch = generation;
    syncRequest = (async () => {
      const previous = synced?.revision, previousScope = scopeVersion;
      try {
        const response = await fetch("/api/learn/obsidian", {
          cache: "no-store",
          headers: revisionTag ? { "If-None-Match": revisionTag } : {},
          signal: AbortSignal.timeout(45000),
        });
        if (epoch !== generation) return;
        if ([403, 404].includes(response.status)) {
          if (response.status === 403 && !denied && synced) scopeChanged();
          denied = response.status === 403;
          synced = null;
          revisionTag = "";
          return;
        }
        if (!response.ok && response.status !== 304) return;
        const scope = response.headers.get("X-Obsidian-Scope");
        if (scope && scope !== scopeVersion) {
          if (scope === "0") { policy = null; scopeVersion = scope; }
          else {
            blocked = true;
            const request = await fetch("/api/learn/obsidian/scope", { cache: "no-store", signal: AbortSignal.timeout(20000) });
            if (!request.ok) throw Error("同步范围暂时无法读取。");
            const data = await request.json();
            if (epoch !== generation) return;
            await applyScope(data);
          }
        }
        if (epoch !== generation) return;
        blocked = false;
        denied = false;
        if (response.status === 304) return;
        const tag = response.headers.get("etag") || "";
        if (tag && tag === revisionTag) return;
        const data = await response.json();
        if (epoch !== generation) return;
        const notes = policy?.vault === data.vault ? filterNotes(data.notes, policy) : data.notes;
        synced = data.vault ? { ...data, synced: true, notes: notes.map(remoteNote) } : null;
        if (synced && pairedVault !== synced.vault) {
          pairedVault = synced.vault;
          try { localStorage.setItem(pairedKey, pairedVault); } catch {}
        }
        revisionTag = tag;
      } catch {
        if (blocked && epoch === generation) { synced = null; revisionTag = ""; }
      } finally {
        if (epoch === generation) {
          checkedAt = Date.now();
          if (previousScope !== null && (previousScope !== scopeVersion || blocked)) scopeChanged();
          if (previous !== synced?.revision) window.dispatchEvent(new Event("obsidian-updated"));
        }
        syncRequest = null;
      }
    })();
    return syncRequest;
  }
  function observeRemote() {
    if (observing) return;
    observing = true;
    const poll = () => {
      if (!document.hidden && Date.now() - checkedAt >= refreshInterval) void refreshRemote();
    };
    setInterval(poll, refreshInterval);
    window.addEventListener("focus", poll);
    document.addEventListener("visibilitychange", poll);
  }
  function bindingsFor(local, vault) {
    return local.syncBindings && Object.hasOwn(local.syncBindings, vault)
      ? local.syncBindings[vault] : local.vault === vault ? local.bindings : {};
  }
  async function load() {
    observeRemote();
    if (Date.now() - checkedAt >= refreshInterval) await refreshRemote();
    if (blocked) return empty();
    const local = await loadLocal();
    if (denied && (local.vault === pairedVault || Object.hasOwn(local.syncBindings || {}, local.vault))) return empty();
    if (!synced || (local.preferLocal && local.vault && local.vault !== synced.vault)) return local;
    const bindings = bindingsFor(local, synced.vault);
    return { ...synced, bindings: policy?.vault === synced.vault ? filterBindings(bindings, policy) : bindings };
  }
  function update(change) {
    const run = async () => {
      if (volatile) {
        memory = change(memory);
        return;
      }
      let next;
      try {
        const db = await openDatabase();
        await new Promise((resolve, reject) => {
          const tx = db.transaction("catalog", "readwrite");
          const catalog = tx.objectStore("catalog");
          const read = catalog.get("active");
          read.onsuccess = () => {
            next = change(read.result || empty());
            catalog.put(next, "active");
          };
          tx.oncomplete = resolve;
          tx.onabort = () => reject(tx.error);
          tx.onerror = () => reject(tx.error);
        });
        memory = next;
      } catch {
        volatile = true;
        memory = next || change(memory);
      }
    };
    writes = writes.then(run, run);
    return writes;
  }

  const { normalize, stem, noteMetadata, resolveLinks, stopwords, terms } = globalThis.ObsidianMetadata;
  async function scanFiles(files, vault, progress) {
    const documents = [];
    const paths = new Set();
    for (const file of files) {
      const relative = file.webkitRelativePath;
      const path = relative ? relative.slice(relative.indexOf("/") + 1) : file.name;
      if (!path.toLowerCase().endsWith(".md") || path.split("/").some((part) => part.startsWith(".")))
        continue;
      if (policy?.vault === vault && !noteAllowed(path)) continue;
      if (paths.has(path)) throw new Error("所选文件中有重名笔记，请选择库目录以保留子目录路径。");
      paths.add(path);
      documents.push({ path, file });
    }
    if (!documents.length) throw new Error("所选目录中没有 Markdown 笔记。");
    const notes = [];
    for (const [index, doc] of documents.entries()) {
      const markdown = await doc.file.text();
      notes.push(noteMetadata(doc.path, markdown));
      if (index % 25 === 0) progress("正在读取笔记 " + (index + 1) + " / " + documents.length + "…");
    }
    resolveLinks(notes);
    notes.sort((a, b) => a.path.localeCompare(b.path));
    await update((old) => ({ ...old, vault, notes, preferLocal: Boolean(synced && vault !== synced.vault),
      bindings: old.vault === vault ? old.bindings : {} }));
  }
  function openHref(vault, path) {
    return "obsidian://open?vault=" + encodeURIComponent(vault) + "&file=" + encodeURIComponent(path);
  }
  function el(tag, text, cls) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  }
  function action(text, fn) {
    const button = el("button", text, "quiet");
    button.type = "button";
    button.addEventListener("click", fn);
    return button;
  }

  function mountControls(parent, onChange) {
    const host = el("section", undefined, "obsidian-controls");
    host.setAttribute("aria-label", "Obsidian 笔记库");
    parent.append(host);
    let autoOpened = false;
    async function render() {
      const state = await load();
      const status = el("p", undefined, "obsidian-status");
      status.setAttribute("role", "status");
      const name = el("strong", state.vault ? state.vault : "Obsidian 笔记库");
      const about = el(
        "span",
        state.vault ? state.notes.length.toLocaleString("zh-CN") + " 篇笔记 · " +
          (state.synced ? "从 Mac 自动同步" : "本机索引") : "选择本机笔记库，将已有笔记与命题关联。",
      );
      const description = el("div", undefined, "obsidian-description");
      description.append(name, about);
      if (state.synced && state.syncedAt) {
        description.append(el("span", "索引更新于 " + new Date(state.syncedAt).toLocaleString("zh-CN")));
      }
      if (state.synced) description.append(el("span", "正文和附件保存在 Mac，笔记索引自动更新。"));
      const options = el("div", undefined, "obsidian-buttons");
      const picker = el("input");
      picker.type = "file";
      picker.multiple = true;
      picker.hidden = true;
      const folderSupported = "webkitdirectory" in picker;
      if (folderSupported) picker.webkitdirectory = true;
      else picker.accept = ".md,text/markdown";
      const vaultField = el("input");
      vaultField.type = "text";
      vaultField.value = state.vault;
      vaultField.placeholder = "Obsidian 库名称";
      vaultField.setAttribute("aria-label", "Obsidian 库名称");
      const choose = action(state.synced ? "选择其他本地库" : state.vault ? "刷新笔记索引" : "连接 Obsidian", () => {
        if (!folderSupported && !vaultField.value.trim()) {
          vaultField.focus();
          status.textContent = "请输入这些笔记所在的库名称。";
          return;
        }
        picker.click();
      });
      if (!folderSupported) options.append(vaultField);
      options.append(choose, picker);
      if (state.vault && !state.synced) {
        const forget = action(synced ? "切回 " + synced.vault : "断开", async () => {
          if (!window.confirm("断开这个笔记库并清除本浏览器中的索引与关联？")) return;
          await update((old) => (old.vault === state.vault ? { ...old, ...empty() } : old));
          await render();
          onChange();
        });
        options.append(forget);
      }
      picker.addEventListener("change", async () => {
        const files = Array.from(picker.files);
        picker.value = "";
        if (!files.length) return;
        const vault = files[0].webkitRelativePath?.split("/")[0] || vaultField.value.trim();
        if (
          state.vault &&
          vault !== state.vault &&
          !state.synced && Object.keys(state.bindings).length &&
          !window.confirm("切换到「" + vault + "」并清除原笔记库在本浏览器中的关联？")
        )
          return;
        options.querySelectorAll("button").forEach((button) => {
          button.disabled = true;
        });
        try {
          await scanFiles(files, vault, (text) => {
            status.textContent = text;
          });
          await render();
          onChange();
        } catch (error) {
          status.textContent = error.message || "笔记读取失败，请重新选择。";
          options.querySelectorAll("button").forEach((button) => {
            button.disabled = false;
          });
        }
      });
      if (volatile) status.textContent = state.synced ? "当前浏览器无法保存手动关联。" : "当前浏览器无法保存索引，关闭页面后需要重新连接。";
      if (synced && window.ObsidianFolders) {
        const control = action("选择同步目录", () => window.ObsidianFolders.open(synced, saved, control));
        description.append(control);
        if (!state.synced) control.textContent = synced.vault + " · 选择同步目录";
        if (new URLSearchParams(location.search).get("settings") === "obsidian-folders" && !autoOpened) {
          autoOpened = true;
          host.closest("details").open = true;
          void window.ObsidianFolders.open(synced, saved, control);
        }
      }
      if (state.synced) {
        const more = el("details");
        more.append(el("summary", "其他笔记库"), options);
        host.replaceChildren(description, more, status);
      } else {
        host.replaceChildren(description, options, status);
        if (!synced && !autoOpened && new URLSearchParams(location.search).get("settings") === "obsidian-folders") {
          autoOpened = true;
          const menu = host.closest("details");
          if (menu) menu.open = true;
        }
      }
    }
    function onSnapshot() {
      if (host.isConnected) void render();
      else window.removeEventListener("obsidian-updated", onSnapshot);
    }
    window.addEventListener("obsidian-updated", onSnapshot);
    render();
    return host;
  }
  function suggestions(notes, text) {
    const tokens = new Set(terms(text));
    const whole = normalize(text);
    return notes
      .map((note) => {
        const keys = note.keywords.map(normalize);
        let score = keys.some((key) => key.length > 1 && !stopwords.has(key) && whole.includes(key)) ? 3 : 0;
        note.tokens ??= terms(keys.join(" "));
        for (const word of note.tokens) if (tokens.has(word)) score++;
        return { note, score };
      })
      .filter((row) => row.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 4)
      .map((row) => row.note);
  }

  function renderClaim(parent, claim, state, onChange) {
    if (!state.vault) return;
    const host = el("section", undefined, "obsidian-claim");
    host.append(el("h3", "关联 Obsidian 笔记"));
    const controls = el("div");
    const search = el("input");
    search.type = "search";
    search.placeholder = "搜索标题、路径或标签";
    search.setAttribute("aria-label", "搜索要关联的 Obsidian 笔记");
    const list = el("div", undefined, "obsidian-options");
    controls.append(search, list);
    const bound = new Set(Object.hasOwn(state.bindings, claim.id) ? state.bindings[claim.id] : []);
    async function bind(path, add) {
      await update((old) => {
        const active = state.synced ? synced : old;
        if (active?.vault !== state.vault || (add && !active.notes.some((note) => note.path === path))) return old;
        const previous = state.synced ? bindingsFor(old, state.vault) : old.bindings;
        const paths = new Set(Object.hasOwn(previous, claim.id) ? previous[claim.id] : []);
        if (add) paths.add(path);
        else paths.delete(path);
        const bindings = { ...previous, [claim.id]: [...paths] };
        if (!paths.size) delete bindings[claim.id];
        if (state.synced) return { ...old, syncBindings: { ...old.syncBindings, [state.vault]: bindings } };
        return { ...old, bindings };
      });
      onChange();
    }
    function row(note, isBound) {
      const box = el("div", undefined, "obsidian-note");
      const info = el("div");
      const title = el(note.missing ? "span" : "a", note.title);
      if (!note.missing) title.href = openHref(state.vault, note.path);
      info.append(title, el("small", note.path));
      const button = action(isBound ? "解除关联" : "关联", async () => {
        button.disabled = true;
        try {
          await bind(note.path, !isBound);
        } finally {
          button.disabled = false;
        }
      });
      button.setAttribute("aria-label", (isBound ? "解除关联 " : "关联 ") + note.title);
      box.append(info, button);
      return box;
    }
    for (const path of bound) {
      const note = state.notes.find((item) => item.path === path) || {
        path,
        title: stem(path) + "（未在索引中）",
        missing: true,
      };
      host.append(row(note, true));
    }
    const available = state.notes.filter((note) => !bound.has(note.path));
    const recommended = suggestions(available, claim.text);
    function renderResults() {
      const query = normalize(search.value);
      const matches = query
        ? available
            .filter((note) => [note.path, ...note.keywords].some((key) => normalize(key).includes(query)))
            .slice(0, 20)
        : recommended;
      list.replaceChildren();
      if (!query && matches.length) list.append(el("small", "可能相关"));
      if (!matches.length && (query || !bound.size))
        list.append(
          el(
            "p",
            query ? "没有匹配的笔记，请换一个关键词。" : "可以按标题、路径或标签查找要关联的笔记。",
            "muted",
          ),
        );
      for (const note of matches) list.append(row(note, false));
    }
    search.addEventListener("input", renderResults);
    renderResults();
    host.append(controls);
    parent.append(host);
    return host;
  }
  return { load, mountControls, renderClaim, openHref };
})();
