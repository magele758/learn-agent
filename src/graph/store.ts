import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { emptyGraph, type Graph } from "./types.ts";

export const GRAPH_FILE = "data/knowledge/graph.json";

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

export async function loadGraph(dir: string, topic = "untitled"): Promise<Graph> {
  const file = path.join(dir, GRAPH_FILE);
  try {
    const raw = await readFile(file, "utf8");
    return JSON.parse(raw) as Graph;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // Older installs and the checked-in demo use this location. Personal writes go to ignored storage.
    try { return JSON.parse(await readFile(path.join(dir, "data/graph.json"), "utf8")) as Graph; }
    catch (legacyError) {
      if ((legacyError as NodeJS.ErrnoException).code === "ENOENT") return emptyGraph(topic);
      throw legacyError;
    }
  }
}

async function writeGraphFile(dir: string, graph: Graph): Promise<string> {
  const file = path.join(dir, GRAPH_FILE);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = path.join(
    path.dirname(file),
    `.graph-${process.pid}-${randomBytes(6).toString("hex")}.json.tmp`,
  );
  try {
    await writeFile(tmp, `${JSON.stringify(graph, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await rename(tmp, file);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
  return file;
}

export async function saveGraph(dir: string, graph: Graph): Promise<string> {
  return enqueue(dir, () => writeGraphFile(dir, graph));
}

/** Read-modify-write one data directory. mutate runs synchronously on the latest graph. */
export async function updateGraph(dir: string, mutate: (graph: Graph) => void): Promise<Graph> {
  return enqueue(dir, async () => {
    const graph = await loadGraph(dir);
    const before = JSON.stringify(graph);
    mutate(graph);
    if (JSON.stringify(graph) !== before) await writeGraphFile(dir, graph);
    return graph;
  });
}
