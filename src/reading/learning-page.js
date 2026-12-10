async function showSession(keepInput) {
  var id = sessionId;
  var loading;
  if (!keepInput) {
    loading = h("p", "正在打开学习记录…");
    loading.setAttribute("role", "status");
    desk.replaceChildren(loading);
  }
  var message;
  try {
    var response = await readJson(await fetch("/api/learn/sessions/" + encodeURIComponent(id), { cache: "no-store" }));
    if (sessionId !== id) return;
    if (response.ok && response.payload) {
      renderView(response.payload, { keepInput: keepInput });
      return;
    }
    message = response.status === 404 ? "找不到这次学习记录。" : response.text || "暂时无法读取学习记录。";
  } catch {
    message = "连接失败，暂时无法读取学习记录。";
  }
  if (sessionId !== id) return;
  if (keepInput && currentView) {
    showNote(message);
    return;
  }
  var recovery = h("div");
  recovery.className = "actions";
  recovery.append(button("重新打开", function () { showSession(); }), linkButton("回到学习工作台", "/learn", true));
  desk.replaceChildren(h("h1", "学习记录未打开"), h("p", message), recovery);
}

function answerFields() {
  return {
    answer: document.getElementById("answer")?.value,
    thinking: document.getElementById("thinking")?.value,
    confidence: document.querySelector('input[name="confidence"]:checked')?.value,
  };
}

function draftKey(view) {
  if (view.kind === "practice-result") return null;
  return view.promptId || (view.kind === "plan" ? "plan-" + view.revision : null);
}

function readAnswerDraft(view) {
  try {
    var storageKey = "learn-agent/draft/" + view.id;
    var saved = JSON.parse(sessionStorage.getItem(storageKey));
    if (saved && saved.prompt === draftKey(view)) return saved.fields;
    sessionStorage.removeItem(storageKey);
  } catch {}
  return {};
}

desk.addEventListener("input", function (event) {
  if (!currentView || !event.target.matches("#answer, #thinking, input[name=confidence]")) return;
  var prompt = draftKey(currentView);
  if (!prompt) return;
  try {
    sessionStorage.setItem("learn-agent/draft/" + currentView.id, JSON.stringify({ prompt: prompt, fields: answerFields() }));
  } catch {}
});

function renderView(view, options = {}) {
  var previous = currentView;
  var keep = options.keepInput && previous?.id === view.id && previous.kind === view.kind && previous.promptId === view.promptId;
  var input = keep ? answerFields() : readAnswerDraft(view);
  currentView = view;
  sessionId = view.id;
  updateShell("session");
  desk.replaceChildren();
  var focus;
  if (view.kind === "problem") focus = renderProblem(view, input);
  else if (view.kind === "practice-result") focus = renderPracticeResult(view);
  else if (view.kind === "practice-end") focus = renderPracticeEnd(view);
  else focus = renderLesson(view, input);
  focus?.focus({ preventScroll: true });
  if (!keep) window.scrollTo(0, 0);
}

function studyLayout() {
  var layout = h("div");
  layout.className = "study-layout";
  var main = h("div");
  main.className = "study-main";
  var side = h("aside");
  side.className = "study-side";
  side.setAttribute("aria-label", "本课信息");
  layout.append(main, side);
  desk.append(layout);
  return { main: main, side: side };
}

function studyCard(className) {
  var card = h("section");
  card.className = "study-card " + (className || "");
  return card;
}

function renderLesson(view, input) {
  var framed = screenFrame(view.kind);
  desk.append(framed.head, framed.steps);
  var layout = studyLayout();
  var main = layout.main;
  var side = layout.side;
  void window.LearnTopics.forSession(side, view.id);
  var plan = view.plan;
  var explanation = view.kind === "check" || view.kind === "repair" ? view.explanation : "";
  var focus;
  var actions = h("div");
  actions.className = "actions study-actions";

  if (view.kind === "plan") {
    var route = renderPlan(plan, view);
    main.append(route);
    var planActions = studyCard("plan-actions");
    var lastTurn = view.transcript?.at(-1);
    if (view.requiresPlanConfirmation) {
      var confirmation = h("h2", "确认这次路线调整");
      planActions.append(confirmation, renderMarkdownBlock(lastTurn?.text || "这次调整会影响路线中已会的知识点。", { compact: true }).node);
      actions.append(button("确认调整", function () { sendAction(view, { type: "revise", text: "确认" }); }));
      actions.append(button("按原路线开始", function () { sendAction(view, { type: "continue" }); }, true));
      focus = focusable(confirmation);
    } else {
      if (lastTurn?.role === "tutor" && lastTurn.text !== plan.changeReason) planActions.append(renderMarkdownBlock(lastTurn.text, { compact: true }).node);
      var continueButton = button("按这条路线开始", function () { sendAction(view, { type: "continue" }); });
      var reviseBox = h("details");
      reviseBox.className = "study-disclosure";
      reviseBox.open = Boolean(input.answer);
      reviseBox.append(h("summary", "想调整学习路线？"));
      var revise = appendField(reviseBox, "answer", "希望怎样调整？", 2, input.answer);
      var requestChange = submitButton("修改计划", function () {
        if (!revise.value.trim()) { revise.focus(); return showNote("写下希望调整的内容。"); }
        sendAction(view, { type: "revise", text: revise.value });
      }, true);
      reviseBox.append(requestChange);
      planActions.append(continueButton, reviseBox);
      focus = route;
    }
    if (actions.childElementCount) planActions.append(actions);
    main.append(planActions);
  } else if (view.kind === "lesson-end") {
    var complete = studyCard("lesson-summary");
    var heading = h("h2", view.claimsSaved ? "本课知识已保存" : "本课小结");
    complete.append(heading);
    if (plan) complete.append(renderPlan(plan, view));
    var originals = renderSources(view, false);
    if (originals) complete.append(originals);
    if (!view.claimsSaved) actions.append(button("保存本课命题", function () { sendAction(view, { type: "save-claims" }); }));
    if (view.practicePropositionIds?.length && view.claimsSaved) {
      actions.append(button("开始练习", function () { startPractice(view.practicePropositionIds); }));
    }
    if (view.claimsSaved) actions.append(linkButton("查看知识图谱", "/learn?tab=knowledge", true));
    complete.append(actions);
    main.append(complete);
    focus = focusable(heading);
  } else {
    var current = studyCard("lesson-question");
    var question = displayTurn({ role: "tutor", text: view.prompt }, plan, true);
    if (explanation) {
      var concept = h("div");
      concept.className = "step-explanation";
      concept.append(h("h2", view.kind === "repair" ? "回顾上一步的讲解" : "这一步的讲解"), renderMarkdownBlock(explanation, { compact: true }).node);
      var sources = renderSources(view, false);
      if (sources) concept.append(sources);
      current.append(concept);
      focus = focusable(concept);
    }
    current.append(question);
    var composer = h("div");
    composer.className = "composer";
    var answer = appendField(composer, "answer", "我的回答", 3, input.answer);
    answer.placeholder = "写下你的想法…";
    var reasoning = renderReasoning(
      view.kind === "probe" ? "补充理由和把握程度（可选）" : "写下思考过程与把握度（可选）",
      input,
      view.kind !== "probe",
    );
    var thinking = reasoning.thinking;
    var confidence = reasoning.confidence;
    composer.append(reasoning.node);
    var submitLabel = { probe: "提交回答", predict: "提交预测", check: "提交回答", repair: "提交回答" }[view.kind];
    actions.append(submitButton(submitLabel, function () {
      sendAnswer(view, answer.value, thinking.value, confidence.querySelector(":checked")?.value);
    }));
    if (view.kind !== "probe") {
      var split = button("拆细这一步", function () {
        var req = { type: "split-step", promptId: view.promptId };
        var detail = (thinking.value || "").trim() || (answer.value || "").trim();
        if (detail) req.text = detail;
        sendAction(view, req);
      }, true);
      split.className = "quiet split-step";
      actions.append(split);
    }
    composer.append(actions);
    current.append(composer);
    main.append(current);
    focus = focus || question;
  }
  main.append(appendNote());
  appendHistory(main, view, explanation);
  var context = studyCard("lesson-context");
  context.append(h("h2", "本课目标"), h("p", view.goal));
  if (view.readingOrigin) {
    var origin = view.readingOrigin;
    var rereadHref = origin.documentId.startsWith("clip-")
      ? "/learn?" + new URLSearchParams({ tab: "library", clip: origin.documentId, session: view.id }).toString()
      : "/?" + new URLSearchParams({ doc: origin.documentId, page: String(origin.page), session: view.id }).toString();
    window.ChapterNotes.remember(origin.documentId, origin.page);
    context.append(linkButton("重读 · " + origin.chapterTitle, rereadHref, true));
    context.append(
      linkButton(
        origin.documentId.startsWith("clip-") ? "在图谱中查看剪藏" : "本章知识图谱",
        origin.documentId.startsWith("clip-")
          ? window.LearnTopics.mapUrl(null, origin.documentId)
          : window.ChapterNotes.mapHref(origin.documentId, origin.page),
        true,
      ),
    );
  }
  side.append(context);
  if (view.priorContext && view.priorContext.length) side.append(renderPriorContext(view.priorContext));
  if (plan && view.kind !== "plan" && view.kind !== "lesson-end") side.append(renderPlan(plan, view));
  side.append(linkButton("回到学习工作台", "/learn", true));
  return focus;
}

function appendHistory(parent, view, explanation) {
  var turns = (view.transcript || []).slice();
  if (view.prompt && turns.at(-1)?.role === "tutor" && turns.at(-1).text === view.prompt) turns.pop();
  var excluded = [explanation, view.plan?.changeReason].filter(Boolean);
  for (var text of excluded) {
    var index = turns.findLastIndex(function (turn) { return turn.role === "tutor" && turn.text === text; });
    if (index !== -1) turns.splice(index, 1);
  }
  if (!turns.length) return;
  var details = h("details");
  details.className = "study-history";
  details.append(h("summary", "回看课堂对话（" + turns.length + "）"));
  var conversation = h("div");
  conversation.className = "conversation";
  for (var turn of turns) conversation.append(displayTurn(turn, view.plan));
  details.append(conversation);
  parent.append(details);
}

function displayTurn(turn, plan, question) {
  var message = turn.text;
  if (turn.role === "learner" && message.startsWith("已会 ")) {
    var node = plan?.nodes.find(function (item) { return item.id === message.slice(3); });
    if (node) message = "我已经会「" + node.label + "」了。";
  }
  var entry = h("article");
  entry.className = "turn " + turn.role + (question ? " current-question" : "");
  var author = h("span", question ? "当前问题" : turn.role === "learner" ? "我" : "学习导师");
  author.className = "speaker";
  entry.append(
    author,
    question ? h("h2", message) : turn.role === "tutor" ? renderMarkdownBlock(message, { compact: true }).node : h("p", message),
  );
  return focusable(entry);
}

function renderReasoning(summary, input, compact) {
  var box = h("details");
  box.className = "study-disclosure" + (compact ? " compact" : "");
  box.open = Boolean(input.thinking || input.confidence);
  box.append(h("summary", summary));
  var thinking = appendField(box, "thinking", "我是怎么想的", 2, input.thinking);
  var confidence = renderConfidence(input.confidence);
  box.append(confidence);
  return { node: box, thinking: thinking, confidence: confidence };
}

function renderConfidence(selected) {
  var group = h("fieldset");
  group.className = "confidence";
  group.append(h("legend", "把握（可不选）"));
  var choices = h("div");
  for (var [value, text] of [["low", "低"], ["medium", "中"], ["high", "高"]]) {
    var label = h("label");
    var option = h("input");
    option.type = "radio";
    option.name = "confidence";
    option.value = value;
    option.checked = selected === value;
    label.append(option, h("span", text));
    choices.append(label);
  }
  group.append(choices);
  return group;
}

function renderProblem(view, input) {
  var framed = screenFrame("problem");
  desk.append(framed.head, framed.steps);
  var card = studyCard("practice-sheet");
  var prompt = h("h2", view.prompt);
  prompt.className = "problem-prompt";
  card.append(prompt);
  if (view.hint) {
    var hint = h("div");
    hint.className = "step-explanation practice-hint";
    hint.append(h("h3", "提示"), renderMarkdownBlock(view.hint, { compact: true }).node);
    card.append(hint);
  }
  var field = appendField(card, "answer", "我的思路", 4, input.answer);
  field.placeholder = "写下解题过程或判断依据…";
  var reasoning = renderReasoning("记录思路与把握度（可选）", input, true);
  card.append(reasoning.node);
  var actions = h("div");
  actions.className = "actions study-actions";
  actions.append(submitButton("提交回答", function () {
    sendAnswer(view, field.value, reasoning.thinking.value, reasoning.confidence.querySelector(":checked")?.value);
  }));
  if (!view.hint) {
    actions.append(button("给我提示", function () {
      var request = { type: "hint", promptId: view.promptId };
      if (field.value.trim()) request.answer = field.value;
      if (reasoning.thinking.value.trim()) request.thinking = reasoning.thinking.value;
      sendAction(view, request);
    }, true));
  }
  actions.append(button("我想不起来", function () { sendAnswer(view, "我想不起来", reasoning.thinking.value); }, true));
  card.append(actions);
  desk.append(card);
  card.append(appendNote());
  var exits = h("div");
  exits.className = "actions study-exits";
  exits.append(linkButton("稍后继续", "/learn", true));
  exits.append(button("结束本轮练习", function () { sendAction(view, { type: "abandon" }); }, true));
  desk.append(exits);
  return focusable(prompt);
}

function renderPracticeResult(view) {
  var resultTitle = view.passed ? (view.assisted ? "借助提示做对了" : "这题独立完成了") : "这题还有一个卡点";
  var framed = screenFrame("practice-result", resultTitle);
  desk.append(framed.head, framed.steps);
  var layout = studyLayout();
  layout.side.setAttribute("aria-label", "本题记录");
  var result = studyCard("practice-result");
  var heading = h("h2", "这次的反馈");
  result.append(heading);
  var calibration = renderCalibration(view.calibration);
  if (calibration) result.append(calibration);
  result.append(renderMarkdownBlock(view.feedback, { compact: true }).node);
  var solution = h("div");
  solution.className = "step-explanation";
  solution.append(h("h3", "参考解法"), renderMarkdownBlock(view.solution, { compact: true }).node);
  result.append(solution);
  var sources = renderSources(view, true);
  if (sources) result.append(sources);
  var actions = h("div");
  actions.className = "actions study-actions";
  actions.append(button(view.hasNextProblem === false ? "结束本轮练习" : "下一题", function () { sendAction(view, { type: "next" }); }));
  if (!view.passed && view.propositionId) {
    actions.append(linkButton("针对卡点学一课", "/learn?target=" + encodeURIComponent(view.propositionId), true));
  }
  result.append(actions);
  layout.main.append(result, appendNote());
  var recap = studyCard("lesson-context");
  recap.append(h("h2", "题目回顾"), h("p", view.prompt), h("h3", "我的回答"), h("p", view.answer));
  layout.side.append(recap, linkButton("回到学习工作台", "/learn", true));
  return focusable(heading);
}

function renderCalibration(tag) {
  if (tag === "overconfident") {
    var alert = h("p", "高把握答错 · 优先纠偏");
    alert.className = "calibration-callout overconfident";
    alert.setAttribute("role", "note");
    return alert;
  }
  if (tag === "fragile") {
    var tip = h("p", "低把握通过 · 建议隔日再巩固");
    tip.className = "calibration-callout fragile";
    tip.setAttribute("role", "note");
    return tip;
  }
  return null;
}

function renderPriorContext(items) {
  var box = h("details");
  box.className = "study-card prior-context";
  box.append(h("summary", "已复用的图谱前置（" + items.length + "）"));
  var list = h("ul");
  for (var item of items) {
    var row = h("li");
    var status = h("span", statusNames[item.status] || "待验证");
    status.className = "prior-status " + item.status;
    row.append(h("span", item.text), status);
    list.append(row);
  }
  box.append(list);
  return box;
}

function renderPracticeEnd(view) {
  var framed = screenFrame("practice-end");
  desk.replaceChildren(framed.head, framed.steps);
  var results = view.roundResults || [];
  var review = studyCard("practice-sheet round-review");
  review.append(h("h2", "本轮作答记录"));
  var retryIds = new Set();
  if (results.length) {
    var list = h("ul");
    for (var result of results) {
      var item = h("li");
      var status = result.passed ? (result.assisted ? "提示后完成" : "独立完成") : "待巩固";
      var label = h("span", status);
      label.className = result.passed && !result.assisted ? "round-status" : "round-status review-again";
      item.append(h("span", result.prompt), label);
      list.append(item);
      if (!result.passed || result.assisted) retryIds.add(result.propositionId);
    }
    review.append(list);
  } else {
    review.append(h("p", "这轮还没有可回顾的作答记录。"));
  }
  var actions = h("div");
  actions.className = "actions study-actions";
  if (retryIds.size) actions.append(button("再练需要巩固的知识点", function () { startPractice([...retryIds]); }));
  actions.append(linkButton("再选一组", "/learn?tab=practice", retryIds.size > 0), linkButton("回到学习工作台", "/learn", true));
  review.append(actions);
  desk.append(review);
  review.append(appendNote());
  return focusable(framed.title);
}

var planStates = { held: "已会", pending: "待学", current: "正在学", checked: "已检验" };

function renderPlan(plan, view) {
  var numbersOnly = view.kind === "predict";
  var route = studyCard("lesson-route");
  route.setAttribute("aria-label", "学习路线");
  var title = h("h2", view.kind === "lesson-end" ? "本课知识点" : "学习路线");
  route.append(title);
  if (plan.changeReason && view.kind === "plan") route.append(renderMarkdownBlock(plan.changeReason, { compact: true }).node);
  var list = h("ol");
  var nodes = new Map(plan.nodes.map(function (node) { return [node.id, node]; }));
  var ordered = new Set();
  function appendNode(node) {
    if (ordered.has(node.id)) return;
    ordered.add(node.id);
    node.prerequisiteIds.forEach(function (id) { if (nodes.has(id)) appendNode(nodes.get(id)); });
    var item = h("li");
    var mark = h("div");
    mark.className = "route-node " + node.state;
    if (node.state === "current") mark.setAttribute("aria-current", "step");
    var step = String(list.children.length + 1);
    var label = numbersOnly ? "第 " + step + " 步" : node.label;
    var name = h("span", label);
    name.className = "route-label";
    var state = h("span", planStates[node.state]);
    state.className = "route-state";
    mark.append(name, state);
    if (node.reused) {
      var reused = h("span", "图谱已掌握");
      reused.className = "route-reused";
      reused.title = "来自之前学习保存的图谱，不是本课检验";
      mark.append(reused);
    }
    if (!numbersOnly && node.prerequisiteIds.length) {
      var labels = node.prerequisiteIds.filter(function (id) { return nodes.has(id); })
        .map(function (id) { return nodes.get(id).label; });
      if (labels.length) {
        var prior = h("span", "前置知识 · " + labels.join("、"));
        prior.className = "route-prerequisites";
        mark.append(prior);
      }
    }
    if (view.kind === "plan" && !view.requiresPlanConfirmation && node.state === "pending") {
      var held = button("我会了", function () { sendAction(view, { type: "revise", text: "已会 " + node.id }); }, true);
      held.setAttribute("aria-label", "我会了 " + label);
      mark.append(held);
    }
    item.append(mark);
    list.append(item);
  }
  plan.nodes.forEach(appendNode);
  route.append(list);
  return focusable(route);
}

function renderSources(view, settled) {
  var sources = Array.isArray(view.sources) ? view.sources : [];
  if (sources.length === 0) return null;
  var box = h("div");
  box.className = "actions source-links";
  for (var source of sources) {
    if (!source.openable) {
      box.append(h("span", "原文无法打开"));
      continue;
    }
    var href = settled
      ? "/learn/source?session=" + encodeURIComponent(view.id) + "&problem=" + encodeURIComponent(view.promptId) + "&annotation=" + encodeURIComponent(source.annotationId)
      : source.documentId.startsWith("clip-")
        ? "/learn?" + new URLSearchParams({ tab: "library", clip: source.documentId, at: source.annotationId, session: view.id }).toString()
        : "/?doc=" + encodeURIComponent(source.documentId) + "&page=" + encodeURIComponent(String(source.page)) + "&at=" + encodeURIComponent(source.annotationId) + "&session=" + encodeURIComponent(view.id);
    var link = linkButton("读原文", href, true);
    if (source.quote) link.title = source.quote;
    link.append(h("span", "《" + source.title + "》" + (source.chapterTitle || ("第 " + source.page + " 页"))));
    box.append(link);
  }
  return box;
}

function appendField(parent, id, name, rows, value) {
  var label = h("label", name);
  label.htmlFor = id;
  var field = h("textarea");
  field.id = id;
  field.rows = rows;
  field.value = value || "";
  var composing = false;
  field.addEventListener("compositionstart", function () { composing = true; });
  field.addEventListener("compositionend", function () { composing = false; });
  field.addEventListener("keydown", function (event) {
    if (event.key !== "Enter" || event.shiftKey || composing || event.isComposing || event.keyCode === 229) return;
    var submit = desk.querySelector("[data-submit]");
    if (!submit) return;
    event.preventDefault();
    submit.click();
  });
  parent.append(label, field);
  return field;
}

function submitButton(label, onClick, quiet) {
  var submit = button(label, onClick, quiet);
  submit.setAttribute("data-submit", "true");
  return submit;
}

async function sendAnswer(view, answer, thinking, confidence) {
  if (!answer.trim()) {
    document.getElementById("answer")?.focus();
    showNote("先写下你的回答。");
    return;
  }
  var action = { type: "answer", promptId: view.promptId, answer: answer };
  if (thinking?.trim()) action.thinking = thinking;
  if (confidence) action.confidence = confidence;
  await sendAction(view, action);
}

async function sendAction(view, action) {
  var path = "/api/learn/sessions/" + encodeURIComponent(view.id) + "/actions";
  var response = await post(path, { requestId: requestId(), revision: view.revision, ...action });
  if (!response || currentView !== view) return;
  if (!response.ok || !response.payload) {
    if (response.status === 409) {
      await showSession(true);
      if (sessionId === view.id) {
        var message = response.text === "页面已经旧了" ? "这次学习在其他页面有更新，已打开当前进度。" : response.text;
        showNote(message || "当前进度已更新。");
      }
      return;
    }
    showNote(response.text || "这一步未完成，请重试。");
    return;
  }
  renderView(response.payload, { keepInput: action.type === "hint", afterAction: true });
}

async function post(path, body) {
  if (busy) return null;
  busy = true;
  var buttons = Array.from(desk.querySelectorAll("button:enabled"));
  var fields = Array.from(desk.querySelectorAll("textarea:not([readonly])"));
  buttons.forEach(function (item) { item.disabled = true; });
  fields.forEach(function (field) { field.readOnly = true; });
  var pending = {
    answer: "正在阅读你的回答…", hint: "正在打开提示…", revise: "正在调整学习路线…",
    "split-step": "正在拆细这一步…", "save-claims": "正在保存本课知识…", next: "正在准备下一步…", abandon: "正在结束本轮练习…",
  }[body.type] || (body.mode === "practice" ? "正在准备练习题…" : "正在准备课堂…");
  var note = activeFeedbackNode();
  note.textContent = pending;
  note.dataset.pending = "true";
  desk.setAttribute("aria-busy", "true");
  try {
    return await readJson(await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      cache: "no-store",
      body: JSON.stringify(body),
    }));
  } catch {
    if (note.isConnected) note.textContent = "连接失败，请重试。";
    return null;
  } finally {
    busy = false;
    if (note.textContent === pending) note.textContent = "";
    delete note.dataset.pending;
    buttons.forEach(function (item) { item.disabled = false; });
    fields.forEach(function (field) { field.readOnly = false; });
    desk.removeAttribute("aria-busy");
  }
}

function appendNote() {
  var note = h("p");
  note.id = "feedback";
  note.className = "note";
  note.setAttribute("role", "status");
  desk.append(note);
  return note;
}

function activeFeedbackNode() {
  var primary = document.getElementById("feedback");
  if (primary && !primary.closest("[hidden]")) return primary;
  var visible = Array.from(desk.querySelectorAll(".review-feedback, .note")).find(function (el) {
    return !el.closest("[hidden]");
  });
  return visible || primary || appendNote();
}

function showNote(text) {
  var note = activeFeedbackNode();
  note.textContent = text;
}

function focusable(node) {
  node.tabIndex = -1;
  return node;
}

function linkButton(label, href, quiet) {
  var node = h("a", label);
  node.href = href;
  node.className = quiet ? "quiet button" : "button";
  return node;
}

window.addEventListener("popstate", function () { boot(); });
window.addEventListener("pagehide", function (event) {
  if (event.persisted && currentView?.kind === "practice-result") desk.replaceChildren();
});
window.addEventListener("pageshow", function (event) {
  if (event.persisted) boot();
});
boot();
