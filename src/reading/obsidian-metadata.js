"use strict";

// Shared by the browser file picker and the Mac vault sync process.
globalThis.ObsidianMetadata = (function () {
  const normalize = (value) => value.normalize("NFKC").toLowerCase().trim();
  const unique = (values) => [...new Set(values.filter(Boolean))];
  const stem = (path) => path.split("/").pop().replace(/\.md$/i, "");
  function scalar(value) {
    return value
      .trim()
      .replace(/^(['"])(.*)\1$/, "$2")
      .trim();
  }
  function propertyValues(value) {
    if (!value.startsWith("[") || !value.endsWith("]")) return [scalar(value)];
    const parts = value.slice(1, -1).match(/"[^"]*"|'[^']*'|[^,]+/g) || [];
    return parts.map(scalar);
  }
  function noteMetadata(path, markdown) {
    const source = markdown.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    const front = /^---[ \t]*\n([\s\S]*?)\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(source);
    const fields = { title: [], aliases: [], tags: [] };
    if (front) {
      let key;
      for (const line of front[1].split("\n")) {
        const property = /^([\w-]+):\s*(.*)$/.exec(line);
        const listValue = /^\s*-\s+(.+)$/.exec(line);
        if (property) {
          key = { alias: "aliases", tag: "tags" }[property[1]] || property[1];
          if (Object.hasOwn(fields, key) && property[2]) fields[key].push(...propertyValues(property[2]));
        } else if (listValue && Object.hasOwn(fields, key)) {
          fields[key].push(scalar(listValue[1]));
        }
      }
    }
    const body = source.slice(front?.[0].length || 0);
    const headings = [];
    const tags = fields.tags.map((tag) => tag.replace(/^#/, ""));
    const targets = [];
    let firstTitle;
    let fence;
    // Code examples are common in technical vaults and often contain literal tags or wikilinks.
    const content = body.replace(/<!--[\s\S]*?-->|%%[\s\S]*?%%/g, "");
    for (const line of content.split("\n")) {
      const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (fence) {
        if (marker?.[0] === fence[0] && marker.length >= fence.length) fence = null;
        continue;
      }
      if (marker) {
        fence = marker;
        continue;
      }
      const text = line.replace(/(`+)[\s\S]*?\1/g, "");
      const heading = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
      if (heading) {
        headings.push(heading[2]);
        if (!firstTitle && heading[1] === "#") firstTitle = heading[2];
      }
      for (const match of text.matchAll(/\[\[([^\]\n]+)\]\]/g)) {
        targets.push(match[1].split(/[|#]/, 1)[0].trim());
      }
      for (const match of text
        .replace(/\[\[[^\]]+\]\]/g, "")
        .matchAll(/(?:^|[\s([{])#([\p{L}\p{M}\p{N}_/-]+)/gu)) {
        if (!/^\d+$/.test(match[1])) tags.push(match[1]);
      }
    }
    const title = fields.title[0] || firstTitle || stem(path);
    const keywords = unique([stem(path), title, ...fields.aliases, ...tags, ...headings]);
    return {
      path,
      title,
      aliases: unique(fields.aliases),
      tags: unique(tags),
      headings: unique(headings),
      keywords,
      tokens: terms(keywords.join(" ")),
      links: unique(targets),
    };
  }
  function resolveLinks(notes) {
    const byPath = new Map(),
      byName = new Map();
    function add(map, key, path) {
      key = normalize(key);
      const bucket = map.get(key) || new Set();
      bucket.add(path);
      map.set(key, bucket);
    }
    function one(map, key) {
      const bucket = map.get(normalize(key));
      return bucket?.size === 1 ? bucket.values().next().value : null;
    }
    function normalizedPath(path) {
      const result = [];
      for (const part of path.split("/")) {
        if (part === "..") {
          if (!result.length) return null;
          result.pop();
        } else if (part && part !== ".") result.push(part);
      }
      return result.join("/").replace(/\.md$/i, "");
    }
    for (const note of notes) {
      add(byPath, note.path.replace(/\.md$/i, ""), note.path);
      for (const name of [stem(note.path), note.title, ...note.aliases]) add(byName, name, note.path);
    }
    for (const note of notes) {
      const folder = note.path.slice(0, note.path.lastIndexOf("/") + 1);
      note.links = unique(
        note.links.map((target) => {
          const clean = normalizedPath(target);
          if (clean && !/^\.\.?\//.test(target) && (target.includes("/") || !folder)) {
            const absolute = one(byPath, clean);
            if (absolute) return absolute;
          }
          const relative = normalizedPath(folder + target);
          return (
            (relative && one(byPath, relative)) || (!target.includes("/") && one(byName, clean || target))
          );
        }),
      ).filter((path) => path !== note.path);
    }
  }
  const stopwords = new Set([
    "the",
    "and",
    "for",
    "with",
    "are",
    "this",
    "that",
    "from",
    "what",
    "如何",
    "可以",
    "以及",
    "需要",
    "为什么",
    "什么",
    "使用",
    "通过",
    "一个",
    "这些",
    "这个",
    "它们",
    "我们",
    "学习",
  ]);
  const segmenter =
    typeof Intl.Segmenter === "function" ? new Intl.Segmenter("zh", { granularity: "word" }) : null;
  function terms(text) {
    const normalized = normalize(text);
    const words = segmenter
      ? [...segmenter.segment(normalized)].filter((x) => x.isWordLike).map((x) => x.segment)
      : normalized.match(/[a-z0-9_]+|[\p{Script=Han}]{2,}/gu) || [];
    return unique(words.filter((word) => word.length > 1 && !stopwords.has(word)));
  }
  return { normalize, stem, noteMetadata, resolveLinks, stopwords, terms };
})();
