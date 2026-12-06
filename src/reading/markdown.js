"use strict";

// Shared zero-dependency Markdown parser & renderer for browser (<script>) and Node (import "./markdown.js").
globalThis.LearnMarkdown = (function () {
  var HTML_ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  var DECODE_ENTITIES = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };
  var ESCAPABLE = new Set("\\`*_{}[]()#+-.!|~<>".split(""));
  var DANGEROUS_SCHEME = /^(?:javascript|vbscript|data|file|blob):/i;
  var SAFE_LANG = /^[A-Za-z0-9_+.#-]{1,32}$/;

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, function (ch) {
      return HTML_ENTITIES[ch];
    });
  }

  function decodeHtml(value) {
    return String(value ?? "").replace(/&(?:amp|lt|gt|quot|#39);/g, function (ent) {
      return DECODE_ENTITIES[ent] || ent;
    });
  }

  function htmlToPlainText(html) {
    return decodeHtml(
      String(html || "")
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<\/(?:t[dh])>/gi, "\t")
        .replace(/<\/(?:p|div|h[1-6]|li|tr|blockquote|pre)>/gi, "\n")
        .replace(/<hr\s*\/?>/gi, "\n")
        .replace(/<[^>]+>/g, ""),
    )
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function normalizeNewlines(source) {
    return String(source ?? "")
      .replace(/^\uFEFF/, "")
      .replace(/\r\n?/g, "\n");
  }

  function unquoteYaml(value) {
    var trimmed = value.trim();
    if (trimmed.length >= 2) {
      var first = trimmed[0];
      var last = trimmed[trimmed.length - 1];
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        return trimmed.slice(1, -1).trim();
      }
    }
    return trimmed;
  }

  function parseInlineYamlList(raw) {
    var inner = raw.slice(1, -1).trim();
    if (!inner) return [];
    var parts = inner.match(/"[^"]*"|'[^']*'|[^,]+/g) || [];
    return parts.map(unquoteYaml).filter(Boolean);
  }

  function extractFrontmatter(source) {
    var text = normalizeNewlines(source);
    var match = /^---[ \t]*\n([\s\S]*?)\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(text);
    if (!match) return { title: undefined, tags: [], meta: [], body: text };

    var block = match[1];
    var lines = block.split("\n");
    var hasValidKey = false;
    var title;
    var tags = [];
    var meta = [];
    var currentListKey = null;

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (!line.trim() || /^\s*#/.test(line)) continue;
      var listItem = /^\s*-\s+(.+)$/.exec(line);
      if (listItem && currentListKey) {
        var val = unquoteYaml(listItem[1]);
        if (currentListKey === "tags" && val) tags.push(val.replace(/^#/, ""));
        continue;
      }
      var kv = /^([A-Za-z0-9_\-\u4e00-\u9fff]+)[ \t]*:[ \t]*(.*)$/.exec(line);
      if (!kv) {
        // Not valid YAML frontmatter (e.g. a horizontal rule at top of doc).
        if (!hasValidKey) return { title: undefined, tags: [], meta: [], body: text };
        currentListKey = null;
        continue;
      }
      hasValidKey = true;
      var rawKey = kv[1].trim();
      var lowerKey = rawKey.toLowerCase();
      var rawVal = kv[2].trim();
      currentListKey = null;

      if (lowerKey === "title") {
        if (rawVal) title = unquoteYaml(rawVal);
      } else if (lowerKey === "tags" || lowerKey === "tag") {
        if (!rawVal) {
          currentListKey = "tags";
        } else if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
          var list = parseInlineYamlList(rawVal);
          for (var j = 0; j < list.length; j++) tags.push(list[j].replace(/^#/, ""));
        } else {
          var single = unquoteYaml(rawVal).replace(/^#/, "");
          if (single) tags.push(single);
        }
      } else if (rawVal) {
        var cleaned = rawVal.startsWith("[") && rawVal.endsWith("]")
          ? parseInlineYamlList(rawVal).join(", ")
          : unquoteYaml(rawVal);
        if (cleaned) meta.push({ key: rawKey, value: cleaned });
      }
    }

    if (!hasValidKey) return { title: undefined, tags: [], meta: [], body: text };
    var uniqueTags = [];
    var seenTags = new Set();
    for (var t = 0; t < tags.length; t++) {
      if (!seenTags.has(tags[t])) {
        seenTags.add(tags[t]);
        uniqueTags.push(tags[t]);
      }
    }
    return {
      title: title,
      tags: uniqueTags,
      meta: meta,
      body: text.slice(match[0].length),
    };
  }

  function isAsciiWord(ch) {
    return !!ch && /[A-Za-z0-9]/.test(ch);
  }

  function classifyUrl(rawUrl) {
    var trimmed = rawUrl.trim();
    if (!trimmed) return { kind: "unsafe", href: "" };
    var stripped = trimmed.replace(/[\x00-\x20]+/g, "");
    if (DANGEROUS_SCHEME.test(stripped)) return { kind: "unsafe", href: "" };
    if (trimmed.startsWith("#")) return { kind: "anchor", href: trimmed };
    if (/^https?:\/\//i.test(trimmed)) {
      try {
        var parsed = new URL(trimmed);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          return { kind: "external", href: parsed.href };
        }
      } catch {}
      return { kind: "unsafe", href: "" };
    }
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(stripped)) {
      return { kind: "unsafe", href: "" };
    }
    return { kind: "relative", href: trimmed };
  }

  function findClosingBracket(text, start) {
    var depth = 0;
    var i = start;
    while (i < text.length) {
      var ch = text[i];
      if (ch === "\\" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (ch === "`") {
        var ticks = 0;
        while (i + ticks < text.length && text[i + ticks] === "`") ticks++;
        var close = text.indexOf("`".repeat(ticks), i + ticks);
        if (close !== -1) {
          i = close + ticks;
          continue;
        }
        i += ticks;
        continue;
      }
      if (ch === "[") depth++;
      else if (ch === "]") {
        depth--;
        if (depth === 0) return i;
      }
      i++;
    }
    return -1;
  }

  function parseLinkDestination(text, openParenIndex) {
    var i = openParenIndex + 1;
    while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
    if (i >= text.length) return null;

    var url = "";
    var title = "";

    if (text[i] === "<") {
      var closeAngle = text.indexOf(">", i + 1);
      if (closeAngle === -1) return null;
      url = text.slice(i + 1, closeAngle);
      i = closeAngle + 1;
    } else {
      var depth = 0;
      var urlStart = i;
      while (i < text.length) {
        var ch = text[i];
        if (ch === "\\" && i + 1 < text.length) {
          i += 2;
          continue;
        }
        if (ch === "(") depth++;
        else if (ch === ")") {
          if (depth === 0) break;
          depth--;
        } else if ((ch === " " || ch === "\t") && depth === 0) {
          break;
        }
        i++;
      }
      url = text.slice(urlStart, i);
    }

    while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;

    if (i < text.length && (text[i] === '"' || text[i] === "'")) {
      var quote = text[i++];
      var titleStart = i;
      while (i < text.length && text[i] !== quote) {
        if (text[i] === "\\" && i + 1 < text.length) i += 2;
        else i++;
      }
      if (i >= text.length) return null;
      title = text.slice(titleStart, i);
      i++;
      while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
    }

    if (i >= text.length || text[i] !== ")") return null;
    return { url: url, title: title, end: i + 1 };
  }

  function findDelimiterClose(text, start, delim, requireWordBoundary) {
    var len = delim.length;
    var i = start;
    while (i <= text.length - len) {
      var ch = text[i];
      if (ch === "\\" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (ch === "`") {
        var ticks = 0;
        while (i + ticks < text.length && text[i + ticks] === "`") ticks++;
        var closeTick = text.indexOf("`".repeat(ticks), i + ticks);
        if (closeTick !== -1) {
          i = closeTick + ticks;
          continue;
        }
        i += ticks;
        continue;
      }
      if (text.startsWith(delim, i)) {
        var prev = text[i - 1];
        var next = text[i + len];
        // Avoid matching a longer run when looking for single '*' or '_'.
        if (len === 1 && (prev === delim || next === delim)) {
          i++;
          continue;
        }
        if (prev && !/\s/.test(prev)) {
          if (!requireWordBoundary || !isAsciiWord(next)) {
            return i;
          }
        }
      }
      i++;
    }
    return -1;
  }

  function trimBareUrl(raw) {
    var url = raw;
    var trailing = "";
    while (url.length > 0) {
      var last = url[url.length - 1];
      if (/[.,;:!?。，；：！？、】》」』”’]/.test(last)) {
        trailing = last + trailing;
        url = url.slice(0, -1);
        continue;
      }
      if (last === ")") {
        var opens = (url.match(/\(/g) || []).length;
        var closes = (url.match(/\)/g) || []).length;
        if (closes > opens) {
          trailing = last + trailing;
          url = url.slice(0, -1);
          continue;
        }
      }
      if (last === "]") {
        var openB = (url.match(/\[/g) || []).length;
        var closeB = (url.match(/\]/g) || []).length;
        if (closeB > openB) {
          trailing = last + trailing;
          url = url.slice(0, -1);
          continue;
        }
      }
      break;
    }
    return { url: url, trailing: trailing };
  }

  function renderInline(text, inLink) {
    var out = "";
    var i = 0;
    var len = text.length;

    while (i < len) {
      var ch = text[i];

      // 1. Backslash escape
      if (ch === "\\" && i + 1 < len && ESCAPABLE.has(text[i + 1])) {
        out += escapeHtml(text[i + 1]);
        i += 2;
        continue;
      }

      // 2. Line break (soft or hard via trailing two spaces / backslash)
      if (ch === "\n") {
        out += "<br>";
        i++;
        continue;
      }
      if (ch === "\\" && i + 1 < len && text[i + 1] === "\n") {
        out += "<br>";
        i += 2;
        continue;
      }
      if (ch === " " && text[i + 1] === " ") {
        var sp = i;
        while (sp < len && text[sp] === " ") sp++;
        if (sp < len && text[sp] === "\n") {
          out += "<br>";
          i = sp + 1;
          continue;
        }
      }

      // 3. Inline code span (`...` or ``...``)
      if (ch === "`") {
        var tickCount = 0;
        while (i + tickCount < len && text[i + tickCount] === "`") tickCount++;
        var delim = "`".repeat(tickCount);
        var closePos = text.indexOf(delim, i + tickCount);
        while (closePos !== -1) {
          var beforeTick = text[closePos - 1] === "`";
          var afterTick = text[closePos + tickCount] === "`";
          if (!beforeTick && !afterTick) break;
          closePos = text.indexOf(delim, closePos + 1);
        }
        if (closePos !== -1) {
          var codeText = text.slice(i + tickCount, closePos);
          if (codeText.length >= 2 && codeText[0] === " " && codeText[codeText.length - 1] === " " && /[^ ]/.test(codeText)) {
            codeText = codeText.slice(1, -1);
          }
          out += "<code>" + escapeHtml(codeText) + "</code>";
          i = closePos + tickCount;
          continue;
        }
        out += delim;
        i += tickCount;
        continue;
      }

      // 4. Image ![alt](url)
      if (ch === "!" && text[i + 1] === "[") {
        var altEnd = findClosingBracket(text, i + 1);
        if (altEnd !== -1 && text[altEnd + 1] === "(") {
          var imgDest = parseLinkDestination(text, altEnd + 1);
          if (imgDest) {
            var altRaw = text.slice(i + 2, altEnd);
            var imgCheck = classifyUrl(imgDest.url);
            if (imgCheck.kind === "external") {
              var imgTitleAttr = imgDest.title ? ' title="' + escapeHtml(imgDest.title) + '"' : "";
              out +=
                '<img src="' +
                escapeHtml(imgCheck.href) +
                '" alt="' +
                escapeHtml(altRaw) +
                '"' +
                imgTitleAttr +
                ' loading="lazy" referrerpolicy="no-referrer">';
            } else {
              out += escapeHtml(altRaw);
            }
            i = imgDest.end;
            continue;
          }
        }
      }

      // 5. Link [label](url "title")
      if (ch === "[" && !inLink) {
        var labelEnd = findClosingBracket(text, i);
        if (labelEnd !== -1 && text[labelEnd + 1] === "(") {
          var dest = parseLinkDestination(text, labelEnd + 1);
          if (dest) {
            var labelRaw = text.slice(i + 1, labelEnd);
            var labelHtml = renderInline(labelRaw, true);
            var urlInfo = classifyUrl(dest.url);
            var titleAttr = dest.title ? ' title="' + escapeHtml(dest.title) + '"' : "";
            if (urlInfo.kind === "external") {
              out +=
                '<a href="' +
                escapeHtml(urlInfo.href) +
                '" target="_blank" rel="noopener noreferrer"' +
                titleAttr +
                ">" +
                labelHtml +
                "</a>";
            } else if (urlInfo.kind === "anchor") {
              out += '<a href="' + escapeHtml(urlInfo.href) + '"' + titleAttr + ">" + labelHtml + "</a>";
            } else if (urlInfo.kind === "relative") {
              var refTitle = dest.title || urlInfo.href;
              out += '<span class="md-file-ref" title="' + escapeHtml(refTitle) + '">' + labelHtml + "</span>";
            } else {
              out += labelHtml;
            }
            i = dest.end;
            continue;
          }
        }
      }

      // 6. Autolink <https://...>
      if (ch === "<" && !inLink) {
        var autoMatch = /^<(https?:\/\/[^\s<>]+)>/i.exec(text.slice(i));
        if (autoMatch) {
          var autoInfo = classifyUrl(autoMatch[1]);
          if (autoInfo.kind === "external") {
            out +=
              '<a href="' +
              escapeHtml(autoInfo.href) +
              '" target="_blank" rel="noopener noreferrer">' +
              escapeHtml(autoMatch[1]) +
              "</a>";
            i += autoMatch[0].length;
            continue;
          }
        }
      }

      // 7. Bare URL https://... or http://...
      if ((ch === "h" || ch === "H") && !inLink && !isAsciiWord(text[i - 1])) {
        var bareMatch = /^https?:\/\/[^\s<>'"`]+/i.exec(text.slice(i));
        if (bareMatch) {
          var split = trimBareUrl(bareMatch[0]);
          var bareInfo = classifyUrl(split.url);
          if (bareInfo.kind === "external") {
            out +=
              '<a href="' +
              escapeHtml(bareInfo.href) +
              '" target="_blank" rel="noopener noreferrer">' +
              escapeHtml(split.url) +
              "</a>";
            i += split.url.length;
            continue;
          }
        }
      }

      // 8. Strikethrough ~~text~~
      if (ch === "~" && text[i + 1] === "~" && text[i + 2] && !/\s/.test(text[i + 2])) {
        var closeStrike = findDelimiterClose(text, i + 2, "~~", false);
        if (closeStrike !== -1 && closeStrike > i + 2) {
          out += "<del>" + renderInline(text.slice(i + 2, closeStrike), inLink) + "</del>";
          i = closeStrike + 2;
          continue;
        }
      }

      // 9. Bold + Italic ***text***
      if (ch === "*" && text[i + 1] === "*" && text[i + 2] === "*" && text[i + 3] && !/\s/.test(text[i + 3])) {
        var closeTriple = findDelimiterClose(text, i + 3, "***", false);
        if (closeTriple !== -1 && closeTriple > i + 3) {
          out += "<strong><em>" + renderInline(text.slice(i + 3, closeTriple), inLink) + "</em></strong>";
          i = closeTriple + 3;
          continue;
        }
      }

      // 10. Bold **text**
      if (ch === "*" && text[i + 1] === "*" && text[i + 2] && !/\s/.test(text[i + 2])) {
        var closeBold = findDelimiterClose(text, i + 2, "**", false);
        if (closeBold !== -1 && closeBold > i + 2) {
          out += "<strong>" + renderInline(text.slice(i + 2, closeBold), inLink) + "</strong>";
          i = closeBold + 2;
          continue;
        }
      }

      // 11. Bold __text__ (word-boundary guarded)
      if (
        ch === "_" &&
        text[i + 1] === "_" &&
        !isAsciiWord(text[i - 1]) &&
        text[i + 2] &&
        !/\s/.test(text[i + 2])
      ) {
        var closeUBold = findDelimiterClose(text, i + 2, "__", true);
        if (closeUBold !== -1 && closeUBold > i + 2) {
          out += "<strong>" + renderInline(text.slice(i + 2, closeUBold), inLink) + "</strong>";
          i = closeUBold + 2;
          continue;
        }
      }

      // 12. Italic *text*
      if (ch === "*" && text[i + 1] !== "*" && text[i + 1] && !/\s/.test(text[i + 1])) {
        var closeEm = findDelimiterClose(text, i + 1, "*", false);
        if (closeEm !== -1 && closeEm > i + 1) {
          out += "<em>" + renderInline(text.slice(i + 1, closeEm), inLink) + "</em>";
          i = closeEm + 1;
          continue;
        }
      }

      // 13. Italic _text_ (strictly word-boundary guarded to protect foo_bar_baz / tool_call / @NFT_Chen)
      if (
        ch === "_" &&
        text[i + 1] !== "_" &&
        !isAsciiWord(text[i - 1]) &&
        text[i + 1] &&
        !/\s/.test(text[i + 1])
      ) {
        var closeUEm = findDelimiterClose(text, i + 1, "_", true);
        if (closeUEm !== -1 && closeUEm > i + 1) {
          out += "<em>" + renderInline(text.slice(i + 1, closeUEm), inLink) + "</em>";
          i = closeUEm + 1;
          continue;
        }
      }

      out += escapeHtml(ch);
      i++;
    }

    return out;
  }

  function countIndent(line) {
    var count = 0;
    for (var i = 0; i < line.length; i++) {
      if (line[i] === " ") count += 1;
      else if (line[i] === "\t") count += 4 - (count % 4);
      else break;
    }
    return count;
  }

  function stripIndent(line, maxSpaces) {
    var removed = 0;
    var i = 0;
    while (i < line.length && removed < maxSpaces) {
      if (line[i] === " ") {
        removed += 1;
        i += 1;
      } else if (line[i] === "\t") {
        var step = 4 - (removed % 4);
        if (removed + step > maxSpaces) {
          return " ".repeat(removed + step - maxSpaces) + line.slice(i + 1);
        }
        removed += step;
        i += 1;
      } else {
        break;
      }
    }
    return line.slice(i);
  }

  function isFenceStart(line) {
    var m = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*([^\s`]*).*$/.exec(line);
    if (!m) return null;
    if (m[1][0] === "`" && line.slice(line.indexOf(m[1]) + m[1].length).includes("`")) return null;
    return { char: m[1][0], length: m[1].length, lang: m[2] || "" };
  }

  function isFenceEnd(line, fence) {
    var trimmed = line.trim();
    if (trimmed.length < fence.length) return false;
    for (var i = 0; i < trimmed.length; i++) {
      if (trimmed[i] !== fence.char) return false;
    }
    return countIndent(line) <= 3;
  }

  function isHorizontalRule(line) {
    if (countIndent(line) > 3) return false;
    var trimmed = line.trim();
    return /^(?:\*[ \t]*){3,}$|^(?:-[ \t]*){3,}$|^(?:_[ \t]*){3,}$/.test(trimmed);
  }

  function matchAtxHeading(line) {
    if (countIndent(line) > 3) return null;
    var m = /^[ \t]{0,3}(#{1,6})(?:[ \t]+(.*))?$/.exec(line);
    if (!m) return null;
    var text = (m[2] || "").replace(/[ \t]+#+[ \t]*$/, "").trim();
    if (!text && m[2] === undefined) return null;
    return { level: m[1].length, text: text };
  }

  function matchSetextUnderline(line) {
    if (countIndent(line) > 3) return 0;
    var trimmed = line.trim();
    if (/^={2,}$/.test(trimmed)) return 1;
    if (/^-{2,}$/.test(trimmed)) return 2;
    return 0;
  }

  function matchBlockquote(line) {
    return /^[ \t]{0,3}>/.test(line);
  }

  function matchListMarker(line) {
    var m = /^([ \t]*)([-*+]|(\d{1,9})[.)])[ \t]+(.*)$/.exec(line);
    if (!m) return null;
    var indent = countIndent(m[1]);
    var ordered = Boolean(m[3]);
    var markerLen = m[2].length + 1;
    return {
      indent: indent,
      ordered: ordered,
      start: ordered ? Number(m[3]) : 1,
      contentIndent: indent + markerLen,
      rest: m[4],
    };
  }

  function splitTableRow(line) {
    var trimmed = line.trim();
    if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
    if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
    var cells = [];
    var current = "";
    var i = 0;
    while (i < trimmed.length) {
      var ch = trimmed[i];
      if (ch === "\\" && i + 1 < trimmed.length && trimmed[i + 1] === "|") {
        current += "|";
        i += 2;
        continue;
      }
      if (ch === "`") {
        var ticks = 0;
        while (i + ticks < trimmed.length && trimmed[i + ticks] === "`") ticks++;
        var delim = "`".repeat(ticks);
        var close = trimmed.indexOf(delim, i + ticks);
        if (close !== -1) {
          current += trimmed.slice(i, close + ticks);
          i = close + ticks;
          continue;
        }
      }
      if (ch === "|") {
        cells.push(current.trim());
        current = "";
        i++;
        continue;
      }
      current += ch;
      i++;
    }
    cells.push(current.trim());
    return cells;
  }

  function parseTableAlignment(line) {
    var trimmed = line.trim();
    if (!trimmed.includes("-") || !trimmed.includes("|")) return null;
    if (!/^\|?[ \t]*:?-{2,}:?[ \t]*(?:\|[ \t]*:?-{2,}:?[ \t]*)+\|?$/.test(trimmed)) return null;
    var cells = splitTableRow(trimmed);
    var aligns = [];
    for (var i = 0; i < cells.length; i++) {
      var c = cells[i].trim();
      if (!/^:?-{2,}:?$/.test(c)) return null;
      var left = c.startsWith(":");
      var right = c.endsWith(":");
      aligns.push(left && right ? "center" : right ? "right" : left ? "left" : "");
    }
    return aligns;
  }

  function isTableStart(lines, index) {
    if (index + 1 >= lines.length) return null;
    var head = lines[index];
    if (!head.includes("|")) return null;
    var aligns = parseTableAlignment(lines[index + 1]);
    if (!aligns) return null;
    var headerCells = splitTableRow(head);
    if (headerCells.length !== aligns.length) return null;
    return { headerCells: headerCells, aligns: aligns };
  }

  function renderBlocks(lines, ctx, isRoot) {
    var htmlParts = [];
    var i = 0;

    function pushHeading(rawLevel, rawText) {
      var inlineHtml = renderInline(rawText, false);
      var headingPlain = htmlToPlainText(inlineHtml).replace(/\s+/g, " ").trim();
      if (
        isRoot &&
        !ctx.seenFirstBlock &&
        rawLevel === 1 &&
        ctx.skipFirstTitle &&
        headingPlain.toLowerCase() === ctx.skipFirstTitle.trim().toLowerCase()
      ) {
        ctx.seenFirstBlock = true;
        return;
      }
      ctx.seenFirstBlock = true;
      var level = Math.min(6, Math.max(1, rawLevel + ctx.headingOffset));
      var id = ctx.idPrefix + String(++ctx.headingCounter);
      ctx.headings.push({ level: level, text: headingPlain, id: id });
      htmlParts.push("<h" + level + ' id="' + escapeHtml(id) + '">' + inlineHtml + "</h" + level + ">");
    }

    while (i < lines.length) {
      var line = lines[i];

      // Blank line
      if (!line.trim()) {
        i++;
        continue;
      }

      // Fenced code block
      var fence = isFenceStart(line);
      if (fence) {
        ctx.seenFirstBlock = true;
        var codeLines = [];
        i++;
        while (i < lines.length && !isFenceEnd(lines[i], fence)) {
          codeLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++;
        var langAttr = SAFE_LANG.test(fence.lang) ? ' data-lang="' + escapeHtml(fence.lang) + '"' : "";
        htmlParts.push('<pre class="md-code-block"' + langAttr + "><code>" + escapeHtml(codeLines.join("\n")) + "</code></pre>");
        continue;
      }

      // ATX Heading
      var heading = matchAtxHeading(line);
      if (heading) {
        pushHeading(heading.level, heading.text);
        i++;
        continue;
      }

      // Horizontal Rule (must come before list so `---` or `* * *` is HR)
      if (isHorizontalRule(line)) {
        ctx.seenFirstBlock = true;
        htmlParts.push("<hr>");
        i++;
        continue;
      }

      // GFM Table
      var table = isTableStart(lines, i);
      if (table) {
        ctx.seenFirstBlock = true;
        i += 2;
        var bodyRows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
          if (isFenceStart(lines[i]) || matchAtxHeading(lines[i]) || matchBlockquote(lines[i]) || isHorizontalRule(lines[i])) {
            break;
          }
          bodyRows.push(splitTableRow(lines[i]));
          i++;
        }
        var thead =
          "<thead><tr>" +
          table.headerCells
            .map(function (cell, col) {
              var align = table.aligns[col] ? ' style="text-align:' + table.aligns[col] + '"' : "";
              return "<th" + align + ">" + renderInline(cell, false) + "</th>";
            })
            .join("") +
          "</tr></thead>";
        var tbody = "";
        if (bodyRows.length) {
          tbody =
            "<tbody>" +
            bodyRows
              .map(function (row) {
                var cols = [];
                for (var col = 0; col < table.aligns.length; col++) {
                  var align = table.aligns[col] ? ' style="text-align:' + table.aligns[col] + '"' : "";
                  cols.push("<td" + align + ">" + renderInline(row[col] || "", false) + "</td>");
                }
                return "<tr>" + cols.join("") + "</tr>";
              })
              .join("") +
            "</tbody>";
        }
        htmlParts.push('<div class="md-table-scroll"><table>' + thead + tbody + "</table></div>");
        continue;
      }

      // Blockquote
      if (matchBlockquote(line)) {
        ctx.seenFirstBlock = true;
        var quoteLines = [];
        while (i < lines.length) {
          if (matchBlockquote(lines[i])) {
            quoteLines.push(lines[i].replace(/^[ \t]{0,3}> ?/, ""));
            i++;
          } else if (
            lines[i].trim() &&
            quoteLines.length > 0 &&
            quoteLines[quoteLines.length - 1].trim() &&
            !isFenceStart(lines[i]) &&
            !matchAtxHeading(lines[i]) &&
            !isHorizontalRule(lines[i]) &&
            !matchListMarker(lines[i])
          ) {
            quoteLines.push(lines[i].trim());
            i++;
          } else {
            break;
          }
        }
        htmlParts.push("<blockquote>" + renderBlocks(quoteLines, ctx, false) + "</blockquote>");
        continue;
      }

      // Lists (unordered / ordered / nested / task list)
      var listStart = matchListMarker(line);
      if (listStart && listStart.indent <= 3) {
        ctx.seenFirstBlock = true;
        var ordered = listStart.ordered;
        var baseIndent = listStart.indent;
        var startNum = listStart.start;
        var items = [];
        var hasTaskItems = false;

        while (i < lines.length) {
          var marker = matchListMarker(lines[i]);
          if (!marker || marker.ordered !== ordered || marker.indent !== baseIndent) break;

          var itemContentIndent = marker.contentIndent;
          var firstLine = marker.rest;
          var taskMatch = !ordered ? /^\[([ xX])\][ \t]+(.*)$/.exec(firstLine) : null;
          var isTask = Boolean(taskMatch);
          var checked = isTask && taskMatch[1].toLowerCase() === "x";
          if (isTask) {
            hasTaskItems = true;
            firstLine = taskMatch[2];
          }

          var itemLines = [firstLine];
          i++;

          while (i < lines.length) {
            var nextLine = lines[i];
            if (!nextLine.trim()) {
              // Look ahead past blank lines to see if the item or list continues
              var look = i + 1;
              while (look < lines.length && !lines[look].trim()) look++;
              if (look >= lines.length) break;
              var afterBlank = lines[look];
              var afterIndent = countIndent(afterBlank);
              var afterMarker = matchListMarker(afterBlank);
              if (afterIndent >= itemContentIndent || (afterMarker && afterMarker.indent >= baseIndent + 2)) {
                itemLines.push("");
                i++;
                continue;
              }
              if (afterMarker && afterMarker.ordered === ordered && afterMarker.indent === baseIndent) {
                i = look;
                break;
              }
              break;
            }

            if (isHorizontalRule(nextLine) && countIndent(nextLine) <= baseIndent) break;
            var nextMarker = matchListMarker(nextLine);
            if (nextMarker && nextMarker.indent <= baseIndent) break;

            var nextIndent = countIndent(nextLine);
            if (nextIndent >= itemContentIndent) {
              itemLines.push(stripIndent(nextLine, itemContentIndent));
              i++;
            } else if (nextMarker && nextMarker.indent >= baseIndent + 2) {
              // Support 2-space indented nested list under e.g. `1. `
              itemLines.push(stripIndent(nextLine, baseIndent + 2));
              i++;
            } else if (
              nextIndent > baseIndent &&
              !isFenceStart(nextLine) &&
              !matchAtxHeading(nextLine) &&
              !matchBlockquote(nextLine)
            ) {
              itemLines.push(stripIndent(nextLine, nextIndent));
              i++;
            } else {
              break;
            }
          }

          // Split leading inline text lines from nested block constructs (sublists, code blocks, quotes, tables)
          var leadLines = [];
          var subStart = 0;
          var inLead = true;
          while (subStart < itemLines.length && inLead) {
            var cur = itemLines[subStart];
            if (
              subStart > 0 &&
              (!cur.trim() ||
                isFenceStart(cur) ||
                matchAtxHeading(cur) ||
                matchBlockquote(cur) ||
                matchListMarker(cur) ||
                isHorizontalRule(cur) ||
                isTableStart(itemLines, subStart))
            ) {
              inLead = false;
              break;
            }
            leadLines.push(cur);
            subStart++;
          }

          var leadHtml = renderInline(leadLines.join("\n"), false);
          var restLines = itemLines.slice(subStart);
          var hasRest = restLines.some(function (l) {
            return Boolean(l.trim());
          });
          var restHtml = hasRest ? renderBlocks(restLines, ctx, false) : "";

          if (isTask) {
            var liCls = checked ? ' class="md-task-item md-task-done"' : ' class="md-task-item"';
            var checkedAttr = checked ? " checked" : "";
            items.push(
              "<li" +
                liCls +
                '><label class="md-task-label"><input type="checkbox" disabled' +
                checkedAttr +
                "><span>" +
                leadHtml +
                "</span></label>" +
                restHtml +
                "</li>",
            );
          } else if (hasRest) {
            items.push("<li><p>" + leadHtml + "</p>" + restHtml + "</li>");
          } else {
            items.push("<li>" + leadHtml + "</li>");
          }
        }

        var tag = ordered ? "ol" : "ul";
        var attrs = "";
        if (ordered && startNum !== 1) attrs += ' start="' + String(startNum) + '"';
        if (hasTaskItems) attrs += ' class="md-task-list"';
        htmlParts.push("<" + tag + attrs + ">" + items.join("") + "</" + tag + ">");
        continue;
      }

      // Paragraph (or Setext heading)
      var paraLines = [];
      var setextLevel = 0;
      while (i < lines.length) {
        var curLine = lines[i];
        if (!curLine.trim()) break;
        if (paraLines.length > 0) {
          var stx = matchSetextUnderline(curLine);
          if (stx) {
            setextLevel = stx;
            i++;
            break;
          }
          if (
            isFenceStart(curLine) ||
            matchAtxHeading(curLine) ||
            isHorizontalRule(curLine) ||
            matchBlockquote(curLine) ||
            isTableStart(lines, i)
          ) {
            break;
          }
          var midList = matchListMarker(curLine);
          if (midList && midList.indent <= 3) break;
        }
        paraLines.push(curLine);
        i++;
      }

      if (setextLevel) {
        pushHeading(setextLevel, paraLines.join(" ").trim());
      } else if (paraLines.length) {
        ctx.seenFirstBlock = true;
        htmlParts.push("<p>" + renderInline(paraLines.join("\n"), false) + "</p>");
      }
    }

    return htmlParts.join("\n");
  }

  function renderHtml(source, options) {
    var opts = options || {};
    var stripFrontmatter = opts.stripFrontmatter !== false;
    var frontmatter = stripFrontmatter
      ? extractFrontmatter(source)
      : { title: undefined, tags: [], meta: [], body: normalizeNewlines(source) };
    var ctx = {
      headingOffset: Number.isInteger(opts.headingOffset) ? opts.headingOffset : 0,
      idPrefix: typeof opts.idPrefix === "string" && opts.idPrefix ? opts.idPrefix : "md-h-",
      skipFirstTitle: typeof opts.skipFirstTitle === "string" && opts.skipFirstTitle.trim() ? opts.skipFirstTitle : "",
      headingCounter: 0,
      headings: [],
      seenFirstBlock: false,
    };
    var lines = frontmatter.body.split("\n");
    var html = renderBlocks(lines, ctx, true);
    return {
      html: html,
      headings: ctx.headings,
      frontmatter: frontmatter,
      plainText: htmlToPlainText(html),
    };
  }

  function renderInto(container, source, options) {
    var result = renderHtml(source, options);
    container.innerHTML = result.html;
    return result;
  }

  function plainText(source, maxLength) {
    var text = renderHtml(source, { stripFrontmatter: true })
      .plainText.replace(/\s+/g, " ")
      .trim();
    if (typeof maxLength === "number" && maxLength > 0 && text.length > maxLength) {
      return text.slice(0, maxLength).trimEnd() + "…";
    }
    return text;
  }

  return {
    extractFrontmatter: extractFrontmatter,
    renderHtml: renderHtml,
    renderInto: renderInto,
    plainText: plainText,
  };
})();
