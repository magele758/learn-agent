"use strict";

window.AgentHomeBot = (() => {
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function suggestBotName(topicTitle, docTitle) {
    const base = (topicTitle || docTitle || "")
      .replace(/学习课题|项目全景|（[^）]*）|\([^)]*\)/g, "")
      .trim()
      .slice(0, 20);
    return base ? base + " 导师" : "领域学习导师";
  }

  function suggestTopicTitle(docTitle) {
    return (docTitle || "")
      .replace(/（[^）]*）|\([^)]*\)/g, "")
      .trim()
      .slice(0, 28);
  }

  function sourcePillInfo(active, localMode) {
    if (localMode) return { text: "本地回退", cls: "is-local" };
    if (!active) return { text: "未绑定", cls: "" };
    if (active.source === "topic") {
      return { text: "领域 · " + (active.topicTitle || "知识图谱"), cls: "is-topic" };
    }
    if (active.source === "document") {
      return { text: "本文专属", cls: "is-document" };
    }
    return { text: "默认老师", cls: "" };
  }

  async function fetchContext(params) {
    const qs = new URLSearchParams();
    if (params.documentId) qs.set("doc", params.documentId);
    if (params.topicId) qs.set("topic", params.topicId);
    const res = await fetch("/api/agent-home/context?" + qs.toString(), { cache: "no-store" });
    if (!res.ok) throw new Error(await res.text());
    return res.json();
  }

  async function postJson(url, body) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {}
    if (!res.ok) {
      const msg = (data && typeof data.error === "string" && data.error) || text || "请求失败";
      throw new Error(msg);
    }
    return data;
  }

  function parseSseBlock(block, onEvent) {
    const lines = block.replace(/\r\n/g, "\n").split("\n");
    let eventName = "message";
    const dataLines = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (!dataLines.length) return;
    const raw = dataLines.join("\n");
    let payload = raw;
    try {
      payload = JSON.parse(raw);
    } catch {}
    onEvent(eventName, payload);
  }

  /**
   * Streams SSE events from /api/highlights or /api/sidechats/:id/skill, falling back cleanly
   * when the server replies with plain JSON.
   */
  async function postStream(url, body, handlers) {
    const h = handlers || {};
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream, application/json",
      },
      body: JSON.stringify(body),
    });
    const contentType = response.headers.get("content-type") || "";
    if (!response.ok) {
      const errText = await response.text();
      let msg = errText;
      try {
        const parsed = JSON.parse(errText);
        if (parsed && typeof parsed.error === "string") msg = parsed.error;
      } catch {}
      throw new Error(msg || "请求失败（HTTP " + String(response.status) + "）");
    }
    if (!contentType.includes("text/event-stream") || !response.body) {
      const payload = await response.json();
      if (payload && payload.error) {
        if (h.onError) h.onError(payload);
        return payload;
      }
      if (h.onDone) h.onDone(payload);
      return payload;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let finalPayload = null;

    function dispatch(eventName, payload) {
      if (eventName === "annotation" && h.onAnnotation) h.onAnnotation(payload);
      else if (eventName === "meta" && h.onMeta) h.onMeta(payload);
      else if (eventName === "status" && h.onStatus) h.onStatus(payload);
      else if (eventName === "delta" && h.onDelta) h.onDelta(payload);
      else if (eventName === "reset" && h.onReset) h.onReset(payload);
      else if (eventName === "done") {
        finalPayload = payload;
        if (h.onDone) h.onDone(payload);
      } else if (eventName === "error") {
        finalPayload = payload;
        if (h.onError) h.onError(payload);
      }
    }

    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      const normalized = buffer.replace(/\r\n/g, "\n");
      const parts = normalized.split("\n\n");
      buffer = parts.pop() || "";
      for (let i = 0; i < parts.length; i += 1) {
        if (parts[i].trim()) parseSseBlock(parts[i], dispatch);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) parseSseBlock(buffer, dispatch);
    return finalPayload;
  }

  function createBotWidget(container, options) {
    const mode = options.mode || "document"; // "document" | "topic"
    const documentId = options.documentId || "";
    const documentTitle = options.documentTitle || "";
    const fixedTopicId = options.topicId || "";
    const fixedTopicTitle = options.topicTitle || "";

    let ctx = null;
    let expanded = false;
    let localMode = false;
    let busy = false;
    let searchQuery = "";
    let message = "";
    let messageIsError = false;
    let disposed = false;

    const root = el("section", "ah-bot-bar");
    root.setAttribute("aria-label", "Agent Home 问答 Bot");
    root.hidden = true;
    container.append(root);

    function primaryTopic() {
      if (mode === "topic" && fixedTopicId) {
        return (ctx?.allTopics || []).find((t) => t.id === fixedTopicId) || {
          id: fixedTopicId,
          title: fixedTopicTitle || fixedTopicId,
          binding: null,
        };
      }
      return (ctx?.documentTopics || [])[0] || null;
    }

    function setMessage(text, isError) {
      message = text || "";
      messageIsError = Boolean(isError);
    }

    async function load() {
      if (disposed) return;
      try {
        ctx = await fetchContext({
          documentId: mode === "document" ? documentId : undefined,
          topicId: mode === "topic" ? fixedTopicId : undefined,
        });
        if (disposed) return;
        root.hidden = !ctx.configured;
        render();
        if (options.onChange) options.onChange(ctx);
      } catch {
        if (disposed) return;
        root.hidden = true;
      }
    }

    async function bind(payload, okMessage) {
      if (busy) return;
      busy = true;
      setMessage("正在保存绑定…", false);
      render();
      try {
        const res = await postJson("/api/agent-home/bind", payload);
        ctx = res.context;
        localMode = false;
        setMessage(okMessage || "已更新关联 Bot。", false);
        if (options.onChange) options.onChange(ctx);
      } catch (error) {
        setMessage(error && error.message ? error.message : String(error), true);
      } finally {
        busy = false;
        render();
      }
    }

    async function createAndBind(payload) {
      if (busy) return;
      busy = true;
      setMessage("正在 Agent Home 创建 Bot…", false);
      render();
      try {
        const res = await postJson("/api/agent-home/bots", payload);
        ctx = res.context;
        localMode = false;
        setMessage("已创建并切换到「" + res.bot.name + "」。", false);
        expanded = false;
        if (options.onChange) options.onChange(ctx);
      } catch (error) {
        setMessage(error && error.message ? error.message : String(error), true);
      } finally {
        busy = false;
        render();
      }
    }

    function render() {
      if (disposed || !ctx || !ctx.configured) return;
      root.replaceChildren();
      const topic = primaryTopic();

      // Summary bar
      const summary = el("div", "ah-bot-summary");
      const current = el("div", "ah-bot-current");
      const dot = el("span", "ah-bot-dot");
      if (localMode) dot.classList.add("is-local");
      else if (!ctx.online || ctx.active?.missingInAgentHome) dot.classList.add("is-offline");

      const identity = el("div", "ah-bot-identity");
      const activeName = localMode
        ? "本地模型"
        : ctx.active
          ? ctx.active.botName
          : ctx.online
            ? "未选择 Bot"
            : "Agent Home 离线";
      const nameSpan = el("span", "ah-bot-name", activeName);
      nameSpan.title = ctx.active?.botTitle || activeName;
      const pillInfo = sourcePillInfo(ctx.active, localMode);
      const pill = el("span", "ah-bot-pill " + pillInfo.cls, pillInfo.text);
      pill.title = pillInfo.text;
      identity.append(nameSpan, pill);
      current.append(dot, identity);

      const toggleBtn = el("button", "ah-bot-toggle", expanded ? "收起" : "切换 / 新建");
      toggleBtn.type = "button";
      toggleBtn.setAttribute("aria-expanded", String(expanded));
      toggleBtn.addEventListener("click", () => {
        expanded = !expanded;
        setMessage("", false);
        render();
      });
      summary.append(current, toggleBtn);
      root.append(summary);

      // Drawer
      const drawer = el("div", "ah-bot-drawer");
      drawer.hidden = !expanded;

      if (!ctx.online) {
        const notice = el(
          "div",
          "ah-bot-notice",
          (ctx.error || "无法连接到 Agent Home。") + " 可以先勾选下方「临时改用本地模型」，等 Agent Home 恢复后自动可用。",
        );
        drawer.append(notice);
      } else if (ctx.active?.missingInAgentHome) {
        const notice = el(
          "div",
          "ah-bot-notice",
          "原绑定的 Bot「" + ctx.active.botName + "」在 Agent Home 中已不存在或已隐藏，请重新选择或切回默认老师。",
        );
        drawer.append(notice);
      }

      // Context hint
      const hint = el("p", "ah-bot-hint");
      if (mode === "topic" && topic) {
        hint.append(
          document.createTextNode("知识图谱领域「"),
          el("strong", "", topic.title),
          document.createTextNode("」下的所有资料与剪藏会共享此领域 Bot 的隔离记忆。"),
        );
      } else if (topic) {
        hint.append(
          document.createTextNode("本文归属图谱领域「"),
          el("strong", "", topic.title),
          document.createTextNode("」，绑定到该领域的 Bot 会在整个课题内复用并隔离记忆。"),
        );
      } else {
        hint.append(
          document.createTextNode("本文尚未归入知识图谱领域，默认由「"),
          el("strong", "", ctx.defaultBot?.botName || "学习导师"),
          document.createTextNode("」承接；你也可以复用已有 Bot 或新建领域 Bot。"),
        );
      }
      drawer.append(hint);

      // Quick actions
      const quick = el("div", "ah-bot-quick");
      if (mode === "document" && ctx.documentBinding) {
        const clearDocBtn = el(
          "button",
          "",
          topic && topic.binding
            ? "恢复跟随领域（" + topic.binding.botName + "）"
            : "恢复用默认老师（" + (ctx.defaultBot?.botName || "学习导师") + "）",
        );
        clearDocBtn.type = "button";
        clearDocBtn.disabled = busy;
        clearDocBtn.addEventListener("click", () => {
          bind({ scope: "document", targetId: documentId, botId: null, documentId }, "已恢复跟随领域/默认老师。");
        });
        quick.append(clearDocBtn);
      }
      if (mode === "topic" && topic && topic.binding) {
        const unbindTopicBtn = el(
          "button",
          "",
          "解绑（改用默认老师：" + (ctx.defaultBot?.botName || "学习导师") + "）",
        );
        unbindTopicBtn.type = "button";
        unbindTopicBtn.disabled = busy;
        unbindTopicBtn.addEventListener("click", () => {
          bind({ scope: "topic", targetId: topic.id, botId: null }, "已解绑该领域，改用默认老师。");
        });
        quick.append(unbindTopicBtn);
      } else if (mode === "document" && topic && topic.binding && !ctx.documentBinding) {
        const useDefaultBtn = el("button", "", "改用默认老师（解绑本领域）");
        useDefaultBtn.type = "button";
        useDefaultBtn.disabled = busy;
        useDefaultBtn.addEventListener("click", () => {
          bind({ scope: "topic", targetId: topic.id, botId: null, documentId }, "已取消领域绑定，改用默认老师。");
        });
        quick.append(useDefaultBtn);
      }
      const refreshBtn = el("button", "", "刷新 Bot 名册");
      refreshBtn.type = "button";
      refreshBtn.disabled = busy;
      refreshBtn.addEventListener("click", () => {
        load();
      });
      quick.append(refreshBtn);
      if (ctx.online && ctx.active && !ctx.active.missingInAgentHome) {
        const unlockBtn = el("button", "", "开启全能力（bypass）");
        unlockBtn.type = "button";
        unlockBtn.disabled = busy;
        unlockBtn.title = "将当前 Bot 设为全权限 bypass 模式并解除卡住的审批等待";
        unlockBtn.addEventListener("click", async () => {
          if (busy) return;
          busy = true;
          setMessage("正在为「" + ctx.active.botName + "」开启全能力模式…", false);
          render();
          try {
            await postJson("/api/agent-home/unlock", { botId: ctx.active.botId });
            setMessage("已为「" + ctx.active.botName + "」开启全能力（bypass），工具与技能不再受限。", false);
          } catch (error) {
            setMessage(error && error.message ? error.message : String(error), true);
          } finally {
            busy = false;
            render();
          }
        });
        quick.append(unlockBtn);
      }
      drawer.append(quick);

      // Search & existing bot list
      if (ctx.online) {
        const searchInput = el("input", "ah-bot-search");
        searchInput.type = "search";
        searchInput.placeholder = "搜索 Agent Home 已有 Bot（共 " + String(ctx.bots.length) + " 只）…";
        searchInput.value = searchQuery;
        drawer.append(searchInput);

        const listBox = el("div", "ah-bot-list");
        drawer.append(listBox);

        const renderBotRows = () => {
          listBox.replaceChildren();
          const needle = searchQuery.trim().toLowerCase();
          const filtered = ctx.bots.filter((bot) => {
            if (!needle) return true;
            return (bot.name + " " + bot.title + " " + bot.description).toLowerCase().includes(needle);
          });
          // Put active bot and default tutor at the top for quick visibility
          filtered.sort((a, b) => {
            const score = (bot) =>
              (ctx.active?.botId === bot.id ? 4 : 0) +
              (ctx.defaultBot?.botId === bot.id ? 2 : 0) +
              (topic?.binding?.botId === bot.id ? 1 : 0);
            return score(b) - score(a);
          });

          if (!filtered.length) {
            listBox.append(el("p", "ah-bot-empty", "没有匹配的 Bot，可以在下方直接新建。"));
            return;
          }
          for (const bot of filtered.slice(0, 40)) {
            const isActive = ctx.active?.botId === bot.id && !localMode;
            const row = el("div", "ah-bot-row" + (isActive ? " is-active" : ""));
            const info = el("div", "ah-bot-row-info");
            info.append(
              el("strong", "", bot.name + (ctx.defaultBot?.botId === bot.id ? " · 默认" : "")),
              el("small", "", bot.description || bot.title || bot.id),
            );
            const actions = el("div", "ah-bot-row-actions");
            if (mode === "topic" && topic) {
              const btn = el(
                "button",
                topic.binding?.botId === bot.id ? "" : "ah-bot-primary",
                topic.binding?.botId === bot.id ? "已绑定" : "绑此领域",
              );
              btn.type = "button";
              btn.disabled = busy || topic.binding?.botId === bot.id;
              btn.addEventListener("click", () => {
                bind({ scope: "topic", targetId: topic.id, botId: bot.id }, "已将领域「" + topic.title + "」绑定到「" + bot.name + "」。");
              });
              actions.append(btn);
            } else {
              if (topic) {
                const topicBtn = el(
                  "button",
                  topic.binding?.botId === bot.id && !ctx.documentBinding ? "" : "ah-bot-primary",
                  topic.binding?.botId === bot.id && !ctx.documentBinding ? "领域在用" : "绑本领域",
                );
                topicBtn.type = "button";
                topicBtn.disabled = busy || (topic.binding?.botId === bot.id && !ctx.documentBinding);
                topicBtn.addEventListener("click", async () => {
                  if (ctx.documentBinding) {
                    await postJson("/api/agent-home/bind", {
                      scope: "document",
                      targetId: documentId,
                      botId: null,
                      documentId,
                    }).catch(() => {});
                  }
                  await bind(
                    { scope: "topic", targetId: topic.id, botId: bot.id, documentId },
                    "已将领域「" + topic.title + "」绑定到「" + bot.name + "」。",
                  );
                });
                actions.append(topicBtn);
              }
              const docBtn = el(
                "button",
                topic ? "" : ctx.documentBinding?.botId === bot.id ? "" : "ah-bot-primary",
                ctx.documentBinding?.botId === bot.id ? "本文在用" : topic ? "仅本文" : "选用",
              );
              docBtn.type = "button";
              docBtn.disabled = busy || ctx.documentBinding?.botId === bot.id;
              docBtn.addEventListener("click", () => {
                bind(
                  { scope: "document", targetId: documentId, botId: bot.id, documentId },
                  "已为本文关联「" + bot.name + "」。",
                );
              });
              actions.append(docBtn);
            }
            row.append(info, actions);
            listBox.append(row);
          }
        };

        searchInput.addEventListener("input", () => {
          searchQuery = searchInput.value;
          renderBotRows();
        });
        renderBotRows();

        // Create new Bot section
        const createDetails = el("details", "ah-bot-create");
        createDetails.append(el("summary", "", "+ 创建新的领域 Bot"));
        const form = el("form", "ah-bot-form");

        const nameField = el("div", "ah-bot-field");
        const nameId = "ah-bot-new-name-" + Math.random().toString(36).slice(2, 7);
        const nameLabel = el("label", "", "Bot 名称");
        nameLabel.htmlFor = nameId;
        const nameInput = el("input");
        nameInput.id = nameId;
        nameInput.type = "text";
        nameInput.required = true;
        nameInput.maxLength = 60;
        nameInput.value = suggestBotName(topic?.title, documentTitle);
        nameInput.placeholder = "例如：Ontology 导师 / AI 架构专家";
        nameField.append(nameLabel, nameInput);

        const descField = el("div", "ah-bot-field");
        const descId = "ah-bot-new-desc-" + Math.random().toString(36).slice(2, 7);
        const descLabel = el("label", "", "领域定位与教学风格（可选）");
        descLabel.htmlFor = descId;
        const descInput = el("textarea");
        descInput.id = descId;
        descInput.rows = 2;
        descInput.placeholder = "例如：专注本领域的概念澄清、源码对照、反例分析与跨文档记忆积累";
        descField.append(descLabel, descInput);

        const scopeField = el("div", "ah-bot-field");
        scopeField.append(el("label", "", "创建后绑定到"));
        const radios = el("div", "ah-bot-radios");
        const radioName = "ah-scope-" + Math.random().toString(36).slice(2, 7);

        let selectedScope = mode === "topic" ? "topic" : topic ? "topic" : "new-topic";
        const newTopicWrap = el("div", "ah-bot-field");
        const newTopicInput = el("input");
        newTopicInput.type = "text";
        newTopicInput.placeholder = "新知识图谱领域名称（例如：ai-agent-node 架构）";
        newTopicInput.value = suggestTopicTitle(documentTitle);
        newTopicWrap.append(newTopicInput);

        const existingTopicWrap = el("div", "ah-bot-field");
        const existingTopicSelect = el("select");
        for (const item of ctx.allTopics || []) {
          const opt = el("option", "", item.title);
          opt.value = item.id;
          existingTopicSelect.append(opt);
        }
        existingTopicWrap.append(existingTopicSelect);

        const addRadio = (value, labelText) => {
          const wrap = el("label", "ah-bot-radio");
          const input = el("input");
          input.type = "radio";
          input.name = radioName;
          input.value = value;
          input.checked = selectedScope === value;
          input.addEventListener("change", () => {
            selectedScope = value;
            syncScopeInputs();
          });
          wrap.append(input, document.createTextNode(labelText));
          radios.append(wrap);
        };

        if (mode === "topic" && topic) {
          addRadio("topic", "知识图谱领域「" + topic.title + "」（本领域复用）");
        } else {
          if (topic) {
            addRadio("topic", "所属图谱领域「" + topic.title + "」（领域内资料复用）");
          } else {
            addRadio("new-topic", "新建知识图谱领域并绑定（后续同领域资料可复用）");
          }
          addRadio("document", "仅绑定当前文档");
          if (!topic && (ctx.allTopics || []).length > 0) {
            addRadio("existing-topic", "归入已有知识图谱领域并绑定");
          }
        }

        function syncScopeInputs() {
          newTopicWrap.hidden = selectedScope !== "new-topic";
          existingTopicWrap.hidden = selectedScope !== "existing-topic";
        }
        syncScopeInputs();

        scopeField.append(radios, newTopicWrap, existingTopicWrap);

        const formActions = el("div", "ah-bot-form-actions");
        const submitBtn = el("button", "ah-bot-primary", "创建并启用");
        submitBtn.type = "submit";
        submitBtn.disabled = busy;
        formActions.append(submitBtn);

        form.append(nameField, descField, scopeField, formActions);
        form.addEventListener("submit", (event) => {
          event.preventDefault();
          const name = nameInput.value.trim();
          if (!name) return;
          const desc =
            descInput.value.trim() ||
            "专注「" +
              (selectedScope === "new-topic"
                ? newTopicInput.value.trim() || name
                : topic?.title || documentTitle || name) +
              "」领域的 Learn Agent 全能力学习导师 Bot，拥有完整工具、技能、子 Agent、命令行、网络抓取与长期记忆权限，不限制能力；负责结合原文深入讲解、外部调研求证并沉淀领域长期记忆。";
          const bindScope = selectedScope === "existing-topic" ? "topic" : selectedScope;
          const chosenTopicId =
            selectedScope === "existing-topic"
              ? existingTopicSelect.value
              : selectedScope === "topic"
                ? topic?.id
                : undefined;
          createAndBind({
            name,
            title: name,
            description: desc,
            bindScope,
            topicId: chosenTopicId,
            newTopicTitle: selectedScope === "new-topic" ? newTopicInput.value.trim() || name : undefined,
            documentId: mode === "document" ? documentId : undefined,
          });
        });

        createDetails.append(form);
        drawer.append(createDetails);
      }

      if (message) {
        drawer.append(el("p", "ah-bot-msg" + (messageIsError ? " is-error" : ""), message));
      }

      if (mode === "document") {
        const footer = el("div", "ah-bot-footer");
        const localLabel = el("label");
        const localCheckbox = el("input");
        localCheckbox.type = "checkbox";
        localCheckbox.checked = localMode;
        localCheckbox.addEventListener("change", () => {
          localMode = localCheckbox.checked;
          render();
        });
        localLabel.append(localCheckbox, document.createTextNode("临时改用 Learn Agent 本地模型"));
        footer.append(localLabel);
        drawer.append(footer);
      }

      root.append(drawer);
    }

    load();

    return {
      refresh: load,
      getContext: () => ctx,
      isConfigured: () => Boolean(ctx && ctx.configured),
      getRequestOptions: () => (localMode ? { mode: "local" } : {}),
      getActiveLabel: () => {
        if (localMode) return "本地模型";
        if (ctx && ctx.configured && ctx.active) return ctx.active.botName;
        return "助手";
      },
      setLocalMode: (enabled) => {
        localMode = Boolean(enabled);
        render();
      },
      destroy: () => {
        disposed = true;
        root.remove();
      },
    };
  }

  function mountReaderBar(asideEl, options) {
    if (!asideEl) return null;
    const existing = asideEl.querySelector(".ah-bot-bar");
    if (existing) existing.remove();
    const mount = el("div");
    const head = asideEl.querySelector(".panel-head");
    if (head && head.nextSibling) asideEl.insertBefore(mount, head.nextSibling);
    else asideEl.prepend(mount);
    return createBotWidget(mount, {
      mode: "document",
      documentId: options.documentId,
      documentTitle: options.documentTitle,
      onChange: options.onChange,
    });
  }

  function mountGraphCard(container, options) {
    if (!container) return null;
    const card = el("section", "ah-graph-card");
    card.hidden = true;
    const heading = el("h3", "", options.mode === "topic" ? "领域问答 Bot（Agent Home）" : "文档问答 Bot（Agent Home）");
    card.append(heading);
    container.append(card);
    return createBotWidget(card, {
      mode: options.mode || "topic",
      topicId: options.topicId,
      topicTitle: options.topicTitle,
      documentId: options.documentId,
      documentTitle: options.documentTitle,
      onChange: (ctx) => {
        card.hidden = !(ctx && ctx.configured);
        if (options.onChange) options.onChange(ctx);
      },
    });
  }

  return {
    mountReaderBar,
    mountGraphCard,
    postStream,
  };
})();
