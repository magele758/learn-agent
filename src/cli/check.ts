import { GRAPH_FILE } from "../graph/store.ts";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Graph } from "../graph/types.ts";
import { isExampleProposition } from "../graph/types.ts";
import { runDemo } from "./run.ts";

const reasons: string[] = [];

function check(ok: boolean, reason: string): void {
  if (!ok) reasons.push(reason);
}

const dir = await mkdtemp(path.join(os.tmpdir(), "learn-agent-demo-"));
try {
  await runDemo(dir);
  const raw = await readFile(path.join(dir, GRAPH_FILE), "utf8");
  const graph = JSON.parse(raw) as Graph;
  const prior = graph.propositions.find((item) => item.id === "prior");
  const claim = graph.propositions.find((item) => item.id === "claim");
  check(prior?.isExample === true && claim?.isExample === true, "demo provenance is missing");
  if (prior) {
    const legacy = { ...prior, isExample: undefined };
    check(isExampleProposition("local-demo", legacy), "legacy demo is counted as personal");
    check(!isExampleProposition("my-topic", legacy), "a personal proposition was labeled as a demo");
    check(!isExampleProposition("local-demo", { ...legacy, text: "My own definition" }), "updated personal definition was labeled as a demo");
  }
  check(prior?.status === "stable", `prior.status=${prior?.status ?? "missing"}`);
  check(claim?.status === "unknown", `claim.status=${claim?.status ?? "missing"}`);
  check(graph.dependencies.length === 1, `dependencies.length=${graph.dependencies.length}`);
  check(graph.reasoning.length >= 1, `reasoning.length=${graph.reasoning.length}`);
  check(graph.practice.length >= 1, `practice.length=${graph.practice.length}`);
} catch (error) {
  reasons.push(error instanceof Error ? error.message : String(error));
} finally {
  await rm(dir, { recursive: true, force: true });
}

if (reasons.length > 0) {
  for (const reason of reasons) console.log(reason);
  process.exitCode = 1;
} else {
  console.log("ok");
}
