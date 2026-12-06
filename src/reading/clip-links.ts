import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { withVaultLock } from "./obsidian-lock.ts";
import { StudyError } from "../session/lesson-types.ts";
import { documentPath, loadDocument } from "./import-pdf.ts";
import { clipUrl, listClips, type Clip } from "./clips.ts";

export interface ClipLinkTopic {
  id: string;
  title: string;
  documentIds: string[];
  vault?: string;
  notePaths?: string[];
  terms?: string[];
  goal?: string;
}
export type ClipLinkStatus = "pending" | "confirmed" | "dismissed";
export interface ClipEvidence {
  label: string;
  quote: string;
  url: string;
}
export interface ClipLink {
  id: string;
  clipId: string;
  targetKind: "topic" | "note";
  targetId: string;
  targetTitle: string;
  topicIds: string[];
  status: ClipLinkStatus;
  reason: string;
  evidence: ClipEvidence[];
  createdAt: string;
  historical?: boolean;
}
interface IndexedNote {
  path: string;
  title: string;
  aliases: string[];
  tags: string[];
  headings: string[];
  terms: string[];
  urls: string[];
}
interface Vault {
  vault: string;
  notes: IndexedNote[];
}
interface ResourcePage {
  url?: string;
  reader: string;
  title: string;
  headings: string[];
}
interface Resource {
  id: string;
  title: string;
  pages: ResourcePage[];
}
interface Corpus {
  revision: string;
  vault: Vault;
  resources: Map<string, Resource>;
}
interface Field extends ClipEvidence {
  weight: number;
}
interface Target {
  kind: ClipLink["targetKind"];
  id: string;
  title: string;
  vault: string;
  topicIds: string[];
}
interface Candidate {
  target: Target;
  hits: Map<string, Field>;
  reference?: ClipEvidence;
}
interface Ranked {
  link: ClipLink;
  score: number;
}
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
const storage = (dir: string) => path.join(dir, "data", "learning-clips", "relations");
const clipIdPattern = /^clip-[a-f\d]{24}$/;

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch (error) {
    if (!missing(error)) throw error;
  }
}
async function writeJson(file: string, value: unknown) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + randomUUID();
  try {
    await writeFile(tmp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
}
async function stamp(file: string) {
  try {
    const info = await stat(file, { bigint: true });
    return [info.ino, info.size, info.ctimeNs].join("-");
  } catch (error) {
    if (!missing(error)) throw error;
    return "";
  }
}
function canonical(raw: string) {
  try {
    const u = new URL(raw);
    if (!["http:", "https:"].includes(u.protocol)) return "";
    u.hash = "";
    for (const key of [...u.searchParams.keys()])
      if (/^(utm_|gclid$|fbclid$)/i.test(key)) u.searchParams.delete(key);
    u.searchParams.sort();
    u.pathname = u.pathname.replace(/\/+$/, "");
    return u.href;
  } catch {
    return "";
  }
}
const corpora = new Map<string, { key: string; promise: Promise<Corpus> }>();
async function corpus(dir: string, topics: ClipLinkTopic[]) {
  const vaultFile = path.join(dir, "data", "obsidian", "index.json");
  const ids = [...new Set(topics.flatMap((t) => t.documentIds))]
    .filter((id) => /^[\w-]{1,100}$/.test(id))
    .sort();
  const stamps = await Promise.all([stamp(vaultFile), ...ids.map((id) => stamp(documentPath(dir, id)))]);
  const key = digest(JSON.stringify(["clip-links-v5", topics, stamps]));
  if (corpora.get(dir)?.key === key) return corpora.get(dir)!.promise;
  const promise = (async () => {
    const [vault, docs] = await Promise.all([
      readJson<Vault>(vaultFile),
      Promise.all(
        ids.map(async (id, i) => {
          if (!stamps[i + 1]) return null;
          const d = await loadDocument(dir, id);
          const pages: ResourcePage[] =
            d.kind === "web"
              ? d.pages.map((p) => ({
                  url: p.url,
                  title: p.title,
                  reader: "/?" + new URLSearchParams({ doc: id, page: String(p.page) }),
                  headings: p.blocks
                    .filter((b) => b.kind === "heading")
                    .map((b) => b.text)
                    .slice(0, 48),
                }))
              : d.kind === "markdown"
                ? [
                    {
                      url: "",
                      title: d.title,
                      reader: "/?" + new URLSearchParams({ doc: id }),
                      headings: d.headings.map((h) => h.text).slice(0, 48),
                    },
                  ]
                : [];
          return { id, title: d.title, pages };
        }),
      ),
    ]);
    const resources = new Map(docs.flatMap((d) => (d ? [[d.id, d] as const] : [])));
    return { revision: key, vault: vault || { vault: "", notes: [] }, resources };
  })();
  corpora.set(dir, { key, promise });
  try {
    return await promise;
  } catch (error) {
    if (corpora.get(dir)?.promise === promise) corpora.delete(dir);
    throw error;
  }
}

// Section labels and grammatical parts of compounds carry no topical evidence on their own.
// A complete term such as “property-based testing” remains a candidate through the phrase dictionary.
const ignored = new Set(
  (
    "an as at be been being by did do does done each even he her here him his if in is it its me my of off on or out our over per she so than these to too up us we why yet you basic direct way indicate facilities indicate particular facility whether generally " +
    "intro introduction preface foreword summary appendix conclusion contents background base based related overview " +
    "引言 前言 导言 序言 简介 概述 入门 附录 目录 总结 基于 相关 " +
    "about after against all also and another any are around available before between both " +
    "but can could chapter common content data define defines development different document does each example " +
    "first for form from general given guide have how identify including information into itself kind language " +
    "local make manual may method methods might most more new not note notes one only other our overview part " +
    "possible provide provided provides project related section see set several should shows simple some such system " +
    "take than that the their them then there these they this those through tool tools two under use used useful " +
    "user uses using web what when where which while who why will with without would your " +
    "我们 他们 这个 那个 这些 那些 一个 可以 使用 帮助 记录 学习 资料 课题 内容 页面 阅读 文档 相关 如何 如何使用 介绍 什么 一些 " +
    "需要 因为 如果 通过 没有 具有 表示 定义 问题 已经 其中 方式 方法 以及 情况 其他 有关 模型 数据 分析 实践 系统"
  ).split(/\s+/),
);
const uninformative = new Set(
  "application class classes code control domain entity file finding graph model process property range resource service software state structure subject technology test types type value 系统 测试 结构 信息 笔记 原文 提取".split(
    " ",
  ),
);
const dictionary: Record<string, string[]> = {
  ontology: ["ontology", "ontologies", "本体", "本体论", "本体建模"],
  rdf: ["rdf", "资源描述框架"],
  rdfs: ["rdfs", "rdf schema"],
  owl: ["owl", "web ontology language", "网络本体语言"],
  shacl: ["shacl", "shapes constraint language"],
  sparql: ["sparql"],
  "property-based testing": [
    "property-based testing",
    "property based testing",
    "基于性质的测试",
    "基于属性的测试",
    "属性测试",
    "性质测试",
  ],
  "knowledge graph": ["knowledge graph", "knowledge graphs", "知识图谱"],
  "reinforcement learning": ["reinforcement learning", "强化学习"],
  "browser automation": ["browser automation", "浏览器自动化"],
  "semantic web": ["semantic web", "语义网"],
};
const aliasOf = new Map(
  Object.entries(dictionary).flatMap(([key, arr]) => arr.map((a) => [a, key] as const)),
);
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const normalize = (s: string) => s.normalize("NFKC").toLowerCase();
function singular(w: string) {
  if (w.length > 4 && w.endsWith("ies")) return w.slice(0, -3) + "y";
  if (w.length > 4 && /[^s]s$/.test(w)) return w.slice(0, -1);
  return w;
}
function words(s: string) {
  const text = normalize(s);
  const values = new Set<string>();
  for (const token of text.match(/[a-z][a-z0-9_]+|[\p{Script=Han}]+/gu) || []) {
    if (/^[a-z]/.test(token)) values.add(aliasOf.get(token) || singular(token));
    else
      for (const word of segmenter.segment(token))
        if (word.segment.length > 1) values.add(aliasOf.get(word.segment) || word.segment);
  }
  for (const [key, aliases] of Object.entries(dictionary)) {
    if (aliases.some((a) => /\p{Script=Han}|[ -]/u.test(a) && text.includes(a))) values.add(key);
  }
  return [...values].filter((w) => !ignored.has(w) && w.length > 1);
}
function field(label: string, quote: string, url: string, weight: number): Field {
  return { label, quote, url, weight };
}
function clipped(text: string, near = "") {
  if (text.length <= 230) return text;
  const hit = near ? normalize(text).indexOf(normalize(near)) : -1;
  const start = Math.max(0, hit - 65);
  return text.slice(start, start + 230).trim();
}
function queryFor(clip: Clip) {
  const fields = [
    field("剪藏选文", clip.quote, clipUrl(clip.id), 5),
    field("剪藏标题", clip.title, clipUrl(clip.id), 4),
    field("剪藏备注", clip.note, clipUrl(clip.id), 3),
    field("剪藏正文", clip.content, clipUrl(clip.id), 2),
  ];
  const query = new Map<string, Field>();
  for (const f of fields) {
    for (const term of words(f.quote.slice(0, 12000))) {
      if (!query.has(term) && query.size < 95) query.set(term, f);
    }
  }
  const expressions = new Map<string, string>();
  for (const term of query.keys()) {
    const spellings = new Set(dictionary[term] || [term]);
    if (/^[a-z]{3,}$/.test(term)) spellings.add(term.endsWith("y") ? term.slice(0, -1) + "ies" : term + "s");
    for (const spelling of spellings) {
      if (!aliasOf.has(spelling) || aliasOf.get(spelling) === term) expressions.set(spelling, term);
    }
  }
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [...expressions.keys()]
    .sort((a, b) => b.length - a.length)
    .map((s) => (/^[\x00-\x7f]+$/.test(s) ? "(?<![a-z0-9_])" + escape(s) + "(?![a-z0-9_])" : escape(s)));
  const regex = patterns.length ? new RegExp(patterns.join("|"), "gu") : undefined;
  function matches(s: string) {
    if (!regex) return [];
    const found = normalize(s).match(regex) || [];
    return [...new Set(found.map((t) => expressions.get(t)!))];
  }
  return { query, matches };
}
function evidence(f: Field, term: string): ClipEvidence {
  const surface = (dictionary[term] || [term]).find((s) => normalize(f.quote).includes(s)) || term;
  return { label: f.label, quote: clipped(f.quote, surface), url: f.url };
}
function distinctEvidence(rows: ClipEvidence[]) {
  const seen = new Set<string>();
  return rows.filter((r) => {
    const key = JSON.stringify([r.label, r.quote, r.url]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
function linkId(clipId: string, kind: Target["kind"], vault: string, id: string) {
  return "link-" + clipId.slice(5) + "-" + digest(JSON.stringify([kind, vault, id])).slice(0, 20);
}
function rank(clip: Clip, topics: ClipLinkTopic[], ctx: Corpus, confirmed: ClipLink[]): ClipLink[] {
  const priorConfirmed = new Set(confirmed.map((l) => l.id));
  const { query, matches } = queryFor(clip);
  const sourceUrl = canonical(clip.url);
  const uri = new URL(clip.url);
  const sourceTerms = new Set(words(uri.hostname + " " + uri.pathname.replace(/[_-]/g, " ")));
  const sourceText = new Set(words((clip.quote || clip.content).slice(0, 12000)));
  const headline = new Set(words(clip.title));
  const qualified = new Set<string>();
  for (const m of (clip.quote + " " + clip.content.slice(0, 6000)).matchAll(
    /\b([a-z][a-z0-9_]{1,18}):([a-z][a-z0-9_-]{1,35})/gi,
  )) {
    for (const w of words(m[1] + " " + m[2])) qualified.add(w);
  }
  const matchingTopicIds = new Set<string>();
  const candidates: Candidate[] = [];
  const frequency = new Map<string, number>();
  function record(
    target: Target,
    visit: (
      add: (label: string, text: string, url: string, weight: number) => void,
    ) => ClipEvidence | undefined,
  ) {
    const hits = new Map<string, Field>();
    function add(label: string, text: string, url: string, weight: number) {
      for (const term of matches(text)) {
        if ((hits.get(term)?.weight || 0) < weight) hits.set(term, field(label, text, url, weight));
      }
    }
    const reference = visit(add);
    if (hits.size || reference) {
      candidates.push({ target, hits, reference });
      for (const term of hits.keys()) frequency.set(term, (frequency.get(term) || 0) + 1);
    }
  }
  for (const t of topics) {
    const url = "/learn?" + new URLSearchParams({ tab: "knowledge", topic: t.id });
    record({ kind: "topic", id: t.id, title: t.title, vault: "", topicIds: [t.id] }, (add) => {
      let ref: ClipEvidence | undefined;
      add("课题名称", t.title, url, 6);
      for (const term of t.terms || []) add("课题关键词", term, url, 5);
      if (t.goal) add("课题目标", t.goal, url, 3);
      for (const id of t.documentIds) {
        const doc = ctx.resources.get(id);
        if (!doc) continue;
        add("课题资料标题", doc.title, "/?doc=" + encodeURIComponent(id), 5);
        for (const p of doc.pages) {
          if (p.url && canonical(p.url) === sourceUrl) {
            ref = { label: "课题已收录的原文 · " + p.title, quote: p.url, url: p.reader };
            matchingTopicIds.add(t.id);
          }
          add("课题资料章节", p.title, p.reader, 4);
          for (const title of p.headings) add("课题资料小标题", title, p.reader, 2);
        }
      }
      return ref;
    });
  }
  const owned = new Map<string, string[]>();
  for (const t of topics) {
    if (t.vault && t.vault !== ctx.vault.vault) continue;
    for (const p of t.notePaths || []) owned.set(p, [...(owned.get(p) || []), t.id]);
  }
  for (const note of ctx.vault.notes) {
    const uri =
      "obsidian://open?" +
      new URLSearchParams({ vault: ctx.vault.vault, file: note.path }).toString().replace(/\+/g, "%20");
    record(
      {
        kind: "note",
        id: note.path,
        title: note.title,
        vault: ctx.vault.vault,
        topicIds: owned.get(note.path) || [],
      },
      (add) => {
        add("笔记标题", note.title, uri, 6);
        for (const v of note.aliases || []) add("笔记别名", v, uri, 5);
        for (const v of note.tags || []) add("笔记标签", v, uri, 5);
        for (const v of note.headings || []) add("笔记小标题", v, uri, 3);
        for (const v of note.terms || []) add("笔记索引关键词", v, uri, 1);
        const ref = (note.urls || []).find((u) => canonical(u) === sourceUrl);
        return ref ? { label: "笔记引用的网址", quote: ref, url: uri } : undefined;
      },
    );
  }
  const refEvidence = { label: "剪藏的来源网页", quote: clip.url, url: clip.url };
  const ranks: Ranked[] = [];
  const population = Math.max(12, ctx.vault.notes.length + topics.length);
  for (const { target, hits, reference } of candidates) {
    const weighted = [...hits]
      .map(([term, f]) => {
        const rarity = Math.min(5, Math.log(1 + population / (frequency.get(term) || 1)));
        const salience =
          (headline.has(term) ? 1.7 : 1) * (qualified.has(term) ? 2 : 1) * (dictionary[term] ? 1.4 : 1);
        const quality =
          rarity * f.weight * salience * (uninformative.has(term) && !qualified.has(term) ? 0.25 : 1);
        return { term, f, rarity, quality };
      })
      .sort((a, b) => b.quality - a.quality);
    const specific = weighted.filter((h) => !uninformative.has(h.term));
    // A body keyword alone is a weak indication. Require a distinctive title/tag/heading or corroborating terms.
    const sufficient =
      specific.some(
        (h) =>
          h.f.weight >= 3 &&
          h.rarity >= 1.6 &&
          (headline.has(h.term) || qualified.has(h.term) || dictionary[h.term]) &&
          (h.term.length >= 3 || /^\p{Script=Han}{2,}$/u.test(h.term)),
      ) ||
      (specific.length >= 2 &&
        specific.some((h) => h.f.weight >= 2) &&
        specific.reduce((sum, h) => sum + h.quality, 0) >= 9) ||
      (specific.length >= 3 && specific.filter((h) => h.rarity >= 2.4).length >= 2);
    // The rare project name must occur in the actual clipped text, in its source address and in the note's index.
    const project =
      target.kind === "note"
        ? specific.find(
            (h) =>
              h.term.length >= 4 &&
              sourceTerms.has(h.term) &&
              sourceText.has(h.term) &&
              (frequency.get(h.term) || 0) <= Math.max(2, population * 0.006),
          )
        : undefined;
    if (!reference && !sufficient && !project) continue;
    const best = (
      !sufficient && project ? [project, ...weighted.filter((h) => h !== project)] : weighted
    ).slice(0, 2);
    const shared = best.map((h) => dictionary[h.term]?.[0] || h.term);
    const reason = reference
      ? target.kind === "topic"
        ? "剪藏来自这门课题已经收录的原文。"
        : "笔记引用了这条剪藏的来源网页。"
      : !sufficient && project
        ? "原文网址和剪藏都出现了「" + project.term + "」，笔记索引也收录了这个词。"
        : (target.kind === "topic" ? "剪藏与课题资料" : "剪藏与这篇笔记的索引") +
          "都涉及「" +
          shared.join("」「") +
          "」。";
    const citation = best.flatMap(({ term, f }) => [evidence(query.get(term)!, term), evidence(f, term)]);
    const quote = clip.quote || clip.content;
    const rows = distinctEvidence(
      reference
        ? [
            { label: clip.quote ? "剪藏选文" : "剪藏正文", quote: clipped(quote), url: clipUrl(clip.id) },
            refEvidence,
            reference,
          ]
        : [...citation, refEvidence],
    );
    const id = linkId(clip.id, target.kind, target.vault, target.id);
    const link: ClipLink = {
      id,
      clipId: clip.id,
      targetKind: target.kind,
      targetId: target.id,
      targetTitle: target.title,
      topicIds: target.topicIds,
      status: "pending",
      reason,
      evidence: rows,
      createdAt: clip.createdAt,
    };
    const ownedMatch = target.kind === "note" && target.topicIds.some((id) => matchingTopicIds.has(id));
    ranks.push({
      link,
      score:
        (reference ? 10000 : 0) +
        (ownedMatch ? 18 : 0) +
        weighted.slice(0, 5).reduce((sum, h, i) => sum + h.quality / (1 + i * 0.45), 0),
    });
  }
  ranks.sort((a, b) => b.score - a.score || a.link.targetId.localeCompare(b.link.targetId));
  const select = (kind: ClipLink["targetKind"], limit: number) =>
    ranks
      .filter((r) => r.link.targetKind === kind)
      .filter((r, i) => i < limit || priorConfirmed.has(r.link.id))
      .map((r) => r.link);
  const topicLinks = select("topic", 3);
  const noteLinks = select("note", 5);
  for (const link of noteLinks) {
    if (!link.topicIds.length) link.topicIds = topicLinks.map((t) => t.targetId);
  }
  const links = [...topicLinks, ...noteLinks];
  for (const previous of confirmed) {
    if (links.some((l) => l.id === previous.id)) continue;
    const target =
      previous.targetKind === "topic"
        ? topics.find((t) => t.id === previous.targetId)
        : ctx.vault.notes.find(
            (n) =>
              n.path === previous.targetId &&
              linkId(clip.id, "note", ctx.vault.vault, n.path) === previous.id,
          );
    if (!target) continue;
    links.push({
      ...previous,
      targetTitle: target.title,
      status: "pending",
      historical: true,
      reason: "确认时的匹配依据 · " + previous.reason,
      topicIds: previous.topicIds.filter((id) => topics.some((t) => t.id === id)),
    });
  }
  return links;
}

interface CachedLinks {
  revision: string;
  links: ClipLink[];
}

const decisionsDir = (dir: string, clipId: string) => path.join(storage(dir), "decisions", clipId);
const decisionFile = (dir: string, id: string) =>
  path.join(decisionsDir(dir, "clip-" + id.slice(5, 29)), id + ".json");
async function confirmations(dir: string, clipId: string) {
  let names: string[];
  try {
    names = await readdir(decisionsDir(dir, clipId));
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
  const records = await Promise.all(
    names
      .filter((n) => /^link-[a-f0-9]{24}-[a-f0-9]{20}\.json$/.test(n))
      .map((n) =>
        readJson<{ status: ClipLinkStatus; link?: ClipLink }>(path.join(decisionsDir(dir, clipId), n)),
      ),
  );
  return records.flatMap((r) => (r?.status === "confirmed" && r.link ? [r.link] : []));
}
async function withDecisions(dir: string, links: ClipLink[]): Promise<ClipLink[]> {
  const rows = await Promise.all(
    links.map(async (l) => {
      const saved = await readJson<{ status: ClipLinkStatus }>(decisionFile(dir, l.id));
      return { ...l, status: saved?.status || "pending" };
    }),
  );
  const active = rows.filter((r) => !r.historical || r.status === "confirmed");
  const topics = new Set(
    active.filter((r) => r.targetKind === "topic" && r.status !== "dismissed").map((r) => r.targetId),
  );
  // A clip sharing one keyword with a course's note is not independently evidence of membership in that course.
  return active.map((r) =>
    r.targetKind === "note" && r.status !== "confirmed"
      ? { ...r, topicIds: r.topicIds.filter((id) => topics.has(id)) }
      : r,
  );
}
async function refresh(dir: string, clip: Clip, topics: ClipLinkTopic[], ctx: Corpus) {
  if (!clipIdPattern.test(clip.id)) throw new StudyError(400, "剪藏编号无效。");
  const file = path.join(storage(dir), clip.id + ".json");
  const cached = await readJson<CachedLinks>(file);
  if (cached?.revision === ctx.revision) return withDecisions(dir, cached.links);
  const links = rank(clip, topics, ctx, await confirmations(dir, clip.id));
  await writeJson(file, { revision: ctx.revision, links });
  return withDecisions(dir, links);
}
// A failed disk write during a privacy change must remain fail-closed, even if this operation
// was already queued before the failed transaction. The next request will retry its recovery.
async function assertScopeSettled(dir: string) {
  if (await stamp(path.join(dir, "data", "obsidian", "scope-pending.json")))
    throw new StudyError(503, "笔记目录设置正在保存，请稍后再试。");
}
type TopicSource = ClipLinkTopic[] | (() => Promise<ClipLinkTopic[]>);
const resolveTopics = (source: TopicSource) => typeof source === "function" ? source() : source;

export async function ensureClipLinks(dir: string, clip: Clip, source: TopicSource) {
  return withVaultLock(dir, async () => {
    await assertScopeSettled(dir);
    const topics = await resolveTopics(source);
    return refresh(dir, clip, topics, await corpus(dir, topics));
  });
}
export async function listClipLinks(dir: string, source: TopicSource, clipId?: string) {
  return withVaultLock(dir, async () => {
    await assertScopeSettled(dir);
    return collectClipLinks(dir, await resolveTopics(source), clipId);
  });
}
async function collectClipLinks(dir: string, topics: ClipLinkTopic[], clipId?: string) {
  let clips: Clip[];
  if (clipId !== undefined) {
    if (!clipIdPattern.test(clipId)) throw new StudyError(404, "找不到这条剪藏。");
    const clip = await readJson<Clip>(path.join(dir, "data", "learning-clips", "items", clipId + ".json"));
    if (!clip) throw new StudyError(404, "找不到这条剪藏。");
    clips = [clip];
  } else clips = await listClips(dir);
  if (!clips.length) return [];
  const ctx = await corpus(dir, topics);
  const links: ClipLink[] = [];
  for (const clip of clips) links.push(...(await refresh(dir, clip, topics, ctx)));
  return links;
}
export async function reviewClipLink(
  dir: string,
  id: string,
  status: unknown,
  source?: TopicSource,
): Promise<ClipLink> {
  return withVaultLock(dir, async () => {
    await assertScopeSettled(dir);
    return review(dir, id, status, source ? await resolveTopics(source) : undefined);
  });
}
async function review(dir: string, id: string, status: unknown, topics?: ClipLinkTopic[]): Promise<ClipLink> {
  const match = /^link-([a-f\d]{24})-[a-f\d]{20}$/.exec(id);
  if (!match) throw new StudyError(404, "找不到这条联系。");
  if (status !== "pending" && status !== "confirmed" && status !== "dismissed")
    throw new StudyError(400, "联系状态无效。");
  const clipId = "clip-" + match[1];
  const links = topics
    ? await collectClipLinks(dir, topics, clipId)
    : (await readJson<CachedLinks>(path.join(storage(dir), clipId + ".json")))?.links;
  const link = links?.find((l) => l.id === id);
  if (!link) throw new StudyError(404, "这条联系已更新，请重新查看。");
  const file = decisionFile(dir, id);
  if (status === "confirmed") {
    const prior = await readJson<{ status: ClipLinkStatus }>(file);
    if (prior?.status !== "confirmed") await writeJson(file, { status, link });
  } else await writeJson(file, { status, targetKind: link.targetKind, targetId: link.targetId });
  return { ...link, status };
}

async function entries(dir: string) {
  try {
    return await readdir(dir);
  } catch (error) {
    if (missing(error)) return [];
    throw error;
  }
}

interface Decision {
  status: ClipLinkStatus;
  link?: ClipLink;
  targetKind?: ClipLink["targetKind"];
  targetId?: string;
}

// Called under the workspace lock, after the filtered index and its topic hubs have been saved.
export async function purgeExcludedClipLinks(
  dir: string, vault: string, allowedNotes: string[], topics: ClipLinkTopic[],
  allows: (location: string) => boolean,
) {
  corpora.delete(dir);
  const folder = storage(dir);
  const activeTopics = new Map(topics.map((t) => [t.id, t]));
  const hiddenTopic = (id: string) => id.startsWith("topic-") && !activeTopics.has(id);
  function allowedTopicEvidence(link: ClipLink) {
    const topic = activeTopics.get(link.targetId);
    if (!topic) return !hiddenTopic(link.targetId);
    if (link.targetTitle !== topic.title) return false;
    return link.evidence.every((e) => {
      if (e.label === "课题关键词") return topic.terms?.includes(e.quote);
      if (e.label === "课题名称") return topic.title.includes(e.quote);
      if (e.label === "课题目标") return topic.goal?.includes(e.quote);
      if (e.url.startsWith("/?")) {
        const id = new URLSearchParams(e.url.slice(2)).get("doc");
        return !id || topic.documentIds.includes(id);
      }
      return true;
    });
  }

  for (const clip of await entries(path.join(folder, "decisions"))) {
    if (!clipIdPattern.test(clip)) continue;
    const decisionDir = decisionsDir(dir, clip);
    const cache = await readJson<CachedLinks>(path.join(folder, clip + ".json"));
    const known = new Map(cache?.links.map((l) => [l.id, l]));
    let allowedLegacy: Set<string> | undefined;
    for (const name of await entries(decisionDir)) {
      const file = path.join(decisionDir, name);
      if (/^link-[a-f0-9]{24}-[a-f0-9]{20}\.json\.[a-f0-9-]{36}$/.test(name)) {
        await rm(file, { force: true });
        continue;
      }
      if (!/^link-[a-f0-9]{24}-[a-f0-9]{20}\.json$/.test(name)) continue;
      const id = name.slice(0, -5);
      const decision = await readJson<Decision>(file);
      if (!decision) continue;
      const link = decision.link ?? known.get(id);
      const kind = link?.targetKind ?? decision.targetKind;
      const target = link?.targetId ?? decision.targetId;
      let remove = false;
      if (kind === "note" && target) {
        remove = id === linkId(clip, "note", vault, target) && !allows(target);
      } else if (kind === "topic" && target) {
        remove = hiddenTopic(target) || (!!link && !allowedTopicEvidence(link));
      } else {
        // Old dismissals only stored status. Keep hashes attributable to a surviving note or topic.
        allowedLegacy ??= new Set([
          ...allowedNotes.map((n) => linkId(clip, "note", vault, n)),
          ...topics.map((t) => linkId(clip, "topic", "", t.id)),
        ]);
        remove = !allowedLegacy.has(id);
      }
      if (remove) {
        await rm(file, { force: true });
      } else if (decision.link?.topicIds.some(hiddenTopic)) {
        await writeJson(file, { ...decision, link: { ...decision.link, topicIds: decision.link.topicIds.filter((t) => !hiddenTopic(t)) } });
      }
    }
  }
  // Suggestions are reproducible from the permitted corpus. This also erases embedded evidence
  // in unreviewed links and in abandoned temporary writes from an interrupted process.
  for (const name of await entries(folder)) {
    if (/^clip-[a-f0-9]{24}\.json(?:\.[a-f0-9-]{36})?$/.test(name)) {
      await rm(path.join(folder, name), { force: true });
    }
  }
}
