import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { StudyError, type StudySession } from "./lesson-types.ts";

const tails = new Map<string, Promise<void>>();

function enqueue<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const key = path.resolve(dir);
  const previous = tails.get(key) ?? Promise.resolve();
  const result = previous.then(run, run);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  tails.set(key, tail);
  void tail.then(() => {
    if (tails.get(key) === tail) tails.delete(key);
  });
  return result;
}

const SESSION_ID = /^[A-Za-z0-9_-]{1,120}$/;

export function sessionFile(dir: string, id: string): string {
  if (!SESSION_ID.test(id)) throw new StudyError(400, "无效的会话编号");
  return path.join(dir, "data", "study-sessions", `${id}.json`);
}

export function withSessions<T>(dir: string, run: () => Promise<T>): Promise<T> {
  return enqueue(dir, run);
}

export async function loadSession(dir: string, id: string): Promise<StudySession> {
  try {
    const raw = await readFile(sessionFile(dir, id), "utf8");
    const parsed = JSON.parse(raw) as StudySession;
    if (!parsed || parsed.id !== id) throw new StudyError(404, "没有这堂课");
    return parsed;
  } catch (error) {
    if (error instanceof StudyError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new StudyError(404, "没有这堂课");
    throw error;
  }
}

export async function saveSession(dir: string, session: StudySession): Promise<void> {
  const file = sessionFile(dir, session.id);
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = path.join(
    path.dirname(file),
    `.session-${process.pid}-${randomBytes(6).toString("hex")}.json.tmp`,
  );
  try {
    const updatedAt = new Date().toISOString();
    await writeFile(tmp, `${JSON.stringify({ ...session, updatedAt })}\n`);
    await rename(tmp, file);
    session.updatedAt = updatedAt;
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}

export async function listSessions(dir: string): Promise<Array<StudySession & { updatedAt: string }>> {
  const folder = path.join(dir, "data", "study-sessions");
  let names: string[];
  try {
    names = await readdir(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const sessions: Array<StudySession & { updatedAt: string }> = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const file = path.join(folder, name);
      const parsed = JSON.parse(await readFile(file, "utf8")) as StudySession;
      if (parsed && typeof parsed.id === "string") {
        const updatedAt = parsed.updatedAt || (await stat(file)).mtime.toISOString();
        sessions.push({ ...parsed, updatedAt });
      }
    } catch {
      // A damaged file should not hide the other sessions.
    }
  }
  sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  return sessions;
}
