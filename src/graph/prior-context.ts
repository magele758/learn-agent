import {
  isExampleProposition,
  type CalibrationTag,
  type ConfidenceLevel,
  type Graph,
  type Proposition,
  type PropositionStatus,
} from "./types.ts";

export interface PriorContextItem {
  id: string;
  text: string;
  status: PropositionStatus;
  evidenceSummary: string;
  relation: "prerequisite" | "related";
}

export interface PriorContextQuery {
  goal: string;
  targetId?: string;
  chapterTitle?: string;
  chapterExcerpt?: string;
  limit?: number;
}

export interface PriorContextResult {
  items: PriorContextItem[];
  allowedExistingIds: string[];
  reusedStableIds: string[];
}

export function classifyCalibration(passed: boolean, confidence?: ConfidenceLevel): CalibrationTag {
  if (!passed && confidence === "high") return "overconfident";
  if (passed && confidence === "low") return "fragile";
  return "calibrated";
}

const DEFAULT_LIMIT = 6;
const MAX_LIMIT = 12;
const EXCERPT_CHARS = 1500;
const SUMMARY_CHARS = 120;
const STABLE_WEIGHT = 2;
const LEARNING_WEIGHT = 1;

const STOPWORDS = new Set([
  "about", "above", "after", "again", "all", "also", "am", "an", "and", "any", "are", "as", "at",
  "be", "because", "been", "before", "being", "below", "between", "both", "but", "by", "can",
  "could", "did", "do", "does", "down", "during", "each", "few", "for", "from", "further", "had",
  "has", "have", "he", "her", "here", "hers", "him", "his", "how", "i", "if", "in", "into", "is",
  "it", "its", "just", "me", "more", "most", "my", "no", "nor", "not", "of", "off", "on", "once",
  "only", "or", "other", "our", "ours", "out", "over", "own", "same", "she", "should", "so", "some",
  "such", "than", "that", "the", "their", "theirs", "them", "then", "there", "these", "they", "this",
  "those", "through", "to", "too", "under", "until", "up", "very", "was", "we", "were", "what",
  "when", "where", "which", "while", "who", "whom", "why", "will", "with", "would", "you", "your",
  "yours",
  "什么", "为什", "什么", "如何", "怎么", "怎样", "可以", "能够", "应该", "需要", "必须", "不会",
  "不能", "不是", "就是", "没有", "已经", "因为", "所以", "如果", "但是", "而且", "或者", "以及",
  "一个", "这个", "那个", "这些", "那些", "我们", "你们", "他们", "它们", "自己", "进行", "通过",
  "使用", "作为", "对于", "关于", "时候", "问题", "方法", "方式", "过程", "情况", "相关", "其中",
]);

interface Candidate {
  proposition: Proposition;
  relation: "prerequisite" | "related";
  score: number;
  depth: number;
}

function resolveLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(0, Math.floor(limit)));
}

function compareId(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function statusOrder(status: PropositionStatus): number {
  if (status === "stable") return 0;
  if (status === "learning") return 1;
  return 2;
}

function propositionsById(graph: Graph): Map<string, Proposition> {
  const byId = new Map<string, Proposition>();
  for (const proposition of graph.propositions) {
    if (!byId.has(proposition.id)) byId.set(proposition.id, proposition);
  }
  return byId;
}

function tokenize(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const match of text.matchAll(/[A-Za-z0-9_]+/g)) {
    const word = match[0].toLowerCase();
    if (word.length < 2 || STOPWORDS.has(word)) continue;
    tokens.add(word);
  }
  for (const match of text.matchAll(/\p{Script=Han}+/gu)) {
    const run = match[0];
    if (run.length === 1) {
      tokens.add(run);
      continue;
    }
    for (let index = 0; index < run.length - 1; index += 1) {
      const bigram = run.slice(index, index + 2);
      if (!STOPWORDS.has(bigram)) tokens.add(bigram);
    }
  }
  return tokens;
}

function overlapSize(left: Set<string>, right: Set<string>): number {
  let count = 0;
  const [small, large] = left.size <= right.size ? [left, right] : [right, left];
  for (const token of small) if (large.has(token)) count += 1;
  return count;
}

function queryText(query: PriorContextQuery): string {
  const excerpt = (query.chapterExcerpt ?? "").slice(0, EXCERPT_CHARS);
  return `${query.goal}\n${query.chapterTitle ?? ""}\n${excerpt}`;
}

function propositionText(graph: Graph, proposition: Proposition): string {
  const reasons: string[] = [];
  for (const step of graph.reasoning) {
    if (step.propositionId === proposition.id && step.because.trim()) reasons.push(step.because);
  }
  return [proposition.text, ...reasons].join("\n");
}

function concise(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= SUMMARY_CHARS ? flat : flat.slice(0, SUMMARY_CHARS);
}

function statusLabel(status: PropositionStatus): string {
  if (status === "stable") return "已稳定";
  if (status === "learning") return "学习中";
  return "未知";
}

function evidenceSummary(graph: Graph, proposition: Proposition): string {
  for (let index = graph.reasoning.length - 1; index >= 0; index -= 1) {
    const step = graph.reasoning[index];
    if (step?.propositionId === proposition.id && step.because.trim()) return concise(step.because);
  }
  for (let index = proposition.evidence.length - 1; index >= 0; index -= 1) {
    const entry = proposition.evidence[index];
    if (entry?.trim()) return concise(entry);
  }
  return statusLabel(proposition.status);
}

function prerequisiteCandidates(graph: Graph, targetId: string, byId: Map<string, Proposition>): Candidate[] {
  const incoming = new Map<string, string[]>();
  for (const edge of graph.dependencies) {
    const list = incoming.get(edge.targetId);
    if (list) list.push(edge.prerequisiteId);
    else incoming.set(edge.targetId, [edge.prerequisiteId]);
  }
  const queue: Array<{ id: string; depth: number }> = [{ id: targetId, depth: 0 }];
  const seen = new Set<string>([targetId]);
  const found: Array<{ id: string; depth: number }> = [];
  let head = 0;
  while (head < queue.length) {
    const current = queue[head];
    head += 1;
    if (!current) break;
    for (const prerequisiteId of incoming.get(current.id) ?? []) {
      if (seen.has(prerequisiteId)) continue;
      seen.add(prerequisiteId);
      const depth = current.depth + 1;
      found.push({ id: prerequisiteId, depth });
      queue.push({ id: prerequisiteId, depth });
    }
  }
  const candidates: Candidate[] = [];
  for (const item of found) {
    const proposition = byId.get(item.id);
    // Example nodes stay out of the result, but the walk continues through them.
    if (!proposition || isExampleProposition(graph.topic, proposition)) continue;
    candidates.push({ proposition, relation: "prerequisite", score: 0, depth: item.depth });
  }
  return candidates;
}

function toItem(graph: Graph, candidate: Candidate): PriorContextItem {
  return {
    id: candidate.proposition.id,
    text: candidate.proposition.text,
    status: candidate.proposition.status,
    evidenceSummary: evidenceSummary(graph, candidate.proposition),
    relation: candidate.relation,
  };
}

export function retrievePriorContext(graph: Graph, query: PriorContextQuery): PriorContextResult {
  const limit = resolveLimit(query.limit);
  const byId = propositionsById(graph);
  const targetId = query.targetId || undefined;
  const prerequisites = targetId ? prerequisiteCandidates(graph, targetId, byId) : [];
  const blocked = new Set<string>(prerequisites.map((item) => item.proposition.id));
  if (targetId) blocked.add(targetId);
  const queryTokens = tokenize(queryText(query));
  const related: Candidate[] = [];
  const seen = new Set<string>();
  for (const proposition of graph.propositions) {
    if (seen.has(proposition.id)) continue;
    seen.add(proposition.id);
    if (blocked.has(proposition.id) || isExampleProposition(graph.topic, proposition)) continue;
    if (proposition.status !== "stable" && proposition.status !== "learning") continue;
    const overlap = overlapSize(queryTokens, tokenize(propositionText(graph, proposition)));
    if (overlap < 1) continue;
    const weight = proposition.status === "stable" ? STABLE_WEIGHT : LEARNING_WEIGHT;
    related.push({ proposition, relation: "related", score: overlap * weight, depth: 0 });
  }
  const ranked = [...prerequisites, ...related];
  ranked.sort((a, b) => {
    if (a.relation !== b.relation) return a.relation === "prerequisite" ? -1 : 1;
    const statusGap = statusOrder(a.proposition.status) - statusOrder(b.proposition.status);
    if (a.relation === "prerequisite") {
      return statusGap || a.depth - b.depth || compareId(a.proposition.id, b.proposition.id);
    }
    return b.score - a.score || statusGap || compareId(a.proposition.id, b.proposition.id);
  });
  const items = ranked.slice(0, limit).map((candidate) => toItem(graph, candidate));
  const allowedExistingIds: string[] = [];
  const seenAllowed = new Set<string>();
  for (const item of items) {
    if (seenAllowed.has(item.id)) continue;
    seenAllowed.add(item.id);
    allowedExistingIds.push(item.id);
  }
  if (targetId && byId.has(targetId) && !seenAllowed.has(targetId)) {
    allowedExistingIds.push(targetId);
  }
  return {
    items,
    allowedExistingIds,
    reusedStableIds: items.filter((item) => item.status === "stable").map((item) => item.id),
  };
}
