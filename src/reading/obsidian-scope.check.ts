import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import os from "node:os";
import path from "node:path";
import { startReader } from "./server.ts";
import { scopeMatcher } from "./obsidian-scope.ts";

const root = await mkdtemp(path.join(os.tmpdir(), "learn-directory-policy-"));
const folder = path.join(root, "data", "obsidian");
await mkdir(folder, { recursive: true });
const token = randomUUID() + randomUUID();
await writeFile(path.join(folder, "sync-token"), token, {mode: 0o600});
let server = await startReader({dir:root, port:0});
const api = (suffix = "") => new URL("api/learn/obsidian" + suffix, server.url);
const headers = { "content-type":"application/json", authorization:"Bearer " + token };
const json = (url: URL, method: string, data: unknown, extra: Record<string,string>={}) => fetch(url, {
  method, headers:{...headers,...extra}, body:JSON.stringify(data),
});
const note = (p:string, links: string[]=[]) => ({path:p, title:p.split("/").at(-1)!, links});
const hidden = "Personal/Only-private-memo.md", keep = "Personal/Papers/Methods.md", other = "Personalized/A.md";
const wholly = {vault:"Fixture", notes:[
  note("Home.md"), note(hidden), note(keep), note(other,[hidden,keep]), note("Case/Cafe\u0301/Lecture.md")
]};
try {
  assert((await json(api(),"PUT",wholly)).ok);
  const initial = await (await fetch(api("/scope"))).json();
  assert.deepEqual(initial.directories, ["Case","Case/Café","Personal","Personal/Papers","Personalized"]);
  assert.equal(initial.noteCount, 5);
  const scope = { vault:"Fixture", revision:initial.revision, defaultIncluded:true, rootIncluded:false,
    rules:[{path:"Personal",included:false},{path:"Personal/Papers",included:true},{path:"Case/Café",included:false}] };
  assert.equal((await json(api("/scope"),"POST",scope,{origin:"https://foreign.example"})).status,403);
  for (const invalid of ["../private", "/private", "a//b", ".hidden", "a\\b"]) {
    assert.equal((await json(api("/scope"),"POST",{...scope,rules:[{path:invalid,included:false}]})).status,400);
  }
  assert.equal((await json(api("/scope"),"POST",{...scope,vault:"Other"})).status,409);
  const staleBody = JSON.stringify(wholly);
  // Begin a real upload, deliberately leaving its final bytes outstanding as the scope changes.
  let delayed!: ReturnType<typeof request>;
  const response = new Promise<number>((resolve,reject) => {
    delayed = request(api(), { method:"PUT",headers:{...headers,"content-length":Buffer.byteLength(staleBody)} },
      (res) => { res.resume(); resolve(res.statusCode!); }).on("error",reject);
    delayed.write(staleBody.slice(0,6));
  });
  const temp = path.join(folder, randomUUID()+".tmp");
  await writeFile(temp, JSON.stringify(wholly));
  const saved = await json(api("/scope"),"POST",scope);
  assert.equal(saved.status,200);
  const view = await saved.json();
  delayed.end(staleBody.slice(6));
  assert.equal(await response,412);
  assert.notEqual(view.revision,initial.revision);
  await assert.rejects(stat(temp), {code:"ENOENT"});
  assert.equal(view.noteCount,2);
  let index = await (await fetch(api())).json();
  assert.deepEqual(index.notes.map((n:{path:string}) => n.path),[keep,other]);
  assert.deepEqual(index.notes[1].links,[keep]);
  assert.equal((await fetch(api(),{method:"HEAD"})).headers.get("x-obsidian-scope"),view.revision);
  assert.equal((await json(api(), "PUT", wholly)).status,412);
  assert.equal((await json(api("/scope"),"POST",scope)).status,409);
  // A broken or stale client claiming the correct revision cannot widen the stored dataset either.
  assert.equal((await json(api(),"PUT",wholly,{"x-obsidian-scope":view.revision})).status,200);
  index = await (await fetch(api())).json();
  assert.equal(index.notes.length,2);
  assert(!JSON.stringify(index).includes(hidden));
  assert.equal((await stat(path.join(folder,"scope.json"))).mode & 0o777,0o600);
  assert.equal((await stat(path.join(folder,"index.json"))).mode & 0o777,0o600);
  // A failed save must block unrelated graph reads until its pending cleanup can complete.
  await server.close();
  const evenNarrower = { ...scope, revision:randomUUID(), rules:[{path:"Personal",included:false}], defaultIncluded:false };
  await writeFile(path.join(folder,"scope-pending.json"), JSON.stringify(evenNarrower));
  await mkdir(path.join(root,"data","learning-topics"),{recursive:true});
  const damaged = path.join(root,"data","learning-topics","fixture.json");
  await writeFile(damaged,"{");
  server = await startReader({dir:root,port:0});
  assert.equal((await fetch(api())).status,500);
  const blocked = await fetch(new URL("api/learn/sessions",server.url));
  assert.equal(blocked.status,503);
  assert.equal(await blocked.text(),"同步目录仍在清理，请稍后再试。");
  await rm(damaged);
  assert.equal((await (await fetch(api("/scope"))).json()).revision,evenNarrower.revision);
  await assert.rejects(stat(path.join(folder,"scope-pending.json")),{code:"ENOENT"});
  assert.equal((await (await fetch(api())).json()).notes.length,0);
  assert.equal((await fetch(api("/scope"),{headers:{"x-forwarded-for":"127.0.0.1"}})).status,403);
  const allow = scopeMatcher({...scope, defaultIncluded:false, rootIncluded:true});
  assert(!allow("New/Private.md")); assert(allow("Root.md")); assert(allow(keep)); assert(!allow(other));
  console.log("Directory policy verified for nested and root notes, stale uploads, physical cleanup and crash recovery.");
} finally {
  await server.close();
  await rm(root,{recursive:true,force:true});
}
