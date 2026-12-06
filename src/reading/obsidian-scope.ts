import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { purgeExcludedClipLinks } from "./clip-links.ts";
import { listLearningTopics, purgeScopedTopicHubs } from "./learning-topics.ts";

interface DirectoryRule { path: string; included: boolean }
export interface VaultScope {
  vault: string;
  revision: string;
  defaultIncluded: boolean;
  rootIncluded: boolean;
  rules: DirectoryRule[];
}
export const initialScope: VaultScope = {
  vault: "", revision: "0", defaultIncluded: true, rootIncluded: true, rules: [],
};
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
const folder = (dir: string) => path.join(dir, "data", "obsidian");
const journal = (dir: string) => path.join(folder(dir), "scope-pending.json");
const policy = (dir: string) => path.join(folder(dir), "scope.json");

export class ScopeError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
export function parseScope(raw: unknown): VaultScope {
  const invalid = () => new ScopeError(400, "请选择有效的笔记库目录。");
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw invalid();
  const input = raw as Partial<VaultScope>;
  if (typeof input.vault !== "string" || !input.vault.trim() || input.vault.length > 256 ||
      /[\\/\u0000-\u001f\u007f]/.test(input.vault) ||
      typeof input.revision !== "string" || !input.revision.length || input.revision.length > 80 ||
      typeof input.defaultIncluded !== "boolean" || (input.rootIncluded !== undefined && typeof input.rootIncluded !== "boolean") ||
      !Array.isArray(input.rules) || input.rules.length > 40_000) throw invalid();
  const seen = new Set<string>();
  const rules = input.rules.map((rule) => {
    if (!rule || typeof rule.path !== "string" || typeof rule.included !== "boolean") throw invalid();
    const location = rule.path.normalize("NFC");
    if (location.length > 2048 || /[\\\u0000-\u001f\u007f]/.test(location) ||
        location.split("/").some((p) => !p || p.startsWith(".")) || seen.has(location)) throw invalid();
    seen.add(location);
    return { path: location, included: rule.included };
  }).sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { vault: input.vault, revision: input.revision, defaultIncluded: input.defaultIncluded,
    rootIncluded: input.rootIncluded ?? input.defaultIncluded, rules };
}

export function scopeMatcher(scope: VaultScope) {
  const overrides = new Map(scope.rules.map((r) => [r.path, r.included]));
  return (note: string) => {
    const location = note.normalize("NFC");
    let cut = location.lastIndexOf("/");
    if (cut < 0) return scope.rootIncluded;
    while (cut > 0) {
      const included = overrides.get(location.slice(0, cut));
      if (included !== undefined) return included;
      cut = location.lastIndexOf("/", cut - 1);
    }
    return scope.defaultIncluded;
  };
}

type Note = { path: string; links: string[] };
export function filterIndex<T extends Note>(input: {vault: string; notes: T[]}, scope: VaultScope) {
  if (!scope.vault) return input;
  if (scope.vault !== input.vault) throw new ScopeError(412, "笔记库与目录设置不符，请重新检查同步范围。");
  const allows = scopeMatcher(scope);
  return { vault: input.vault, notes: input.notes.filter((n) => allows(n.path))
    .map((n) => ({...n, links: n.links.filter(allows)})) };
}

export async function writePrivate(file: string, bytes: string) {
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = path.join(dir, randomUUID() + ".tmp");
  try {
    const handle = await open(temp, "wx", 0o600);
    try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
    await rename(temp, file);
  } finally { await rm(temp, { force: true }); }
}
async function readScopeFile(file: string) {
  try { return parseScope(JSON.parse(await readFile(file, "utf8"))); }
  catch (error) { if (missing(error)) return undefined; throw error; }
}
export async function currentScope(dir: string) {
  return (await readScopeFile(policy(dir))) ?? initialScope;
}
export function scopeView(scope: VaultScope, index: {vault: string; notes: {path: string}[]}) {
  const directories = new Set<string>();
  const add = (p: string) => {
    const segments = p.normalize("NFC").split("/");
    for (let i = 1; i <= segments.length; i++) directories.add(segments.slice(0, i).join("/"));
  };
  for (const rule of scope.rules) add(rule.path);
  for (const {path: p} of index.notes) {
    const cut = p.lastIndexOf("/");
    if (cut >= 0) add(p.slice(0, cut));
  }
  return { ...scope, vault: scope.vault || index.vault, directories: [...directories].sort(), noteCount: index.notes.length };
}

export function indexedPayload<T>(payload: {vault: string; notes: T[]}) {
  const bytes = JSON.stringify(payload);
  const revision = createHash("sha256").update(bytes).digest("hex");
  const syncedAt = new Date().toISOString();
  return { revision, syncedAt, body: JSON.stringify({ ...payload, revision, syncedAt }), length: Buffer.byteLength(bytes) };
}

async function applyPending(dir: string, scope: VaultScope) {
  const indexPath = path.join(folder(dir), "index.json");
  let current: {vault: string; notes: Note[]; revision: string} | undefined;
  try { current = JSON.parse(await readFile(indexPath, "utf8")); } catch (e) { if (!missing(e)) throw e; }
  const restricted = !scope.defaultIncluded || !scope.rootIncluded || scope.rules.some((r) => !r.included);
  if (restricted) {
    const filtered = current ? filterIndex(current, scope) : { vault: scope.vault, notes: [] };
    if (current) {
      const index = indexedPayload(filtered);
      if (current.revision !== index.revision) await writePrivate(indexPath, index.body);
    }
    const allows = scopeMatcher(scope);
    await purgeScopedTopicHubs(dir, scope.vault, allows);
    await purgeExcludedClipLinks(dir, scope.vault, filtered.notes.map((n) => n.path), await listLearningTopics(dir), allows);
    for (const name of await readdir(folder(dir))) {
      if (/^[a-f0-9-]{36}\.tmp$/.test(name)) await rm(path.join(folder(dir), name), {force:true});
    }
  }
  await writePrivate(policy(dir), JSON.stringify(scope));
  await rm(journal(dir), { force: true });
}

// The intent is durable before changing any stores. Reads recover an interrupted cleanup before
// serving private data, and repeating the same cleanup after a crash has the same result.
export async function recoverScope(dir: string) {
  const pending = await readScopeFile(journal(dir));
  if (pending) await applyPending(dir, pending);
}
export async function commitScope(dir: string, request: VaultScope, previous: VaultScope, vault: string) {
  if (request.vault !== (previous.vault || vault) || request.revision !== previous.revision)
    throw new ScopeError(409, "目录设置已变更，请重新打开后再保存。");
  if (request.defaultIncluded === previous.defaultIncluded && request.rootIncluded === previous.rootIncluded &&
      JSON.stringify(request.rules) === JSON.stringify(previous.rules)) return previous;
  const scope = { ...request, revision: randomUUID() };
  await writePrivate(journal(dir), JSON.stringify(scope));
  await applyPending(dir, scope);
  return scope;
}
