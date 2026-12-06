import "../src/reading/obsidian-metadata.js";
import { createHash, randomUUID } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const { normalize, noteMetadata, resolveLinks, stopwords } = globalThis.ObsidianMetadata;
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const common = new Set([...stopwords, ..."about after also all any before been can could does each first have here how into its more most new one only other our out over see should some such than their them then there these they those through use used using was well were when where which will would you your 不是 介绍 可能 因为 如果 对于 就是 已经 开始 方式 方法 最后 比较 然后 相关 自己 进行 问题 非常 一个 时候 没有 记录".split(" ")]);
const cacheVersion = 2;
const generic = new Set(["www", "com", "org", "github", "docs", "documentation", "manual", "guide", "introduction", "chapter", "index", "html", "https", "http", "example", "examples", "for", "into", "using", "from", "get", "set", "default", "quickstart", "started"]);
function technicalWords(text) {
  const result = new Set();
  for (const [whole] of text.matchAll(/[a-z][a-z0-9]*(?:-[a-z0-9]+)*/gi)) {
    const unit = whole.toLowerCase();
    for (const word of [unit, ...(unit.includes("-") ? unit.split("-") : [])]) {
      if (word.length >= 3 && word.length <= 30 && !common.has(word) && !generic.has(word)
          && !/\d{4}|^[a-f0-9]{8,}$/.test(word)) result.add(word);
    }
  }
  return result;
}

// Vocabulary from the user's books preserves rare named tools even if a note mentions one only once.
export function libraryVocabulary(documents) {
  const names = new Set(), occurrences = new Map();
  for (const doc of documents) {
    if (!doc.chapters?.length) continue;
    for (const name of technicalWords(doc.title || "")) names.add(name);
    try {
      for (const name of technicalWords(new URL(doc.chapters[0].url).hostname)) names.add(name);
    } catch { /* A site address is optional for a locally imported chapter. */ }
    for (const ch of doc.chapters) {
      const properNames = (ch.excerpt || "").match(/\b(?:[A-Z]{2,}|[A-Z][a-z]+[A-Z][A-Za-z]*)\b/g) || [];
      const words = technicalWords([ch.title, ...(ch.path || []), ...(ch.headings || []), ...properNames].join(" "));
      for (const word of words) occurrences.set(word, 1 + (occurrences.get(word) || 0));
    }
  }
  return [...new Set([...names, ...[...occurrences].sort((a, b) => a[1] - b[1]).map(([word]) => word)])];
}

function canonicalUrl(text) {
  try {
    const url = new URL(text);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
    return url.origin + url.pathname.replace(/\/$/, "");
  } catch {
    return null;
  }
}

function bodyIndex(markdown) {
  const body = markdown.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/, "")
    .replace(/<!--[\s\S]*?-->|%%[\s\S]*?%%/g, "");
  const counts = new Map();
  const urls = new Set();
  let fence = "";
  let indexed = 0;
  for (const line of body.split(/\r?\n/)) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.[0] === fence[0] && marker.length >= fence.length) fence = "";
      continue;
    }
    if (marker) { fence = marker; continue; }
    // Keep citation targets locally. Only an exact URL from the learning library can be sent.
    const plain = line.replace(/https?:\/\/[^\s<>"'\])，。；]+/gi, (raw) => {
      const url = canonicalUrl(raw.replace(/[.,;]+$/, ""));
      if (url) urls.add(url);
      return " ";
    });
    if (indexed >= 150000) continue;
    const prose = plain.slice(0, 150000 - indexed)
      .replace(/\S+@\S+|\b[A-Za-z\d_-]{32,}\b|\[\[[^\]]+\]\]|<[^>]+>/g, " ");
    indexed += prose.length;
    for (const { segment, isWordLike } of segmenter.segment(normalize(prose))) {
      if (!isWordLike || segment.length < 2 || segment.length > 30 || common.has(segment)
          || !/^(?:[a-z][a-z0-9-]*|[\p{Script=Han}]+)$/u.test(segment)
          || /\d{4}|^[a-f0-9]{8,}$/.test(segment)) continue;
      counts.set(segment, (counts.get(segment) || 0) + 1);
    }
  }
  const terms = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 48).map(([term]) => term);
  return { terms, urls: [...urls], candidates: [...technicalWords(body)].sort() };
}

function clip(s, length) {
  return s.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, length);
}

function bounded(values, count, length) {
  return [...new Set(values.map((s) => clip(s, length)).filter(Boolean))].slice(0, count);
}

async function readIndex(file, notePath) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const markdown = await handle.readFile({ encoding: "utf8", signal: AbortSignal.timeout(60000) });
    const { title, aliases, tags, headings, links } = noteMetadata(notePath, markdown);
    return {
      path: notePath, title: clip(title, 256) || path.basename(notePath, ".md"),
      aliases: bounded(aliases, 96, 256), tags: bounded(tags, 96, 256),
      headings: bounded(headings, 128, 256), links, ...bodyIndex(markdown),
    };
  } finally {
    await handle.close();
  }
}

function folderPolicy(scope, vault) {
  if (typeof scope?.vault !== "string" || (scope.vault && scope.vault !== vault)
      || typeof scope.revision !== "string" || !/^[\w-]{1,128}$/.test(scope.revision)
      || typeof scope.defaultIncluded !== "boolean" || typeof scope.rootIncluded !== "boolean" || !Array.isArray(scope.rules)) {
    throw new Error("Invalid vault sync scope");
  }
  const rules = new Map();
  const ancestors = new Set();
  for (const rule of scope.rules) {
    if (typeof rule?.path !== "string" || typeof rule.included !== "boolean") throw new Error("Invalid vault sync scope");
    const folder = rule.path.normalize("NFC");
    const parts = folder.split("/");
    if (parts.some((p) => !p || p.startsWith(".")) || /[\\\u0000-\u001f\u007f]/.test(folder) || rules.has(folder)) {
      throw new Error("Invalid vault sync scope");
    }
    rules.set(folder, rule.included);
    if (rule.included) {
      let prefix = "";
      for (const part of parts.slice(0, -1)) {
        prefix = prefix ? prefix + "/" + part : part;
        ancestors.add(prefix);
      }
    }
  }
  return { revision: scope.revision, defaultIncluded: scope.defaultIncluded, rootIncluded: scope.rootIncluded, rules, ancestors };
}

// A standalone local scan can inspect the whole vault. The sync job always supplies its verified server policy.
export async function scanVault(vaultPath, previous = {}, policy = {
  defaultIncluded: true, rootIncluded: true, rules: new Map(), ancestors: new Set(),
}) {
  const files = {};
  let parsed = 0;
  let pending = 0;
  async function visit(folder, relative, included) {
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
      const isPlaceholder = entry.isFile() && /^\..+\.md\.icloud$/i.test(entry.name);
      if (entry.name.startsWith(".") && !isPlaceholder) continue;
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        const key = (relative ? relative + "/" : "") + entry.name.normalize("NFC");
        const childIncluded = policy.rules.get(key) ?? included;
        if (childIncluded || policy.ancestors.has(key)) await visit(file, key, childIncluded);
        continue;
      }
      if (!(relative ? included : policy.rootIncluded)) continue;
      if (!entry.isFile() || (!isPlaceholder && !/\.md$/i.test(entry.name))) continue;
      const notePath = path.relative(vaultPath, isPlaceholder ? path.join(folder, entry.name.slice(1, -7)) : file);
      const old = previous[notePath];
      try {
        if (isPlaceholder) throw new Error("iCloud download pending");
        const stat = await fs.stat(file, { bigint: true });
        const stamp = [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("-");
        if (old?.stamp === stamp) files[notePath] = old;
        else {
          files[notePath] = { stamp, note: await readIndex(file, notePath) };
          parsed++;
        }
      } catch (err) {
        // Never publish a deletion just because iCloud or macOS has temporarily withheld a file.
        if (!old) throw new Error("A note is unavailable. The next scan will retry without replacing the server index.", { cause: err });
        files[notePath] = old;
        pending++;
      }
    }
  }
  if (policy.defaultIncluded || policy.rootIncluded || policy.rules.size) await visit(vaultPath, "", policy.defaultIncluded);
  return { files, parsed, pending };
}

export function snapshot(vault, files, libraryUrls, vocabulary = []) {
  const rank = new Map(vocabulary.map((word, index) => [word, index]));
  const notes = Object.keys(files).sort().map((key) => {
    const { candidates, ...note } = files[key].note;
    const matches = candidates.filter((word) => rank.has(word)).sort((a, b) => rank.get(a) - rank.get(b));
    const terms = [...new Set([...note.terms, ...matches])].slice(0, 96);
    return { ...note, terms, urls: note.urls.filter((url) => libraryUrls.has(url)).slice(0, 64) };
  });
  resolveLinks(notes);
  for (const note of notes) note.links = note.links.slice(0, 512);
  return { vault, notes };
}

async function writeJson(file, value) {
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    await fs.writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}
async function readJson(file) {
  try { return JSON.parse(await fs.readFile(file, "utf8")); }
  catch (err) { if (err.code === "ENOENT") return {}; throw err; }
}

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
function noteHashes(data) {
  return Object.fromEntries(data.notes.map((note) => [note.path, sha256(JSON.stringify(note))]));
}
function diff(data, currentHashes, previous) {
  const upserts = data.notes.filter((note) => previous[note.path] !== currentHashes[note.path]);
  const removed = Object.keys(previous).filter((key) => !Object.hasOwn(currentHashes, key));
  return { vault: data.vault, upserts, removed };
}

export async function sync(configFile) {
  const { endpoint, vaultPath, vault, tokenFile } = await readJson(configFile);
  const dir = path.dirname(configFile);
  const cachePath = path.join(dir, "cache.json");
  const statePath = path.join(dir, "state.json");
  const manifestPath = path.join(dir, "acknowledged.json");
  const [cache, state, manifest, token] = await Promise.all([
    readJson(cachePath), readJson(statePath), readJson(manifestPath), fs.readFile(tokenFile, "utf8"),
  ]);
  const headers = { Authorization: "Bearer " + token.trim() };
  const scopeUrl = new URL(endpoint);
  scopeUrl.pathname += "/scope";
  const scopeResponse = await fetch(scopeUrl, { headers, redirect: "error", signal: AbortSignal.timeout(15000) });
  if (!scopeResponse.ok) throw new Error("Vault scope HTTP " + scopeResponse.status);
  const policy = folderPolicy(await scopeResponse.json(), vault);
  // An unmounted or re-created iCloud directory must not look like an intentional mass deletion.
  if (!(await fs.stat(path.join(vaultPath, ".obsidian"))).isDirectory()) throw new Error("Vault directory unavailable");
  const reusable = cache.vaultPath === vaultPath && cache.version === cacheVersion;
  const { files, parsed, pending } = await scanVault(vaultPath, reusable ? cache.files : {}, policy);
  if (!reusable || parsed || Object.keys(files).length !== Object.keys(cache.files).length) {
    await writeJson(cachePath, { version: cacheVersion, vaultPath, files });
  }
  const sameTarget = state.endpoint === endpoint && state.vault === vault;
  let library = sameTarget && state.library;
  if (!library?.vocabulary || Date.now() >= library.checked + 5 * 60_000) {
    const resp = await fetch(new URL("/api/learn/library/map", endpoint), { redirect: "error", signal: AbortSignal.timeout(30000) });
    if (!resp.ok) throw new Error("Library index HTTP " + resp.status);
    const { documents } = await resp.json();
    library = { checked: Date.now(), vocabulary: libraryVocabulary(documents), urls: documents.flatMap((doc) => (doc.chapters || []).map((ch) => canonicalUrl(ch.url))).filter(Boolean) };
  }
  const data = snapshot(vault, files, new Set(library.urls), library.vocabulary);
  const digest = sha256(JSON.stringify(data));
  const hashes = noteHashes(data);
  const status = await fetch(endpoint, { method: "HEAD", headers: { ...headers, "Accept-Encoding": "identity" }, redirect: "error", signal: AbortSignal.timeout(15000) });
  if (!status.ok) throw new Error("Vault status HTTP " + status.status);
  // A selection can change while iCloud notes are being read. Discard the scan before transmitting it.
  if (status.headers.get("x-obsidian-scope") !== policy.revision) throw new Error("Vault scope changed during scan");
  let etag = status.headers.get("etag");
  if (!etag || etag.startsWith("W/")) throw new Error("Missing acknowledgement from vault server");
  const atPrevious = sameTarget && state.etag === etag && (state.scopeRevision ?? "0") === policy.revision;
  const recorded = manifest.endpoint === endpoint && manifest.vault === vault && manifest.etag === etag &&
    (manifest.scopeRevision ?? "0") === policy.revision;
  let previous = recorded ? manifest.hashes : null;
  // Upgrade an existing Mac in place, including an edit between its last old-style sync and this run.
  if (!previous && atPrevious && state.digest !== digest && reusable && state.library) {
    const acknowledged = snapshot(vault, cache.files, new Set(state.library.urls), state.library.vocabulary);
    if (sha256(JSON.stringify(acknowledged)) === state.digest) previous = noteHashes(acknowledged);
  }
  let transfer = null;
  if (!(atPrevious && state.digest === digest) && etag !== '"' + digest + '"') {
    const delta = previous && diff(data, hashes, previous);
    if (!delta || delta.removed.length || delta.upserts.length) {
      // A lost remote index or a missing acknowledgement baseline requires a guarded full snapshot.
      // A concurrent write fails If-Match, and the next scheduled scan sees the new server revision.
      const method = delta ? "PATCH" : "PUT";
      const body = JSON.stringify(delta || data);
      const resp = await fetch(endpoint, {
        method, headers: { ...headers, "Content-Type": "application/json", "If-Match": etag, "X-Obsidian-Scope": policy.revision }, body,
        redirect: "error", signal: AbortSignal.timeout(120000),
      });
      if (!resp.ok) throw new Error("Vault sync HTTP " + resp.status);
      etag = resp.headers.get("etag");
      if (!etag || etag.startsWith("W/")) throw new Error("Missing acknowledgement from vault server");
      await resp.arrayBuffer();
      transfer = { method, bytes: Buffer.byteLength(body), upserts: delta ? delta.upserts.length : data.notes.length,
        removed: delta ? delta.removed.length : 0, at: new Date().toISOString() };
    }
  }
  if (!recorded || manifest.digest !== digest || transfer) {
    await writeJson(manifestPath, { endpoint, vault, scopeRevision: policy.revision, etag, digest, hashes });
  }
  await writeJson(statePath, { endpoint, vault, scopeRevision: policy.revision, digest, etag, library, lastSuccessAt: new Date().toISOString(),
    lastTransfer: transfer || state.lastTransfer, count: data.notes.length, pending });
  return { changed: !!transfer, count: data.notes.length, pending, parsed, bytes: transfer?.bytes || 0, transfer };

}

const entryPath = process.argv[1] && await fs.realpath(process.argv[1]).catch(() => null);
if (entryPath && import.meta.url === pathToFileURL(entryPath).href) {
  try {
    const result = await sync(process.argv[2]);
    if (result.transfer) {
      const { method, bytes, upserts, removed } = result.transfer;
      console.log(new Date().toISOString(), method, upserts, "updated,", removed, "removed,", bytes, "bytes;");
    }
    if (result.pending) console.log(new Date().toISOString(), result.pending, "notes pending local availability");
  } catch (err) {
    // The launchd log contains counters and error classes, never note titles, paths, or tokens.
    const detail = /^(Vault (sync|status|scope) HTTP|Vault scope changed during scan|Library index HTTP|Missing acknowledgement|A note is unavailable|Invalid vault sync scope)/.test(err.message) ? err.message : (err.code || err.cause?.code || err.name);
    console.error(new Date().toISOString(), "Vault sync will retry:", detail);
    process.exitCode = 1;
  }
}
