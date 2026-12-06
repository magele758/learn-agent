import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { saveGraph } from "../graph/store.ts";
import { emptyGraph } from "../graph/types.ts";
import { addAnnotation } from "./annotations.ts";
import { documentPath } from "./import-pdf.ts";
import { startReader } from "./server.ts";
import type { WebReadingDocument } from "./types.ts";

const dir = await mkdtemp(path.join(os.tmpdir(), "learn-discovery-http-"));
const token = randomBytes(32).toString("hex");
const envKeys = ["LEARN_CLIP_WRITE_TOKEN", "LEARN_OBSIDIAN_SYNC_TOKEN"] as const;
const savedEnv = envKeys.map(key => process.env[key]);
for (const key of envKeys) delete process.env[key];
for (const [folder, file] of [["learning-clips", "write-token"], ["obsidian", "sync-token"]]) {
  await mkdir(path.join(dir, "data", folder), { recursive: true });
  await writeFile(path.join(dir, "data", folder, file), token, { mode: 0o600 });
}
const json = {"content-type": "application/json"};
const authorized = {...json, authorization: "Bearer " + token};
const privateMarker = "PRIVATE-MARKER-FOR-NOTE-BODIES";
const prompts: string[] = [];
type ModelSource = {key: string; sourceGroup: string; sourcePages: string[]; kind: string; quote: string; focus: boolean};
async function complete(prompt: string) {
  prompts.push(prompt);
  assert(prompt.startsWith("TASK discover-connections\n"));
  assert(!prompt.includes(privateMarker), "Private note or annotation commentary was sent to the model");
  const request = JSON.parse(prompt.slice(prompt.indexOf("\n") + 1)) as {sources: ModelSource[]; question: string};
  const { sources, question } = request;
  if (question === "insufficient") return JSON.stringify({insufficient: true});
  const focus = sources.find(s => s.focus) || sources.find(s => s.kind === (question === "annotation" ? "annotation" : "claim"));
  assert(focus);
  const other = sources.find(s => s.sourceGroup !== focus.sourceGroup && s.kind === "chapter");
  assert(other);
  const same = sources.find(s => s.sourceGroup === focus.sourceGroup && s.key !== focus.key);
  const overlap = question.startsWith("overlap-")
    ? sources.find(s => s.key !== focus.key && s.kind === question.slice(8) && s.sourcePages.some(p => focus.sourcePages.includes(p))) : undefined;
  if (question.startsWith("overlap-")) {
    assert(overlap, "Fixtures of different types derived from the same actual page must have matching provenance");
    assert.equal(focus.sourceGroup, overlap.sourceGroup);
    assert(!prompt.includes("private-query-marker"));
  }
  const sourceKeys = overlap ? [focus.key, overlap.key] : question === "unknown-source" ? [focus.key, "fabricated-source"]
    : question === "same-book" ? [focus.key, same?.key] : question === "omit-focus" ? [other.key, sources.find(s=>s.kind==="claim")?.key]
    : [focus.key, other.key];
  return JSON.stringify({title: "A shared constraint: " + question, principle:"Feedback changes the next decision.",
    transfer:"Try the validation rule on a new deployment.", limit:"Feedback may arrive after the decision.",
    experiment:"Replay two identical inputs and compare decisions.", sourceKeys,
    sources:[{title:"Invented citation", quote:"This invented text must never be returned"}]});
}
let reader = await startReader({dir, port: 0, complete});
const api = (name: string) => new URL("api/learn/" + name, reader.url);
function post(endpoint: string, data: unknown, headers: Record<string,string> = json) {
  return fetch(api(endpoint), {method: "POST", headers, body: JSON.stringify(data)});
}
const rawClip = {url:"https://research.example/feedback", title:"Feedback loop",
  quote:"A controller uses an observation to choose the next action.",
  content:"Private clip notes are separated from the quoted evidence. ".repeat(12) + privateMarker,
  note:privateMarker};
async function saveBook(id:string, title:string, paragraphs:string[]) {
  const doc: WebReadingDocument = {id,kind:"web",title,sourceUrl:"https://"+id+".example/", importedAt:new Date().toISOString(),
    pages:paragraphs.map((p,i)=>({page:i+1,order:i,title:"Chapter "+(i+1),path:[],url:"https://"+id+".example/"+(i+1),
      text:p,blocks:[{kind:"paragraph",text:p}]}))};
  const file=documentPath(dir,id);
  await mkdir(path.dirname(file),{recursive:true});
  await writeFile(file,JSON.stringify(doc));
  return doc;
}
try {
  assert.deepEqual(await (await fetch(api("discoveries"))).json(), {discoveries:[]});
  assert.equal((await post("discoveries",{})).status,422);
  assert.equal(prompts.length,0);
  assert.equal((await post("clips",rawClip)).status,401);
  assert.equal((await post("clips",rawClip,{...json,authorization:"Bearer incorrect"})).status,401);
  assert.equal((await post("clips",rawClip,{...authorized,origin:"https://unrelated.example"})).status,403);
  assert.equal((await fetch(api("clips"),{headers:{origin:"https://unrelated.example"}})).status,403);
  assert.equal((await post("clips",{...rawClip,url:"file:///private"},authorized)).status,400);
  const extensionHeaders = {...authorized, origin:"chrome-extension://"+"a".repeat(32)};
  const parallel = await Promise.all([post("clips",rawClip,extensionHeaders),post("clips",rawClip,extensionHeaders)]);
  assert.deepEqual(parallel.map(r=>r.status).sort(),[200,201]);
  const saved = await Promise.all(parallel.map(r=>r.json()));
  const {clip,readerUrl} = saved[0];
  assert.equal(saved[1].clip.id,clip.id);
  assert.deepEqual(saved.map(s=>s.duplicate).sort(),[false,true]);
  assert.equal(readerUrl,"/learn?tab=library&clip="+clip.id);
  const [summary] = (await (await fetch(api("clips"))).json()).clips;
  assert.equal(summary.content,rawClip.content.slice(0,420));
  assert.deepEqual((await (await fetch(api("clips/"+clip.id))).json()).clip,clip);
  assert.equal((await fetch(api("clips/"+clip.id),{headers:{origin:extensionHeaders.origin}})).status,403);

  const a = await saveBook("web-feedback","Experiment Design",[
    "An observation must arrive before the next action because a decision cannot use future outcomes.",
    "A controlled comparison requires stable inputs to isolate the consequences of each decision."]);
  const b = await saveBook("web-regulation","Control Theory",[
    "A stable controller adapts the next intervention if the measured output diverges from the reference."]);
  const annotation = await addAnnotation(dir,{documentId:a.id,page:1,quote:"a decision cannot use future outcomes",note:privateMarker,document:a});
  const graph = emptyGraph("learning");
  graph.propositions.push({id:"decision-rule",text:"Delayed feedback limits adaptation in a closed loop.",status:"learning",evidence:[]});
  graph.propositions.push({id:"example",text:privateMarker,status:"unknown",evidence:[],isExample:true});
  await saveGraph(dir,graph);
  const vault = await fetch(api("obsidian"),{method:"PUT",headers:authorized,
    body:JSON.stringify({vault:"Private QA",notes:[{path:"Files/private.md",title:privateMarker,headings:[privateMarker],terms:["private"],body:privateMarker}]})});
  assert.equal(vault.status,200);
  const chapter = {documentId:a.id,page:1};
  const exactQuotes = new Set([a.pages[0].text,a.pages[1].text,b.pages[0].text,annotation.quote,rawClip.quote,graph.propositions[0].text]);
  let confirmedId = "";
  for (const [kind,focus] of [
    ["chapter",chapter],["clip",{clipId:clip.id}],["annotation",{}],["claim",{}],
  ] as const) {
    const response = await post("discoveries",{...focus,question:kind});
    assert.equal(response.status,200);
    const {discoveries:[idea]} = await response.json();
    assert.equal(idea.status,"candidate");
    const source = idea.sources.find((s:ModelSource)=>s.kind===kind);
    assert(source, "missing expected "+kind+" evidence");
    for (const s of idea.sources) assert(exactQuotes.has(s.quote),"Unverified quote in persisted discovery");
    assert(!JSON.stringify(idea).includes("Invented citation"));
    const replay = await fetch(new URL(source.url,reader.url));
    assert.equal(replay.status,200);
    if (kind==="chapter") {
      assert.equal(source.documentId,a.id);
      assert.equal(source.page,1);
      confirmedId=idea.id;
    }
    if (kind==="annotation")
      assert.match(await replay.text(), /data-open-quote="a decision cannot use future outcomes"/);
  }
  const count = async () => (await (await fetch(api("discoveries"))).json()).discoveries.length;
  assert.equal(await count(),4);
  for (const question of ["unknown-source","same-book","omit-focus"]) {
    const before: number=prompts.length;
    assert.equal((await post("discoveries",{...chapter,question})).status,503);
    assert.equal(prompts.length-before,2);
  }
  assert.deepEqual(await (await post("discoveries",{question:"insufficient"})).json(),{discoveries:[]});
  assert.equal((await post("discoveries",{documentId:a.id,page:999})).status,422);
  assert.equal((await post("discoveries",{documentId:a.id,page:0})).status,400);
  assert.equal((await fetch(api("discoveries"),{headers:{origin:"https://unrelated.example"}})).status,403);
  assert.equal(await count(),4);
  const state = async(action:string) => (await (await post("discoveries/"+confirmedId+"/"+action,{})).json()).discovery.status;
  assert.equal(await state("confirm"),"confirmed");
  assert.equal(await state("confirm"),"confirmed");
  await reader.close();
  reader=await startReader({dir,port:0,complete});
  const persisted=(await (await fetch(api("discoveries"))).json()).discoveries.find((r:{id:string})=>r.id===confirmedId);
  assert.equal(persisted.status,"confirmed");
  assert.equal(await state("unconfirm"),"candidate");
  assert.equal(await count(),4);
  assert.equal((await (await fetch(api("clips"))).json()).clips.length,1);
  // Multiple saved representations of one article are traceable evidence, not independent corroboration.
  const alias = await (await post("clips", {...rawClip, url:rawClip.url+"?utm_source=private-query-marker#p2", quote:"A second distinct passage from the same article."}, authorized)).json();
  assert.equal((await post("discoveries",{clipId:alias.clip.id,question:"overlap-clip"})).status,503);
  const origin = await saveBook("web-provenance","Original publication",["The original publication records how a control input causes a measurable change in downstream observations."]);
  const originalPage = origin.pages[0];
  const marker = await addAnnotation(dir,{documentId:origin.id,page:1,quote:"a measurable change in downstream observations",note:"",document:origin});
  graph.propositions.push({id:"saved-proposition",text:"This conclusion is derived from the observed consequence of one input.",status:"learning",evidence:[],
    sources:[{documentId:origin.id,page:1,quote:marker.quote,annotationId:marker.id}]});
  await saveGraph(dir,graph);
  await post("clips",{...rawClip,url:originalPage.url+"/?utm_source=private-query-marker#observation",quote:originalPage.text},authorized);
  for(const kind of ["clip","claim","annotation"]) {
    assert.equal((await post("discoveries",{documentId:origin.id,page:1,question:"overlap-"+kind})).status,503);
  }
  assert.equal(await count(),4);
  console.log("Discovery evidence, clip ingestion and privacy checks passed");
} finally {
  await reader.close();
  for (const [index,key] of envKeys.entries()) {
    if (savedEnv[index]===undefined) delete process.env[key];
    else process.env[key]=savedEnv[index];
  }
  await rm(dir,{recursive:true,force:true});
}
