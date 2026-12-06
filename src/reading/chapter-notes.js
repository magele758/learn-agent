"use strict";

window.ChapterNotes = (() => {
  // Common documentation vocabulary carries little evidence for a chapter-to-note relationship.
  const ignored = new Set(("a an the this that it is are be been being will can all its as at to in on of off " +
    "and or for from not are you your yours who which how why when what with without within into by has have " +
    "does do use uses using used get want if then more also no out over would may most we their they there here " +
    "each once only one first new next other need some example examples guide docs documentation developer " +
    "manual overview introduction getting started read write before after run keep add let create learn " +
    "data make available own type provide see start end take input output through two both setting settings " +
    "different work works same such below above following about specific every any another like part user " +
    "method tool what must than up put returns page section information project note notes " +
    "finding just earlier harder already convinced installation environment local begin inside finding " +
    "correct find change path history back says before authors need name into copy chapter job part " +
    "format show says tells ask take runs background behind theory want one two head loop there " +
    "some have doing gets terms resulting provide allow apply given through ").split(/\s+/));
  const common = new Set(["ai", "agent", "code", "model", "test", "state", "system", "learning", "application",
    "browser", "service", "file", "workflow", "interface", "function", "memory", "server", "language"]);
  // Canonical bilingual terms let an English chapter connect to Chinese technical notes.
  const concepts = new Map([
    ["基于属性的测试", /property[- ]based (?:test|check)|基于(?:属性|性质)的?测试|属性测试|性质测试/iu],
    ["用户界面", /user interfaces?|用户界面|界面测试|UI[ -]?(?:test|测试)/iu],
    ["浏览器自动化", /browser automation|automated browser|浏览器自动化|自动化浏览器/iu],
    ["自动化测试", /(?:automated|automatic) test|test automation|自动化测试|测试自动化/iu],
    ["持续集成", /continuous integration|持续集成|\bCI\b/iu],
    ["强化学习", /reinforcement learning|强化学习/iu],
    ["编码智能体", /coding agents?|code agents?|编程智能体|编码智能体|代码智能体/iu],
    ["智能体框架", /agent harness|harness engineering|智能体框架|智能体工程/iu],
    ["模型评估", /model evaluation|模型评估|模型评测/iu],
    ["回归测试", /regression tests?|回归测试/iu],
  ]);
  const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("zh", { granularity: "word" }) : null;
  const cache = new WeakMap();
  const lastKey = "learn-agent:last-web-chapter";
  function words(text, chinese = true) {
    const normalized = String(text || "").normalize("NFKC").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
    const parts = normalized.match(/[a-z][a-z0-9]+|[\p{Script=Han}]+/gu) || [];
    const result = [];
    for (const [label, pattern] of concepts)
      if (pattern.test(normalized)) result.push("topic:" + label);
    for (let part of parts) {
      if (/^[a-z]/.test(part)) {
        if (part.length > 4 && part.endsWith("ies")) part = part.slice(0, -3) + "y";
        else if (part.length > 4 && /[^s]s$/.test(part)) part = part.slice(0, -1);
        if (part === "testing" || part === "tested") part = "test";
        if (part === "training") part = "train";
        if (!ignored.has(part)) result.push(part);
      } else if (!chinese) continue;
      else if (segmenter) {
        for (const word of segmenter.segment(part)) if (word.isWordLike && word.segment.length > 1) result.push(word.segment);
      } else if (part.length > 1) result.push(part);
    }
    return result;
  }
  function locator(text) {
    try {
      const url = new URL(text);
      return url.origin + url.pathname.replace(/\/$/, "");
    } catch { return ""; }
  }
  function indexNotes(notes, chinese) {
    let byLanguage = cache.get(notes);
    if (!byLanguage) { byLanguage = new Map(); cache.set(notes, byLanguage); }
    if (byLanguage.has(chinese)) return byLanguage.get(chinese);
    const postings = new Map();
    const urls = new Map();
    for (const [i, note] of notes.entries()) {
      for (const value of note.urls || []) {
        const key = locator(value);
        if (!key) continue;
        if (!urls.has(key)) urls.set(key, []);
        urls.get(key).push(i);
      }
      const weights = new Map();
      for (const [fields, weight] of [
        [[note.title, ...(note.aliases || []), ...(note.tags || [])], 3],
        [(note.headings || []).slice(0, 32), 1.6],
        [note.terms || [], 1],
      ]) {
        for (const term of words(fields.join("\n"), chinese)) if (!weights.has(term)) weights.set(term, weight);
      }
      for (const [term, weight] of weights) {
        if (!postings.has(term)) postings.set(term, []);
        postings.get(term).push([i, weight]);
      }
    }
    const value = { postings, urls };
    byLanguage.set(chinese, value);
    return value;
  }
  function match(notes, chapter, bookTitle) {
    if (!notes?.length || !chapter) return [];
    const { postings, urls } = indexNotes(notes, /[\p{Script=Han}]/u.test(chapter.title + (chapter.excerpt || "")));
    const query = new Map();
    const title = new Set(words(chapter.title));
    const brand = new Set(words(bookTitle).filter(t => !common.has(t)));
    const excerptTerms = words(chapter.excerpt);
    const repeats = new Map();
    for (const term of excerptTerms) repeats.set(term, (repeats.get(term) || 0) + 1);
    const repeated = [...repeats].filter(([term, count]) => count >= 2 && !common.has(term)).map(([term]) => term);
    const subheads = new Set(words(chapter.headings?.join(" ")));
    const fields = [[excerptTerms, 1], [repeated, 1.8], [words(chapter.path?.join(" ")), 1.4],
      [words(chapter.headings?.join(" ")), 1.8], [[...brand], 2.3], [[...title], 3.2]];
    for (const [terms, weight] of fields)
      for (const term of terms) query.set(term, Math.max(query.get(term) || 0, weight));
    const candidates = new Map();
    for (const [term, weight] of query) {
      const entries = postings.get(term);
      if (!entries?.length) continue;
      const rarity = Math.min(5, Math.max(0.5, Math.log((notes.length + 1) / entries.length)));
      const significance = weight * rarity * (term.startsWith("topic:") ? 2.1 : common.has(term) ? 0.42 : 1);
      for (const [i, noteWeight] of entries) {
        if (!candidates.has(i)) candidates.set(i, []);
        candidates.get(i).push({ term, strength: significance * noteWeight, noteWeight });
      }
    }
    const exact = new Set(urls.get(locator(chapter.url)) || []);
    for (const i of exact) if (!candidates.has(i)) candidates.set(i, []);
    const matches = [];
    for (const [i, hits] of candidates) {
      hits.sort((a, b) => b.strength - a.strength);
      const notable = hits.filter(h => !common.has(h.term));
      const namedBook = hits.some(h => brand.has(h.term));
      const headline = notable.some(h => title.has(h.term) && h.noteWeight >= 1.6);
      const sharedConcepts = hits.filter(h => h.term.startsWith("topic:"));
      const anchored = notable.some(h => h.noteWeight >= 1.6 && (subheads.has(h.term) || repeated.includes(h.term)));
      const bookOnly = namedBook && !headline && !sharedConcepts.length && !anchored;
      const introductory = !title.size || [...title].every(term => brand.has(term) || common.has(term));
      if (!exact.has(i) && bookOnly && !introductory) continue;
      const keyHits = hits.filter(h => h.noteWeight >= 1.6);
      const score = hits.slice(0, 6).reduce((total, h, rank) => total + h.strength / (1 + rank * 0.35), 0);
      if (!exact.has(i) && !(namedBook || headline ||
          sharedConcepts.some(h => h.term === "topic:基于属性的测试") ||
          (sharedConcepts.length && notable.length >= 2 && score >= 20) ||
          (anchored && notable.length >= 2 && keyHits.length >= 2 && score >= 30))) continue;
      const bookTerms = hits.filter(h => brand.has(h.term));
      const reasonTerms = [...new Set([...bookTerms, ...sharedConcepts, ...hits].map(h => h.term.replace(/^topic:/, "")))].slice(0, 3);
      matches.push({ note: notes[i], score: score + (exact.has(i) ? 1000 : 0) + (namedBook ? (introductory ? 64 : 28) : 0) + (headline ? 16 : 0),
        reason: exact.has(i) ? "笔记引用了本章原文" : bookOnly ? "笔记提及同一项目 · " + bookTerms[0].term : "共同主题 · " + reasonTerms.join("、") });
    }
    return matches.sort((a, b) => b.score - a.score || a.note.path.localeCompare(b.note.path)).slice(0, 4);
  }
  function mapHref(doc, page) {
    return "/learn?" + new URLSearchParams({ tab: "knowledge", doc, page: String(page) });
  }
  function remember(doc, page) {
    try { localStorage.setItem(lastKey, JSON.stringify({ doc, page })); } catch {}
  }
  function recent() {
    try { return JSON.parse(localStorage.getItem(lastKey)); } catch { return null; }
  }
  return { match, mapHref, remember, recent, lastKey };
})();
