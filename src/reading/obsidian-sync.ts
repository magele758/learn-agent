import { createHash, timingSafeEqual } from "node:crypto";
import { readFile, rm, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { hostname } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import ipaddr from "ipaddr.js";
import { webUrl } from "./web-fetch.ts";

import { withVaultLock } from "./obsidian-lock.ts";
import { commitScope, currentScope, filterIndex, indexedPayload, parseScope, recoverScope,
  scopeView, ScopeError, writePrivate, type VaultScope } from "./obsidian-scope.ts";


const MAX_BYTES = 64 * 1024 * 1024;
const compress = promisify(gzip);
const EMPTY = { vault: "", notes: [], revision: "", syncedAt: null };
const invalid = () => new SyncError(400, "笔记索引格式无效。");

export class SyncError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function waitForObsidianScope(dir: string) {
  try {
    await withVaultLock(dir, () => recoverScope(dir));
  } catch {
    // Filesystem and JSON parser errors can include the path or contents of a private note.
    throw new SyncError(503, "同步目录仍在清理，请稍后再试。");
  }
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

async function setting(file: string, env: string): Promise<string> {
  if (process.env[env] !== undefined) return process.env[env]!.trim();
  try {
    return (await readFile(file, "utf8")).trim();
  } catch (error) {
    if (missing(error)) return "";
    throw error;
  }
}

function address(input?: string): string {
  return input && isIP(input) ? ipaddr.process(input).toString() : "";
}

async function requirePrivatePeer(req: IncomingMessage, folder: string, extension = false, workspace = false) {
  const peer = address(req.socket.remoteAddress);
  const host = req.headers.host;
  const parsed = host && /^[\w.:[\]-]+$/.test(host) ? URL.parse("http://" + host) : null;
  const name = parsed?.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const refused = () => new SyncError(403, "此设备无法访问同步笔记库。");
  if (!name || !peer || (name !== "localhost" && name !== hostname().toLowerCase() &&
      address(name) !== address(req.socket.localAddress))) throw refused();

  const site = req.headers["sec-fetch-site"];
  const navigation = workspace && req.method === "GET" && req.headers["sec-fetch-mode"] === "navigate" &&
    req.headers["sec-fetch-dest"] === "document";
  if (!extension && !navigation && site && site !== "same-origin" && site !== "none") throw refused();
  if (req.headers.origin && req.headers.origin !== parsed!.origin && !extension && !navigation) throw refused();
  // Only direct connections identify the Mac. Do not trust addresses supplied by a forwarder.
  if (req.headers.forwarded || req.headers["x-forwarded-for"]) throw refused();
  if (ipaddr.process(peer).range() === "loopback") return;
  if (workspace && peer === address(req.socket.localAddress)) return;
  const peers = await setting(path.join(folder, "allowed-peers"), "LEARN_OBSIDIAN_ALLOWED_PEERS");
  if (!peers.split(/[\s,]+/).some((entry) => address(entry) === peer)) throw refused();
}

/** Once a private library is paired, the reader, its PDF bytes, and study APIs share its device boundary. */
export async function requirePairedWorkspacePeer(req: IncomingMessage, dir: string) {
  const folder = path.join(dir, "data", "obsidian");
  if (!process.env.LEARN_OBSIDIAN_SYNC_TOKEN && !process.env.LEARN_OBSIDIAN_ALLOWED_PEERS) {
    try { await stat(folder); } catch (e) { if (missing(e)) return; throw e; }
  }
  await requirePrivatePeer(req, folder, false, true);
}

export function requireLearningPeer(req: IncomingMessage, dir: string, clipWrite = false) {
  const extension = clipWrite && /^chrome-extension:\/\/[a-p]{32}$/.test(req.headers.origin ?? "");
  return requirePrivatePeer(req, path.join(dir, "data", "obsidian"), extension);
}

export async function requireFileToken(req: IncomingMessage, file: string, env: string) {
  const token = await setting(file, env);
  const supplied = /^Bearer ([^\s]+)$/.exec(req.headers.authorization ?? "")?.[1];
  const hash = (s: string) => createHash("sha256").update(s).digest();
  if (token.length < 32 || !supplied || !timingSafeEqual(hash(token), hash(supplied))) {
    throw new SyncError(401, "需要有效的笔记库同步凭据。");
  }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

function label(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw invalid();
  }
  return value;
}

function notePath(value: unknown): string {
  const name = label(value, 2048);
  if (!/\.md$/i.test(name) || name.includes("\\") || name.split("/").some((p) => !p || p.startsWith("."))) {
    throw invalid();
  }
  return name;
}

function list(value: unknown, max: number, convert: (item: unknown) => string) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) throw invalid();
  return [...new Set(value.map(convert))];
}

function publicReference(value: unknown): string {
  const raw = label(value, 4096);
  try {
    const url = webUrl(raw);
    url.search = "";
    return url.href;
  } catch {
    // Indexing an ordinary local or authenticated URL should never prevent syncing its note.
    return "";
  }
}

function snapshot(value: unknown) {
  const input = record(value);
  const vault = label(input.vault, 256);
  if (vault.includes("/") || vault.includes("\\") || !Array.isArray(input.notes) || input.notes.length > 40_000) {
    throw invalid();
  }
  const paths = new Set<string>();
  const notes = input.notes.map((item: unknown) => {
    const note = record(item);
    const location = notePath(note.path);
    if (paths.has(location)) throw invalid();
    paths.add(location);
    // Persist only the explicit index fields, even if a client sends extra properties.
    return {
      path: location,
      title: label(note.title, 2048),
      aliases: list(note.aliases, 96, (s) => label(s, 256)),
      tags: list(note.tags, 96, (s) => label(s, 256)),
      headings: list(note.headings, 512, (s) => label(s, 2048)),
      links: list(note.links, 512, notePath),
      terms: list(note.terms, 96, (s) => label(s, 256)),
      urls: list(note.urls, 64, publicReference).filter(Boolean),
    };
  });
  notes.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { vault, notes };
}

type Snapshot = ReturnType<typeof snapshot>;
function changes(value: unknown) {
  const patch = record(value);
  const { vault, notes: upserts } = snapshot({ vault: patch.vault, notes: patch.upserts });
  if (!Array.isArray(patch.removed)) throw invalid();
  const removed = list(patch.removed, 40_000, notePath);
  const deleted = new Set(removed);
  if (upserts.some((note) => deleted.has(note.path))) throw invalid();
  return { vault, upserts, removed };
}

function applyChanges(index: StoredIndex, patch: ReturnType<typeof changes>): Snapshot {
  const prior: Snapshot = JSON.parse(index.body);
  if (prior.vault !== patch.vault) throw new SyncError(412, "笔记库已变更，请重新同步。");
  const merged = new Map(prior.notes.map((note) => [note.path, note]));
  for (const location of patch.removed) merged.delete(location);
  for (const note of patch.upserts) merged.set(note.path, note);
  if (merged.size > 40_000) throw invalid();
  return { vault: prior.vault, notes: [...merged.keys()].sort().map((key) => merged.get(key)!) };
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new SyncError(415, "请提交 JSON 格式的笔记索引。");
  }
  const tooLarge = () => new SyncError(413, "笔记索引超过 64 MiB。");
  if (Number(req.headers["content-length"]) > MAX_BYTES) throw tooLarge();
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > MAX_BYTES) throw tooLarge();
    chunks.push(chunk);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks, length).toString("utf8"));
  } catch {
    throw invalid();
  }
  return parsed;
}

interface StoredIndex {
  body: string;
  revision: string;
  syncedAt: string | null;
  compressed?: Promise<Buffer>;
}

const initial: StoredIndex = { body: JSON.stringify(EMPTY), revision: "", syncedAt: null };
const etag = (index: StoredIndex) => '"' + (index.revision || "empty") + '"';

export function obsidianSync(dir: string) {
  const folder = path.join(dir, "data", "obsidian");
  const file = path.join(folder, "index.json");
  let cache: { key: string; value: StoredIndex } | undefined;

  async function current(): Promise<StoredIndex> {
    try {
      const info = await stat(file, { bigint: true });
      const key = [info.ino, info.ctimeNs, info.size].join("-");
      if (cache?.key === key) return cache.value;
      const body = await readFile(file, "utf8");
      const { revision, syncedAt } = JSON.parse(body);
      if (typeof revision !== "string" || typeof syncedAt !== "string") throw new Error("invalid index");
      const value = { body, revision, syncedAt };
      cache = { key, value };
      return value;
    } catch (error) {
      if (!missing(error)) throw error;
      cache = undefined;
      return initial;
    }
  }

  async function underScope<T>(op: (scope: VaultScope) => Promise<T>) {
    return withVaultLock(dir, async () => {
      await recoverScope(dir);
      return op(await currentScope(dir));
    });
  }

  return async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("cache-control", "private, no-store");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("cross-origin-resource-policy", "same-origin");
    try {
      await requirePrivatePeer(req, folder);
      if (new URL(req.url || "/", "http://localhost").pathname === "/api/learn/obsidian/scope") {
        if (req.method !== "GET" && req.method !== "POST") throw new SyncError(405, "不支持这个请求。");
        const change = req.method === "POST" ? parseScope(await readJsonBody(req)) : undefined;
        const view = await underScope(async (prior) => {
          const before = JSON.parse((await current()).body) as Snapshot;
          if (!change) return scopeView(prior, before);
          const updated = await commitScope(dir, change, prior, before.vault);
          return scopeView(updated, JSON.parse((await current()).body));
        });
        res.writeHead(200, { "content-type":"application/json; charset=utf-8" }).end(JSON.stringify(view));
        return;
      }
      if (req.method === "GET" || req.method === "HEAD") {
        await underScope(async (scope) => {
          res.setHeader("x-obsidian-scope", scope.revision);
          const index = await current();
          const encoding = String(req.headers["accept-encoding"] ?? "");
          const compressed = index.body.length > 2048 && /(?:^|,)\s*gzip\s*(?:,|$)/i.test(encoding);
          const tag = etag(index);
          res.setHeader("cache-control", "private, no-cache, must-revalidate");
          res.setHeader("vary", "Accept-Encoding");
          res.setHeader("etag", compressed ? "W/" + tag : tag);
          if (compressed) res.setHeader("content-encoding", "gzip");
          if (req.headers["if-none-match"]?.split(",").some((t) => t.trim().replace(/^W\//, "") === tag || t.trim() === "*")) {
            res.writeHead(304).end();
          } else {
            res.setHeader("content-type", "application/json; charset=utf-8");
            if (req.method === "HEAD") res.end();
            else if (compressed) {
              index.compressed ??= compress(index.body);
              res.end(await index.compressed);
            } else res.end(index.body);
          }
        });
        return;
      }
      if (req.method !== "PUT" && req.method !== "PATCH" && req.method !== "DELETE") throw new SyncError(405, "不支持这个请求。");
      await requireFileToken(req, path.join(folder, "sync-token"), "LEARN_OBSIDIAN_SYNC_TOKEN");
      if (req.method === "PATCH" && !req.headers["if-match"]) throw new SyncError(428, "增量同步需要先确认索引版本。");
      const checkScope = (scope: VaultScope) => {
        const claimed = req.headers["x-obsidian-scope"] ?? "0";
        if (claimed !== scope.revision) throw new ScopeError(412, "同步目录已更新，请重新扫描。");
      };
      await underScope(async (scope) => checkScope(scope));
      const full = req.method === "PUT" ? snapshot(await readJsonBody(req)) : null;
      const patch = req.method === "PATCH" ? changes(await readJsonBody(req)) : null;
      const index = await underScope(async (scope) => {
        checkScope(scope);
        const old = await current();
        if (req.headers["if-match"] && req.headers["if-match"] !== etag(old)) {
          throw new SyncError(412, "索引已更新，请重新检查版本。");
        }
        const payload = patch ? applyChanges(old, patch) : full;
        if (!payload) {
          await rm(file, { force: true });
          cache = undefined;
          return initial;
        }
        const next = indexedPayload(filterIndex(payload, scope));
        if (next.length > MAX_BYTES) throw new SyncError(413, "笔记索引超过 64 MiB。");
        if (next.revision === old.revision) return old;
        await writePrivate(file, next.body);
        cache = undefined;
        return next;
      });
      res.writeHead(200, { etag: etag(index), "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ revision: index.revision, syncedAt: index.syncedAt }));
    } catch (error) {
      req.resume();
      const failure = error instanceof SyncError || error instanceof ScopeError ? error : new SyncError(500, "暂时无法读写笔记索引。");
      res.writeHead(failure.status, { "content-type": "text/plain; charset=utf-8" }).end(failure.message);
    }
  };
}
