import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const window = {};
vm.runInNewContext(await readFile(new URL("./chapter-notes.js", import.meta.url), "utf8"), {
  window, URL, Intl, URLSearchParams
});
const { match } = window.ChapterNotes;
const note = (name, fields = {}) => ({
  path: name + ".md", title: name, headings: [], terms: [], urls: [], ...fields,
});
const chapter = { title: "Introduction", url: "https://guide.example/start/",
  excerpt: "Bombadil uses property-based testing for user interfaces. Run it in CI in your local developer environment." };
const notes = [
  note("Source", { urls: ["https://guide.example/start#heading"] }),
  note("Testing memo", { terms: ["bombadil"] }),
  note("基于属性的测试"),
  note("Local environment", { terms: ["developer", "local", "introduction"] }),
];
const matched = match(notes, chapter, "The Bombadil Manual (browser)");
assert.equal(matched[0].note.title, "Source");
assert.match(matched[0].reason, /引用/);
assert(matched.some(m => m.note.title === "Testing memo"));
assert(matched.some(m => m.note.title === "基于属性的测试"));
assert(!matched.some(m => m.note.title === "Local environment"));
const unrelated = match(notes, { ...chapter, title: "Emitting traces", url: "https://guide.example/other",
  excerpt: "Inspect span attributes in the timeline." }, "The Bombadil Manual (browser)");
assert.equal(unrelated.length, 0);
console.log("chapter-note matching ok");
