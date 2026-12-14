"use strict";

window.LearnTopics = (() => {
  function noteKey(path, owner, vault) {
    return !owner || owner === vault.vault ? "note:" + path : "topicNote:" + owner + "/" + path;
  }
  function noteOwner(row) {
    for (const source of row.evidence) {
      try { const url = new URL(source.url); if (url.protocol === "obsidian:") return url.searchParams.get("vault"); } catch {}
    }
  }
  const targetKey = (row,vault) => row.targetKind === "topic" ? "topic:" + row.targetId : noteKey(row.targetId,noteOwner(row),vault);
  const mapUrl = (topic, clip) => {
    const query = new URLSearchParams({ tab: "knowledge" });
    if (topic) query.set("topic", topic);
    if (clip) query.set("clip", clip);
    return "/learn?" + query;
  };
  function inTopic(row, id) {
    return !id || (row.targetKind === "topic" && row.targetId === id) || row.topicIds.includes(id);
  }

  function index(items, edges, topics, links, vault) {
    for (const topic of topics) {
      const id = "topic:" + topic.id;
      items.set(id, { id, kind: "topic", title: topic.title, topic });
      for (const doc of topic.documentIds) {
        const stage = topic.stages?.find(s => s.documentIds.includes(doc));
        edges.push({ from: id, to: "book:" + doc, label: stage?.title || "课题资料", kind: "topicResource" });
      }
      for (const path of topic.notePaths) {
        const noteId = noteKey(path, topic.vault, vault);
        if (!items.has(noteId)) items.set(noteId, { id:noteId, kind:"note", title:path.split("/").pop().replace(/\.md$/i,""),
          note:{path,links:[]}, vaultName:topic.vault });

        edges.push({ from: id, to: noteId, label: path === topic.hubPath ? "学习路线" : "课题笔记", kind: "binding" });
      }
      for (const entry of topic.connections || []) edges.push({ from:"book:" + entry.fromDocumentId, to:"book:" + entry.toDocumentId,
        label:entry.label, kind:"material", topicId:topic.id, connection:entry });
    }
    for (const row of links) {
      if (row.status === "dismissed") continue;
      const to = targetKey(row,vault);
      if (row.targetKind === "note" && !items.has(to)) items.set(to, {id:to,kind:"note",title:row.targetTitle,
        note:{path:row.targetId,links:[]},vaultName:noteOwner(row) || vault.vault});
      edges.push({ from: "clip:" + row.clipId, to, kind: row.status === "confirmed" ? "linkConfirmed" : "linkPending",
        label: row.status === "confirmed" ? "已确认" : "待确认", relation: row });
    }
  }

  function scope(catalog, topic, links, vault) {
    if (!topic) return null;
    const allowed = new Set(["topic:" + topic.id, ...topic.notePaths.map(p => noteKey(p,topic.vault,vault))]);
    const docs = new Set(topic.documentIds);
    for (const doc of docs) allowed.add("book:" + doc);
    for (const row of links.filter(r => r.status !== "dismissed" && inTopic(r, topic.id))) {
      allowed.add("clip:" + row.clipId);
      allowed.add(targetKey(row,vault));
    }
    for (const item of catalog.items.values()) {
      if (item.doc && docs.has(item.doc.id)) allowed.add(item.id);
      if (item.kind === "claim" && item.record.sources?.some(s => docs.has(s.documentId))) allowed.add(item.id);
      if (item.kind === "discovery" && item.record.sources.some(s => docs.has(s.documentId))) allowed.add(item.id);
    }
    return allowed;
  }

  function layout(nodes, topic, narrow) {
    const notes = nodes.filter(n => n.kind === "note");
    const books = nodes.filter(n => n.kind === "book").sort((a,b) =>
      topic.documentIds.indexOf(a.doc.id) - topic.documentIds.indexOf(b.doc.id));
    const rest = nodes.filter(n => n.kind !== "book" && n.kind !== "note");
    const root = rest.findIndex(n => n.kind === "topic");
    if (root >= 0) {
      const [node] = rest.splice(root,1);
      rest.splice(Math.floor(rest.length/2),0,node);
    }
    if (narrow) {
      const result = new Map();
      const ordered = [nodes.find(n => n.kind === "topic"), ...rest.filter(n => n.kind !== "topic"), ...books, ...notes].filter(Boolean);
      ordered.forEach((n,i) => result.set(n.id,{ x: (i%2)*234, y: Math.floor(i/2)*99 }));
      return result;
    }
    const columns = [];
    for (const group of [notes,rest,books]) {
      const count = Math.ceil(group.length / 4);
      const height = Math.ceil(group.length / count);
      for (let i=0;i<count;i++) columns.push(group.slice(i*height,(i+1)*height));
    }
    const rows = Math.max(...columns.map(c => c.length));
    const result = new Map();
    columns.forEach((col,i) => col.forEach((node,j) =>
      result.set(node.id, { x: i*238, y: (j + (rows-col.length)/2)*100 })));
    return result;
  }

  function safeHref(raw) {
    try {
      const u = new URL(raw, location.href);
      if ((u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password) return u.href;
      if (u.protocol === "obsidian:" && u.hostname === "open") return u.href;
    } catch {}
    return null;
  }

  function evidence(row) {
    const list = element("div", "clip-evidence");
    list.append(h("h4", "出处"));
    for (const source of row.evidence) {
      const figure = h("figure"), caption = h("figcaption");
      const href = safeHref(source.url);
      if (href) {
        const sourceLink = link(source.label + " ↗", href);
        if (!href.startsWith("obsidian:")) {
          sourceLink.target = "_blank";
          sourceLink.rel = "noopener noreferrer";
        }
        caption.append(sourceLink);
      } else caption.append(h("span", source.label));
      figure.append(caption, h("blockquote", source.quote));
      list.append(figure);
    }
    return list;
  }

  const statuses = { pending: "待确认", confirmed: "已确认", dismissed: "已忽略" };

  // Share review and undo behavior between the knowledge canvas and the original clipping.
  function review(host, options) {
    let rows = [], expandedId = null, editingId = null;
    let filter = "pending", limit = 12;
    const heading = h("h2", options.title || "剪藏关联");
    const feedback = element("p", "clip-review-status");
    feedback.setAttribute("role", "status");
    const filters = element("div", "clip-review-filters");
    const content = element("div", "clip-review-rows");
    host.append(heading, filters, content, feedback);

    async function change(row, status) {
      if (editingId) return;
      editingId = row.id;
      feedback.textContent = "";
      draw();
      try {
        const res = await fetch("/api/learn/clip-links/" + encodeURIComponent(row.id), {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status }),
        });
        if (!res.ok) {
          if (res.status === 409 || res.status === 404) throw Error("这条关联已更新，重新打开图谱即可核对。");
          throw Error("未能保存，请重试。");
        }
        const { link } = await res.json();
        filter = link.status;
        expandedId = link.id;
        rows = rows.map(r => r.id === link.id ? link : r);
        options.changed(link);
        feedback.textContent = link.status === "confirmed" ? "已确认，图谱已更新。" :
          link.status === "pending" ? "已放回待确认。" : "已忽略，可以撤回。";
      } catch (error) {
        feedback.textContent = error.message || "未能保存，请重试。";
      } finally {
        editingId = null;
        draw();
      }
    }
    function draw() {
      filters.replaceChildren();
      content.replaceChildren();
      for (const [key,label] of Object.entries(statuses)) {
        const n = rows.filter(r => r.status === key).length;
        if (key === "dismissed" && !n) continue;
        const tab = button(label + " · " + n, () => { filter = key; limit = 12; expandedId = null; draw(); }, true);
        tab.setAttribute("aria-pressed", String(key === filter));
        filters.append(tab);
      }
      const visible = rows.filter(row => row.status === filter);
      if (!visible.length) {
        content.append(element("p","muted", filter === "pending" ? "当前没有待确认的联系。" : "暂无" + statuses[filter] + "的联系。"));
      }
      for (const row of visible.slice(0,limit)) {
        const card = element("details", "clip-relation");
        card.dataset.relation = row.id;
        card.open = expandedId === row.id || (!expandedId && options.openFirst && visible[0] === row);
        const summary = h("summary");
        const label = row.targetKind === "topic" ? "学习课题" : "Obsidian 笔记";
        summary.append(element("small", "clip-target-kind", label), h("strong", row.targetTitle));
        const clip = options.clipTitle?.(row.clipId);
        if (clip) summary.append(element("small", "clip-source-caption", "来自 " + clip));
        const body = element("div","clip-relation-body");
        body.append(h("h4","关联理由"), h("p",row.reason), evidence(row));
        const actions = element("div","clip-relation-actions");
        const mutate = (title,status,quiet) => {
          const action = button(title, () => change(row,status), quiet);
          action.disabled = Boolean(editingId);
          actions.append(action);
        };
        if (filter === "pending") { mutate("确认关联","confirmed",false); mutate("忽略","dismissed",true); }
        else mutate(filter === "confirmed" ? "撤回确认" : "恢复到待确认","pending",true);
        if (options.mapLinks) {
          const topicId = row.targetKind === "topic" ? row.targetId : row.topicIds[0];
          actions.append(textLink("查看关联图谱", mapUrl(topicId, row.clipId)));
        }
        body.append(actions);
        card.append(summary, body);
        card.addEventListener("toggle", () => { if (card.open && card.isConnected) expandedId = row.id; });
        content.append(card);
      }
      if (visible.length > limit) content.append(button("显示更多关联", () => { limit += 12; draw(); }, true));
    }
    function set(next) { rows = next; draw(); }
    function focus(id) {
      const row = rows.find(r => r.id === id);
      if (!row) return;
      expandedId = id; filter = row.status;
      limit = Math.max(limit,rows.filter(r => r.status === filter).findIndex(r=>r.id===id)+1);
      draw();
      const entry = [...content.querySelectorAll(".clip-relation")].find(d => d.dataset.relation === id);
      entry?.scrollIntoView({ block: "nearest" });
      entry?.querySelector("summary")?.focus({ preventScroll: true });
    }
    return { set, focus };
  }

  let topicRequest;
  function topics() {
    if (!topicRequest) topicRequest = readData("/api/learn/topics").then(r => r.topics).catch(e => {
      topicRequest = null;
      throw e;
    });
    return topicRequest;
  }
  function invalidateTopics() {
    topicRequest = null;
  }
  async function forSession(host, session) {
    try {
      const topic = (await topics()).find(t => t.sessionId === session);
      if (topic && host.isConnected) host.append(linkButton("打开「" + topic.title + "」课题图谱", mapUrl(topic.id), true));
    } catch {}
  }
  async function forClip(host, clip) {
    const panel = review(host, { title: "自动找到的联系", openFirst: true, mapLinks: true,
      changed: row => { current = current.map(r => r.id === row.id ? row : r); } });
    let current = [], signature = null;
    const message = element("p","muted","正在读取剪藏关联…");
    host.append(message);
    const refresh = async () => {
      if (!host.isConnected) { clearInterval(timer); return; }
      if (document.hidden) return;
      try {
        const data = await readData("/api/learn/clip-links?clip=" + encodeURIComponent(clip.id));
        if (!host.isConnected) return;
        const key = JSON.stringify(data.links);
        message.remove();
        if (key !== signature) {
          signature = key; current = data.links; panel.set(current);
        }
      } catch { message.textContent = "暂时无法加载剪藏关联，稍后会自动重试。"; }
    };
    const timer = setInterval(refresh, 12000);
    await refresh();
  }
  return { mapUrl, noteKey, targetKey, safeHref, layout, inTopic, index, scope, review, topics, forSession, forClip, invalidateTopics };
})();
