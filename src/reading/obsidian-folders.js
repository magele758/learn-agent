"use strict";

window.ObsidianFolders = (() => {
  const endpoint = "/api/learn/obsidian/scope";
  const collator = new Intl.Collator("zh-CN", { numeric: true });
  const parent = path => path.slice(0, Math.max(0, path.lastIndexOf("/")));
  const validPath = path => path && path.length <= 2048 && !/[\\\u0000-\u001f\u007f]/.test(path) &&
    path.split("/").every(part => part && !part.startsWith("."));

  function included(path, draft) {
    for (let key = path.normalize("NFC"); key; key = parent(key)) {
      if (draft.rules.has(key)) return draft.rules.get(key);
    }
    return draft.defaultIncluded;
  }

  function setFolder(draft, path, checked) {
    // Clicking a directory also changes future and existing subdirectories.
    for (const key of draft.rules.keys()) {
      if (key === path || key.startsWith(path + "/")) draft.rules.delete(key);
    }
    if (included(parent(path), draft) !== checked) draft.rules.set(path, checked);
  }

  function rulesOf(draft) {
    return [...draft.rules].filter(([path, value]) => included(parent(path), draft) !== value)
      .sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([path, included]) => ({ path, included }));
  }

  function values(draft) {
    return { defaultIncluded: draft.defaultIncluded, rootIncluded: draft.rootIncluded, rules: rulesOf(draft) };
  }

  function input(type, label) {
    const field = document.createElement("input");
    field.type = type;
    field.setAttribute("aria-label", label);
    return field;
  }

  async function open(vault, applied, trigger) {
    if (document.querySelector(".obsidian-folder-dialog")) return;
    const dialog = element("dialog", "obsidian-folder-dialog");
    const title = h("h2", "同步目录");
    title.id = "obsidian-folder-title";
    dialog.setAttribute("aria-labelledby", title.id);
    const top = element("header", "folder-dialog-header");
    const name = h("p", vault.vault);
    const heading = h("div");
    heading.append(name, title);
    const close = button("关闭", () => dialog.close(), true);
    top.append(heading, close);
    const main = element("div", "folder-dialog-content");
    const footer = element("footer", "folder-dialog-footer");
    const feedback = element("p", "folder-feedback", "正在读取同步范围…");
    feedback.setAttribute("role", "status");
    dialog.append(top, main, feedback, footer);
    document.body.append(dialog);
    dialog.addEventListener("close", () => {
      dialog.remove();
      if (trigger?.isConnected) trigger.focus();
    }, { once: true });
    dialog.showModal();

    let saving = false;
    dialog.addEventListener("cancel", event => { if (saving) event.preventDefault(); });

    async function load() {
      main.replaceChildren();
      footer.replaceChildren();
      feedback.textContent = "正在读取同步范围…";
      try {
        const response = await fetch(endpoint, { cache: "no-store" });
        if (!response.ok) throw Error("暂时无法读取目录设置。");
        const policy = await response.json();
        if (!dialog.open) return;
        if (policy.vault !== vault.vault) throw Error("已连接的笔记库发生变化，请重新打开设置。");
        draw(policy);
      } catch (error) {
        feedback.textContent = error.message || "暂时无法读取目录设置。";
        footer.replaceChildren(button("重新读取", load, true));
      }
    }

    function draw(policy) {
      feedback.textContent = "";
      const draft = {
        defaultIncluded: policy.defaultIncluded, rootIncluded: policy.rootIncluded,
        rules: new Map(policy.rules.map(r => [r.path.normalize("NFC"), r.included])),
      };
      const original = JSON.stringify(values(draft));
      const rootChoices = new Map([[draft.defaultIncluded, draft.rootIncluded]]);
      const all = new Set();
      function register(path) {
        for (let key = path.normalize("NFC"); key && !all.has(key); key = parent(key)) all.add(key);
      }
      for (const path of [...policy.directories, ...draft.rules.keys()]) register(path);
      const expanded = new Set();
      const description = h("p", "勾选的目录会同步到学习服务器。取消同步会清除该目录已有的笔记索引和关联，包括已确认及已忽略的关联。服务器保留设置中的目录路径，Mac 上的原文保持原样。");
      const baseline = element("label", "folder-default");
      baseline.append(h("span", "目录默认范围"));
      const mode = h("select");
      mode.append(new Option("默认同步，可排除私人目录", "all"), new Option("默认排除，仅同步选中目录", "selected"));
      mode.value = draft.defaultIncluded ? "all" : "selected";
      baseline.append(mode);
      const rootRow = element("label", "folder-root");
      const rootCheck = input("checkbox", "同步根目录中的笔记");
      rootCheck.checked = draft.rootIncluded;
      rootRow.append(rootCheck, h("span", "同步根目录中的笔记"));
      const search = input("search", "搜索或输入库内目录路径");
      search.placeholder = "搜索或输入库内目录路径";
      const list = element("div", "folder-chooser");
      list.setAttribute("role", "group");
      list.setAttribute("aria-label", "选择同步目录");
      const impact = element("p", "folder-impact");
      impact.setAttribute("aria-live", "polite");
      const save = button("保存范围", commit);
      // Counts are based on the active server snapshot. Re-enabling folders pulls new entries from the Mac.
      const counts = new Map();
      for (const note of vault.notes) {
        const folder = parent(note.path.normalize("NFC"));
        counts.set(folder, (counts.get(folder) || 0) + 1);
      }

      function changed() {
        const dirty = original !== JSON.stringify(values(draft));
        let removed = 0;
        for (const [folder, count] of counts) {
          if (!(folder ? included(folder, draft) : draft.rootIncluded)) removed += count;
        }
        impact.textContent = removed ? "将从服务器清除 " + removed.toLocaleString("zh-CN") + " 篇笔记的索引及其关联。" :
          dirty ? "新选目录会在 Mac 下次同步时出现。" : "当前已同步 " + policy.noteCount.toLocaleString("zh-CN") + " 篇笔记。";
        save.disabled = !dirty || saving;
        save.textContent = removed ? "保存并清除索引" : "保存范围";
      }

      function renderList() {
        const needle = search.value.trim().normalize("NFC");
        const folded = needle.toLocaleLowerCase();
        const paths = [...all].sort(collator.compare);
        const mixed = new Set();
        for (const { path } of rulesOf(draft)) {
          for (let key = parent(path); key; key = parent(key)) mixed.add(key);
        }
        const parents = new Set(paths.map(parent));
        const filterHits = folded ? paths.filter(path => path.toLocaleLowerCase().includes(folded)) : null;
        list.replaceChildren();
        for (const path of filterHits ? filterHits.slice(0, 150) : paths) {
          const up = parent(path);
          if (!folded && up && !expanded.has(up)) continue;
          if (!folded && up) {
            let hidden = false;
            for (let key = parent(up); key; key = parent(key)) {
              if (!expanded.has(key)) { hidden = true; break; }
            }
            if (hidden) continue;
          }
          const row = element("div", "folder-row");
          row.style.setProperty("--depth", folded ? 0 : Math.min(path.split("/").length - 1, 6));
          if (!folded && parents.has(path)) {
            const isOpen = expanded.has(path);
            const toggle = button(isOpen ? "▾" : "▸", () => {
              if (isOpen) expanded.delete(path); else expanded.add(path);
              renderList();
              list.querySelector('[data-folder-toggle="' + CSS.escape(path) + '"]')?.focus();
            }, true);
            toggle.className = "folder-disclosure";
            toggle.setAttribute("aria-label", (isOpen ? "折叠 " : "展开 ") + path);
            toggle.setAttribute("aria-expanded", String(isOpen));
            toggle.dataset.folderToggle = path;
            row.append(toggle);
          } else row.append(element("span", "folder-spacer"));
          const label = h("label");
          const checkbox = input("checkbox", path);
          checkbox.dataset.folder = path;
          checkbox.checked = included(path, draft);
          checkbox.indeterminate = mixed.has(path);
          checkbox.addEventListener("change", () => {
            setFolder(draft, path, checkbox.checked);
            renderList(); changed();
            list.querySelector('[data-folder="' + CSS.escape(path) + '"]')?.focus();
          });
          label.append(checkbox, h("span", folded ? path : path.slice(up ? up.length + 1 : 0)));
          label.title = path;
          row.append(label);
          list.append(row);
        }
        if (filterHits?.length > 150) list.append(element("p", "folder-list-message", "已显示前 150 个匹配目录，可输入更完整的路径。"));
        if (needle && !all.has(needle) && validPath(needle)) {
          const next = !included(needle, draft);
          const add = button((next ? "同步" : "排除") + "「" + needle + "」", () => {
            register(needle); setFolder(draft, needle, next);
            renderList(); changed();
            list.querySelector('[data-folder="' + CSS.escape(needle) + '"]')?.focus();
          }, true);
          add.classList.add("folder-add");
          list.append(add);
        }
        if (!list.childElementCount) list.append(element("p", "folder-list-message",
          needle ? "请输入库内相对路径，例如 Projects/Research。" : "还没有已知目录。可在上方输入要设置的库内路径。"));
      }

      async function commit() {
        if (saving || save.disabled) return;
        saving = true;
        main.inert = true;
        close.disabled = save.disabled = true;
        feedback.textContent = "正在保存同步范围并清理关联…";
        try {
          const response = await fetch(endpoint, {
            method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store",
            body: JSON.stringify({ vault: policy.vault, revision: policy.revision, ...values(draft) }),
          });
          if (response.status === 409 || response.status === 412) {
            feedback.textContent = "同步设置已在其他页面更改，请读取最新范围后重新选择。";
            footer.replaceChildren(button("读取最新范围", load, true));
            return;
          }
          if (!response.ok) throw Error("保存未完成，请重新读取设置后核对。");
          const result = await response.json();
          await applied(result);
          if (dialog.open) dialog.close();
        } catch (error) {
          feedback.textContent = error.message || "更新失败，请重新读取同步范围。";
          footer.replaceChildren(button("重新读取范围", load, true));
        } finally {
          saving = false;
          close.disabled = main.inert = false;
        }
      }

      rootCheck.onchange = () => { draft.rootIncluded = rootCheck.checked; changed(); };
      mode.onchange = () => {
        rootChoices.set(draft.defaultIncluded, draft.rootIncluded);
        draft.defaultIncluded = mode.value === "all";
        draft.rootIncluded = rootCheck.checked = rootChoices.get(draft.defaultIncluded) ?? draft.defaultIncluded;
        // Preserve explicit exceptions when going back and forth between defaults in this draft.
        renderList(); changed();
      };
      search.oninput = renderList;
      main.replaceChildren(description, baseline, rootRow, search, list);
      footer.replaceChildren(impact, save);
      renderList(); changed();
    }
    await load();
  }

  return { open };
})();
