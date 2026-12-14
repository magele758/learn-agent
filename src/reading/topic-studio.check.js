import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

/* ============================================================================
 * 1. Lightweight In-Memory DOM + Selector Engine + Runtime Security Traps
 * ========================================================================== */

function splitTopLevel(input, delimiter) {
  const parts = [];
  let current = "";
  let bracketDepth = 0;
  let parenDepth = 0;
  let quote = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      current += ch;
      if (ch === "\\" && i + 1 < input.length) {
        i += 1;
        current += input[i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);

    if (ch === delimiter && bracketDepth === 0 && parenDepth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function parseCombinatorChain(selector) {
  const parts = [];
  let current = "";
  let pendingCombinator = null;
  let bracketDepth = 0;
  let parenDepth = 0;
  let quote = null;

  function flushCompound() {
    const trimmed = current.trim();
    if (trimmed) {
      parts.push({ combinator: pendingCombinator, compound: trimmed });
      current = "";
      pendingCombinator = null;
    }
  }

  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i];
    if (quote) {
      current += ch;
      if (ch === "\\" && i + 1 < selector.length) {
        i += 1;
        current += inputChar(selector, i);
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
      current += ch;
      continue;
    }
    if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      current += ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      current += ch;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      current += ch;
      continue;
    }
    if (bracketDepth === 0 && parenDepth === 0) {
      if (ch === ">") {
        flushCompound();
        pendingCombinator = ">";
        continue;
      }
      if (/\s/.test(ch)) {
        flushCompound();
        if (parts.length > 0 && pendingCombinator !== ">") {
          pendingCombinator = " ";
        }
        continue;
      }
    }
    current += ch;
  }
  flushCompound();
  return parts;
}

function inputChar(str, idx) {
  return str[idx];
}

function parseCompoundTokens(compound) {
  const tokens = [];
  let i = 0;
  const len = compound.length;

  if (i < len && (compound[i] === "*" || /[a-zA-Z]/.test(compound[i]))) {
    let start = i;
    if (compound[i] === "*") {
      i += 1;
    } else {
      while (i < len && /[a-zA-Z0-9_-]/.test(compound[i])) i += 1;
    }
    tokens.push({ kind: "tag", value: compound.slice(start, i) });
  }

  while (i < len) {
    const ch = compound[i];
    if (ch === "#" || ch === ".") {
      i += 1;
      const start = i;
      while (i < len && /[a-zA-Z0-9_-]/.test(compound[i])) i += 1;
      tokens.push({ kind: ch === "#" ? "id" : "class", value: compound.slice(start, i) });
      continue;
    }
    if (ch === "[") {
      i += 1;
      while (i < len && /\s/.test(compound[i])) i += 1;
      const nameStart = i;
      while (i < len && !/[\s=^$*~|\]]/.test(compound[i])) i += 1;
      const name = compound.slice(nameStart, i).toLowerCase();
      while (i < len && /\s/.test(compound[i])) i += 1;
      if (compound[i] === "]") {
        i += 1;
        tokens.push({ kind: "attr", name, op: null, value: null });
        continue;
      }
      let op = "";
      if (compound[i] === "=") {
        op = "=";
        i += 1;
      } else if ("^$*~|".includes(compound[i]) && compound[i + 1] === "=") {
        op = compound.slice(i, i + 2);
        i += 2;
      }
      while (i < len && /\s/.test(compound[i])) i += 1;
      let value = "";
      if (compound[i] === '"' || compound[i] === "'") {
        const quote = compound[i];
        i += 1;
        while (i < len && compound[i] !== quote) {
          if (compound[i] === "\\" && i + 1 < len) {
            i += 1;
            value += compound[i];
          } else {
            value += compound[i];
          }
          i += 1;
        }
        if (compound[i] === quote) i += 1;
      } else {
        const valStart = i;
        while (i < len && !/[\s\]]/.test(compound[i])) i += 1;
        value = compound.slice(valStart, i);
      }
      while (i < len && compound[i] !== "]") i += 1;
      if (compound[i] === "]") i += 1;
      tokens.push({ kind: "attr", name, op, value });
      continue;
    }
    if (ch === ":") {
      i += 1;
      if (compound[i] === ":") i += 1;
      const nameStart = i;
      while (i < len && /[a-zA-Z0-9_-]/.test(compound[i])) i += 1;
      const name = compound.slice(nameStart, i).toLowerCase();
      let arg = null;
      if (compound[i] === "(") {
        i += 1;
        let depth = 1;
        const argStart = i;
        while (i < len && depth > 0) {
          if (compound[i] === "(") depth += 1;
          else if (compound[i] === ")") depth -= 1;
          if (depth > 0) i += 1;
        }
        arg = compound.slice(argStart, i).trim();
        if (compound[i] === ")") i += 1;
      }
      tokens.push({ kind: "pseudo", name, arg });
      continue;
    }
    throw new Error(`Unsupported CSS selector token near "${compound.slice(i)}" in "${compound}"`);
  }

  return tokens;
}

function matchCompound(el, compound) {
  if (!el || el.nodeType !== 1) return false;
  const tokens = parseCompoundTokens(compound);
  if (tokens.length === 0) return false;
  for (const token of tokens) {
    if (token.kind === "tag") {
      if (token.value !== "*" && el.tagName !== token.value.toUpperCase()) return false;
    } else if (token.kind === "id") {
      if (el.id !== token.value) return false;
    } else if (token.kind === "class") {
      if (!el.classList.contains(token.value)) return false;
    } else if (token.kind === "attr") {
      const actual = el.getAttribute(token.name);
      if (token.op === null) {
        if (actual === null) return false;
      } else {
        if (actual === null) return false;
        if (token.op === "=" && actual !== token.value) return false;
        if (token.op === "^=" && (!token.value || !actual.startsWith(token.value))) return false;
        if (token.op === "$=" && (!token.value || !actual.endsWith(token.value))) return false;
        if (token.op === "*=" && (!token.value || !actual.includes(token.value))) return false;
        if (token.op === "~=" && !actual.split(/\s+/).includes(token.value)) return false;
        if (token.op === "|=" && actual !== token.value && !actual.startsWith(`${token.value}-`)) return false;
      }
    } else if (token.kind === "pseudo") {
      if (token.name === "checked") {
        if (!el.checked && !el.selected) return false;
      } else if (token.name === "disabled") {
        if (!el.disabled) return false;
      } else if (token.name === "enabled") {
        if (el.disabled) return false;
      } else if (token.name === "hidden") {
        if (!el.hidden) return false;
      } else if (token.name === "not") {
        if (matchesSelector(el, token.arg || "")) return false;
      } else if (token.name === "first-child") {
        const siblings = el.parentNode?.children || [];
        if (siblings[0] !== el) return false;
      } else if (token.name === "last-child") {
        const siblings = el.parentNode?.children || [];
        if (siblings[siblings.length - 1] !== el) return false;
      } else {
        return false;
      }
    }
  }
  return true;
}

function matchChain(el, parts, idx) {
  if (!el || el.nodeType !== 1) return false;
  if (!matchCompound(el, parts[idx].compound)) return false;
  if (idx === 0) return true;
  const comb = parts[idx].combinator;
  if (comb === ">") {
    return matchChain(el.parentNode, parts, idx - 1);
  }
  let cur = el.parentNode;
  while (cur && cur.nodeType === 1) {
    if (matchChain(cur, parts, idx - 1)) return true;
    cur = cur.parentNode;
  }
  return false;
}

function matchesSelector(el, selector) {
  if (!el || el.nodeType !== 1 || !selector) return false;
  const groups = splitTopLevel(String(selector), ",");
  for (const group of groups) {
    const chain = parseCombinatorChain(group);
    if (chain.length > 0 && matchChain(el, chain, chain.length - 1)) {
      return true;
    }
  }
  return false;
}

class MockEvent {
  constructor(type, init = {}) {
    this.type = String(type);
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = init.cancelable !== undefined ? Boolean(init.cancelable) : true;
    this.defaultPrevented = false;
    this.cancelBubble = false;
    this._stopImmediate = false;
    this.target = null;
    this.currentTarget = null;
    this.timeStamp = Date.now();
    for (const [key, value] of Object.entries(init)) {
      if (!(key in this)) {
        this[key] = value;
      }
    }
  }

  preventDefault() {
    if (this.cancelable) {
      this.defaultPrevented = true;
    }
  }

  stopPropagation() {
    this.cancelBubble = true;
  }

  stopImmediatePropagation() {
    this.cancelBubble = true;
    this._stopImmediate = true;
  }
}

class MockCustomEvent extends MockEvent {
  constructor(type, init = {}) {
    super(type, init);
    this.detail = init.detail !== undefined ? init.detail : null;
  }
}

class MockEventTarget {
  constructor() {
    this._listeners = new Map();
  }

  addEventListener(type, listener, options) {
    if (!listener) return;
    const key = String(type);
    let list = this._listeners.get(key);
    if (!list) {
      list = [];
      this._listeners.set(key, list);
    }
    const once = typeof options === "object" && options !== null ? Boolean(options.once) : false;
    const signal = typeof options === "object" && options !== null ? options.signal : null;
    if (signal?.aborted) return;
    if (!list.some((entry) => entry.listener === listener)) {
      list.push({ listener, once });
    }
    if (signal && typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", () => this.removeEventListener(key, listener), { once: true });
    }
  }

  removeEventListener(type, listener) {
    const key = String(type);
    const list = this._listeners.get(key);
    if (!list) return;
    const idx = list.findIndex((entry) => entry.listener === listener);
    if (idx !== -1) list.splice(idx, 1);
  }

  _invokeListeners(event) {
    const list = this._listeners.get(event.type);
    if (!list || list.length === 0) return;
    const snapshot = [...list];
    for (const entry of snapshot) {
      if (entry.once) {
        this.removeEventListener(event.type, entry.listener);
      }
      event.currentTarget = this;
      if (typeof entry.listener === "function") {
        entry.listener.call(this, event);
      } else if (typeof entry.listener.handleEvent === "function") {
        entry.listener.handleEvent(event);
      }
      if (event._stopImmediate) break;
    }
  }

  dispatchEvent(event) {
    if (!event || typeof event.type !== "string") {
      throw new TypeError("Invalid event passed to dispatchEvent");
    }
    event.target = this;
    let current = this;
    while (current) {
      if (typeof current._invokeListeners === "function") {
        current._invokeListeners(event);
      }
      if (!event.bubbles || event.cancelBubble) break;
      if (current.parentNode) {
        current = current.parentNode;
      } else if (current._ownerWindow && current !== current._ownerWindow) {
        current = current._ownerWindow;
      } else {
        break;
      }
    }
    event.currentTarget = null;
    return !event.defaultPrevented;
  }
}

class MockNode extends MockEventTarget {
  constructor(nodeType, ownerDocument) {
    super();
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument || null;
    this.parentNode = null;
    this.childNodes = [];
    this._detached = false;
  }

  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur._detached) return false;
      if (cur.nodeType === 9) return true;
      cur = cur.parentNode;
    }
    return true;
  }

  get children() {
    return this.childNodes.filter((node) => node.nodeType === 1);
  }

  get firstChild() {
    return this.childNodes[0] || null;
  }

  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] || null;
  }

  get firstElementChild() {
    return this.children[0] || null;
  }

  get lastElementChild() {
    const els = this.children;
    return els[els.length - 1] || null;
  }

  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? this.parentNode.childNodes[idx + 1] || null : null;
  }

  get previousSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? this.parentNode.childNodes[idx - 1] || null : null;
  }

  get nextElementSibling() {
    if (!this.parentNode) return null;
    const els = this.parentNode.children;
    const idx = els.indexOf(this);
    return idx >= 0 ? els[idx + 1] || null : null;
  }

  get previousElementSibling() {
    if (!this.parentNode) return null;
    const els = this.parentNode.children;
    const idx = els.indexOf(this);
    return idx > 0 ? els[idx - 1] || null : null;
  }

  _normalizeNode(item) {
    if (item instanceof MockNode) return item;
    return new MockTextNode(String(item), this.ownerDocument);
  }

  appendChild(node) {
    if (node.nodeType === 11) {
      const moved = [...node.childNodes];
      for (const child of moved) {
        this.appendChild(child);
      }
      return node;
    }
    if (node.parentNode) {
      node.parentNode.removeChild(node);
    }
    node.parentNode = this;
    node._detached = false;
    this.childNodes.push(node);
    return node;
  }

  insertBefore(node, refNode) {
    if (!refNode) return this.appendChild(node);
    const idx = this.childNodes.indexOf(refNode);
    if (idx === -1) throw new Error("Reference node is not a child of this node");
    if (node.nodeType === 11) {
      const moved = [...node.childNodes];
      for (const child of moved) {
        this.insertBefore(child, refNode);
      }
      return node;
    }
    if (node.parentNode) {
      node.parentNode.removeChild(node);
    }
    node.parentNode = this;
    node._detached = false;
    this.childNodes.splice(this.childNodes.indexOf(refNode), 0, node);
    return node;
  }

  removeChild(node) {
    const idx = this.childNodes.indexOf(node);
    if (idx === -1) throw new Error("Node to be removed is not a child of this node");
    this.childNodes.splice(idx, 1);
    node.parentNode = null;
    node._detached = true;
    return node;
  }

  append(...nodes) {
    for (const item of nodes) {
      if (item === undefined) continue;
      this.appendChild(this._normalizeNode(item));
    }
  }

  prepend(...nodes) {
    const first = this.firstChild;
    for (const item of nodes) {
      if (item === undefined) continue;
      this.insertBefore(this._normalizeNode(item), first);
    }
  }

  replaceChildren(...nodes) {
    for (const child of [...this.childNodes]) {
      child.parentNode = null;
      child._detached = true;
    }
    this.childNodes = [];
    this.append(...nodes);
  }

  remove() {
    if (this.parentNode) {
      this.parentNode.removeChild(this);
    } else {
      this._detached = true;
    }
  }

  replaceWith(...nodes) {
    if (!this.parentNode) return;
    const parent = this.parentNode;
    for (const item of nodes) {
      if (item === undefined) continue;
      parent.insertBefore(parent._normalizeNode(item), this);
    }
    this.remove();
  }

  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

class MockTextNode extends MockNode {
  constructor(text, ownerDocument) {
    super(3, ownerDocument);
    this._data = String(text ?? "");
  }

  get data() {
    return this._data;
  }

  set data(val) {
    this._data = String(val ?? "");
  }

  get nodeValue() {
    return this._data;
  }

  set nodeValue(val) {
    this._data = String(val ?? "");
  }

  get textContent() {
    return this._data;
  }

  set textContent(val) {
    this._data = String(val ?? "");
  }
}

class MockDocumentFragment extends MockNode {
  constructor(ownerDocument) {
    super(11, ownerDocument);
  }

  get textContent() {
    return this.childNodes.map((child) => child.textContent).join("");
  }

  querySelectorAll(selector) {
    return queryDescendants(this, selector);
  }

  querySelector(selector) {
    return queryDescendants(this, selector)[0] || null;
  }
}

function toKebabCase(prop) {
  return String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

function toCamelCase(attr) {
  return String(attr).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

function queryDescendants(root, selector) {
  const results = [];
  function visit(node) {
    for (const child of node.childNodes) {
      if (child.nodeType === 1) {
        if (matchesSelector(child, selector)) {
          results.push(child);
        }
        visit(child);
      }
    }
  }
  visit(root);
  return results;
}

class MockClassList {
  constructor(element) {
    this._el = element;
  }

  _tokens() {
    const raw = this._el.getAttribute("class") || "";
    return raw.trim() ? raw.trim().split(/\s+/) : [];
  }

  _write(tokens) {
    if (tokens.length === 0) {
      this._el.removeAttribute("class");
    } else {
      this._el.setAttribute("class", tokens.join(" "));
    }
  }

  add(...names) {
    const tokens = this._tokens();
    for (const raw of names) {
      for (const name of String(raw).trim().split(/\s+/).filter(Boolean)) {
        if (!tokens.includes(name)) tokens.push(name);
      }
    }
    this._write(tokens);
  }

  remove(...names) {
    const toRemove = new Set(names.flatMap((n) => String(n).trim().split(/\s+/).filter(Boolean)));
    this._write(this._tokens().filter((t) => !toRemove.has(t)));
  }

  contains(name) {
    return this._tokens().includes(String(name));
  }

  toggle(name, force) {
    const token = String(name);
    const has = this.contains(token);
    if (force === undefined) {
      if (has) {
        this.remove(token);
        return false;
      }
      this.add(token);
      return true;
    }
    if (force) {
      this.add(token);
      return true;
    }
    this.remove(token);
    return false;
  }

  replace(oldToken, newToken) {
    const tokens = this._tokens();
    const idx = tokens.indexOf(String(oldToken));
    if (idx === -1) return false;
    tokens[idx] = String(newToken);
    this._write([...new Set(tokens)]);
    return true;
  }

  item(index) {
    return this._tokens()[index] ?? null;
  }

  get length() {
    return this._tokens().length;
  }

  [Symbol.iterator]() {
    return this._tokens()[Symbol.iterator]();
  }
}

class MockElement extends MockNode {
  constructor(tagName, ownerDocument) {
    super(1, ownerDocument);
    this.tagName = String(tagName).toUpperCase();
    this.localName = String(tagName).toLowerCase();
    this.nodeName = this.tagName;
    this._attrs = new Map();
    this._checked = false;
    this._indeterminate = false;
    this._selected = false;
    this._value = "";
    this._valueSet = false;
    this._validationMessage = "";
    this.style = {
      setProperty(k, v) {
        this[k] = String(v);
      },
      getPropertyValue(k) {
        return this[k] || "";
      },
      removeProperty(k) {
        delete this[k];
      },
    };
    this.classList = new MockClassList(this);
    this.dataset = new Proxy(
      {},
      {
        get: (_, prop) => {
          if (typeof prop !== "string") return undefined;
          const val = this.getAttribute(`data-${toKebabCase(prop)}`);
          return val === null ? undefined : val;
        },
        set: (_, prop, val) => {
          if (typeof prop !== "string") return false;
          this.setAttribute(`data-${toKebabCase(prop)}`, String(val));
          return true;
        },
        deleteProperty: (_, prop) => {
          if (typeof prop !== "string") return false;
          this.removeAttribute(`data-${toKebabCase(prop)}`);
          return true;
        },
        has: (_, prop) => {
          if (typeof prop !== "string") return false;
          return this.hasAttribute(`data-${toKebabCase(prop)}`);
        },
        ownKeys: () =>
          [...this._attrs.keys()]
            .filter((k) => k.startsWith("data-"))
            .map((k) => toCamelCase(k.slice(5))),
        getOwnPropertyDescriptor: (_, prop) => {
          if (typeof prop !== "string") return undefined;
          const attr = `data-${toKebabCase(prop)}`;
          if (!this.hasAttribute(attr)) return undefined;
          return {
            enumerable: true,
            configurable: true,
            writable: true,
            value: this.getAttribute(attr),
          };
        },
      },
    );
  }

  get attributes() {
    return [...this._attrs.entries()].map(([name, value]) => ({ name, value }));
  }

  setAttribute(name, value) {
    const key = String(name).toLowerCase();
    const str = String(value);
    this._attrs.set(key, str);
    if (key === "checked") {
      this._checked = true;
    } else if (key === "selected") {
      this._selected = true;
    } else if (key === "value" && !this._valueSet) {
      this._value = str;
    }
  }

  getAttribute(name) {
    const key = String(name).toLowerCase();
    return this._attrs.has(key) ? this._attrs.get(key) : null;
  }

  removeAttribute(name) {
    const key = String(name).toLowerCase();
    this._attrs.delete(key);
    if (key === "checked") this._checked = false;
    if (key === "selected") this._selected = false;
  }

  hasAttribute(name) {
    return this._attrs.has(String(name).toLowerCase());
  }

  toggleAttribute(name, force) {
    const key = String(name).toLowerCase();
    const present = this.hasAttribute(key);
    const shouldHave = force !== undefined ? Boolean(force) : !present;
    if (shouldHave) {
      if (!present) this.setAttribute(key, "");
      return true;
    }
    this.removeAttribute(key);
    return false;
  }

  get className() {
    return this.getAttribute("class") || "";
  }

  set className(val) {
    const str = String(val ?? "");
    if (str) this.setAttribute("class", str);
    else this.removeAttribute("class");
  }

  get id() {
    return this.getAttribute("id") || "";
  }

  set id(val) {
    this.setAttribute("id", String(val ?? ""));
  }

  get name() {
    return this.getAttribute("name") || "";
  }

  set name(val) {
    this.setAttribute("name", String(val ?? ""));
  }

  get htmlFor() {
    return this.getAttribute("for") || "";
  }

  set htmlFor(val) {
    this.setAttribute("for", String(val ?? ""));
  }

  get href() {
    return this.getAttribute("href") || "";
  }

  set href(val) {
    this.setAttribute("href", String(val ?? ""));
  }

  get placeholder() {
    return this.getAttribute("placeholder") || "";
  }

  set placeholder(val) {
    this.setAttribute("placeholder", String(val ?? ""));
  }

  get rows() {
    const raw = this.getAttribute("rows");
    return raw !== null ? Number(raw) : 2;
  }

  set rows(val) {
    this.setAttribute("rows", String(val));
  }

  get title() {
    return this.getAttribute("title") || "";
  }

  set title(val) {
    this.setAttribute("title", String(val ?? ""));
  }

  get target() {
    return this.getAttribute("target") || "";
  }

  set target(val) {
    this.setAttribute("target", String(val ?? ""));
  }

  get rel() {
    return this.getAttribute("rel") || "";
  }

  set rel(val) {
    this.setAttribute("rel", String(val ?? ""));
  }

  get role() {
    return this.getAttribute("role") || "";
  }

  set role(val) {
    this.setAttribute("role", String(val ?? ""));
  }

  get autocomplete() {
    return this.getAttribute("autocomplete") || "";
  }

  set autocomplete(val) {
    this.setAttribute("autocomplete", String(val ?? ""));
  }

  get tabIndex() {
    const raw = this.getAttribute("tabindex");
    return raw !== null ? Number(raw) : -1;
  }

  set tabIndex(val) {
    this.setAttribute("tabindex", String(val));
  }

  get type() {
    const explicit = this.getAttribute("type");
    if (explicit !== null) return explicit.toLowerCase();
    if (this.tagName === "BUTTON") return "submit";
    if (this.tagName === "INPUT") return "text";
    return "";
  }

  set type(val) {
    this.setAttribute("type", String(val));
  }

  get hidden() {
    return this.hasAttribute("hidden");
  }

  set hidden(val) {
    if (val) this.setAttribute("hidden", "");
    else this.removeAttribute("hidden");
  }

  get disabled() {
    return this.hasAttribute("disabled");
  }

  set disabled(val) {
    if (val) this.setAttribute("disabled", "");
    else this.removeAttribute("disabled");
  }

  get required() {
    return this.hasAttribute("required");
  }

  set required(val) {
    if (val) this.setAttribute("required", "");
    else this.removeAttribute("required");
  }

  get open() {
    return this.hasAttribute("open");
  }

  set open(val) {
    if (val) this.setAttribute("open", "");
    else this.removeAttribute("open");
  }

  get checked() {
    return this._checked;
  }

  set checked(val) {
    this._checked = Boolean(val);
  }

  get indeterminate() {
    return this._indeterminate;
  }

  set indeterminate(val) {
    this._indeterminate = Boolean(val);
  }

  get selected() {
    return this._selected;
  }

  set selected(val) {
    const next = Boolean(val);
    this._selected = next;
    if (next && this.tagName === "OPTION") {
      const parentSelect = this.closest("select");
      if (parentSelect) {
        for (const opt of parentSelect.options) {
          if (opt !== this) opt._selected = false;
        }
        parentSelect._value = this.value;
        parentSelect._valueSet = true;
      }
    }
  }

  get options() {
    if (this.tagName !== "SELECT") return undefined;
    return queryDescendants(this, "option");
  }

  get selectedIndex() {
    if (this.tagName !== "SELECT") return -1;
    const opts = this.options;
    const val = this.value;
    return opts.findIndex((o) => o.value === val);
  }

  set selectedIndex(idx) {
    if (this.tagName !== "SELECT") return;
    const opts = this.options;
    const target = opts[idx];
    if (target) {
      this.value = target.value;
    }
  }

  add(option) {
    if (this.tagName === "SELECT" && option) {
      this.appendChild(option);
    }
  }

  get value() {
    if (this.tagName === "SELECT") {
      const opts = this.options;
      if (opts.length === 0) {
        return this._valueSet ? this._value : "";
      }
      if (this._valueSet && opts.some((opt) => opt.value === this._value)) {
        return this._value;
      }
      const chosen = opts.find((opt) => opt.selected) || opts[0];
      return chosen ? chosen.value : "";
    }
    if (this.tagName === "OPTION") {
      if (this._valueSet || this.hasAttribute("value")) {
        return this._value;
      }
      return this.textContent;
    }
    if (this.tagName === "INPUT" && this.type === "checkbox" && !this._valueSet && !this.hasAttribute("value")) {
      return "on";
    }
    return this._value;
  }

  set value(val) {
    const str = val === null || val === undefined ? "" : String(val);
    this._value = str;
    this._valueSet = true;
    if (this.tagName === "OPTION") {
      this._attrs.set("value", str);
    } else if (this.tagName === "SELECT") {
      for (const opt of this.options) {
        opt._selected = opt.value === str;
      }
    }
  }

  get textContent() {
    return this.childNodes.map((child) => child.textContent).join("");
  }

  set textContent(val) {
    for (const child of [...this.childNodes]) {
      child.parentNode = null;
      child._detached = true;
    }
    const str = val === null || val === undefined ? "" : String(val);
    if (str === "") {
      this.childNodes = [];
    } else {
      const textNode = new MockTextNode(str, this.ownerDocument);
      textNode.parentNode = this;
      this.childNodes = [textNode];
    }
  }

  get innerText() {
    return this.textContent;
  }

  set innerText(val) {
    this.textContent = val;
  }

  focus() {
    if (this.ownerDocument) {
      this.ownerDocument.activeElement = this;
      this.ownerDocument._focusedLog.push(this);
    }
    this.dispatchEvent(new MockEvent("focus", { bubbles: false, cancelable: false }));
  }

  blur() {
    if (this.ownerDocument && this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = null;
    }
    this.dispatchEvent(new MockEvent("blur", { bubbles: false, cancelable: false }));
  }

  select() {}

  scrollIntoView() {}

  setCustomValidity(message) {
    this._validationMessage = String(message || "");
  }

  checkValidity() {
    if (this._validationMessage) return false;
    if (this.required && !String(this.value || "").trim()) return false;
    return true;
  }

  reportValidity() {
    return this.checkValidity();
  }

  requestSubmit() {
    if (this.tagName === "FORM") {
      this.dispatchEvent(new MockEvent("submit", { bubbles: true, cancelable: true }));
    }
  }

  matches(selector) {
    return matchesSelector(this, selector);
  }

  closest(selector) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (matchesSelector(cur, selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  querySelectorAll(selector) {
    return queryDescendants(this, selector);
  }

  querySelector(selector) {
    return queryDescendants(this, selector)[0] || null;
  }

  click() {
    if (this.disabled) return;

    if (this.tagName === "INPUT" && this.type === "checkbox") {
      const prevChecked = this._checked;
      const prevIndeterminate = this._indeterminate;
      this._checked = !prevChecked;
      this._indeterminate = false;
      const clickEv = new MockEvent("click", { bubbles: true, cancelable: true });
      this.dispatchEvent(clickEv);
      if (clickEv.defaultPrevented) {
        this._checked = prevChecked;
        this._indeterminate = prevIndeterminate;
        return;
      }
      this.dispatchEvent(new MockEvent("input", { bubbles: true, cancelable: false }));
      this.dispatchEvent(new MockEvent("change", { bubbles: true, cancelable: false }));
      return;
    }

    const clickEv = new MockEvent("click", { bubbles: true, cancelable: true });
    this.dispatchEvent(clickEv);

    if (
      !clickEv.defaultPrevented &&
      ((this.tagName === "BUTTON" && this.type === "submit") ||
        (this.tagName === "INPUT" && this.type === "submit"))
    ) {
      const form = this.closest("form");
      if (form) {
        form.dispatchEvent(new MockEvent("submit", { bubbles: true, cancelable: true }));
      }
    }
  }
}

/* Runtime XSS / innerHTML traps on MockElement.prototype */
Object.defineProperty(MockElement.prototype, "innerHTML", {
  configurable: false,
  enumerable: true,
  get() {
    throw new Error("Forbidden innerHTML usage detected");
  },
  set() {
    throw new Error("Forbidden innerHTML usage detected");
  },
});

Object.defineProperty(MockElement.prototype, "outerHTML", {
  configurable: false,
  enumerable: true,
  get() {
    throw new Error("Forbidden innerHTML usage detected");
  },
  set() {
    throw new Error("Forbidden innerHTML usage detected");
  },
});

MockElement.prototype.insertAdjacentHTML = function insertAdjacentHTML() {
  throw new Error("Forbidden innerHTML usage detected");
};

class MockDocument extends MockNode {
  constructor() {
    super(9, null);
    this.ownerDocument = this;
    this.hidden = false;
    this.activeElement = null;
    this._focusedLog = [];
    this.documentElement = new MockElement("html", this);
    this.documentElement.parentNode = this;
    this.head = new MockElement("head", this);
    this.body = new MockElement("body", this);
    this.documentElement.append(this.head, this.body);
    this.childNodes = [this.documentElement];
  }

  createElement(tag) {
    return new MockElement(tag, this);
  }

  createTextNode(text) {
    return new MockTextNode(text, this);
  }

  createDocumentFragment() {
    return new MockDocumentFragment(this);
  }

  getElementById(id) {
    const target = String(id);
    return queryDescendants(this.documentElement, "*").find((el) => el.id === target) || null;
  }

  querySelectorAll(selector) {
    return queryDescendants(this.documentElement, selector);
  }

  querySelector(selector) {
    return queryDescendants(this.documentElement, selector)[0] || null;
  }

  write() {
    throw new Error("Forbidden document.write usage detected");
  }
}

/* ============================================================================
 * 2. Static Source Scan on src/reading/topic-studio.js
 * ========================================================================== */

const studioSourceUrl = new URL("./topic-studio.js", import.meta.url);
const studioSource = await readFile(studioSourceUrl, "utf8");

const forbiddenPatterns = [
  { label: ".innerHTML", regex: /\.innerHTML\b/ },
  { label: ".outerHTML", regex: /\.outerHTML\b/ },
  { label: '["innerHTML"]/["outerHTML"]', regex: /\[['"`](?:innerHTML|outerHTML)['"`]\]/ },
  { label: "insertAdjacentHTML", regex: /\binsertAdjacentHTML\b/ },
  { label: "document.write", regex: /\bdocument\.write\b/ },
  { label: "window.confirm", regex: /\bwindow\.confirm\b/ },
  { label: "confirm(", regex: /(?<![\w$])confirm\s*\(/ },
  { label: "alert(", regex: /(?<![\w$])alert\s*\(/ },
];

for (const { label, regex } of forbiddenPatterns) {
  assert.equal(
    regex.test(studioSource),
    false,
    `Static security scan failed: src/reading/topic-studio.js must not contain ${label}`,
  );
}

/* ============================================================================
 * 3. Sandbox Setup + Mock Fetch Router
 * ========================================================================== */

const document = new MockDocument();
const window = new MockEventTarget();
document._ownerWindow = window;

let invalidatedCount = 0;
let fetchHandler = async (req) => {
  throw new Error(`Unexpected fetch: ${req.method} ${req.url}`);
};
const fetchCalls = [];

function jsonResponse(payload, status = 200) {
  const raw = JSON.stringify(payload);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status >= 200 && status < 300 ? "OK" : "Error",
    headers: {
      get(name) {
        return String(name).toLowerCase() === "content-type" ? "application/json; charset=utf-8" : null;
      },
    },
    async text() {
      return raw;
    },
    async json() {
      return JSON.parse(raw);
    },
  };
}

async function mockFetch(url, init = {}) {
  const method = String(init.method || "GET").toUpperCase();
  const rawBody = init.body;
  let body = undefined;
  if (typeof rawBody === "string" && rawBody.length > 0) {
    try {
      body = JSON.parse(rawBody);
    } catch {
      body = rawBody;
    }
  }
  const record = {
    url: String(url),
    method,
    headers: init.headers || {},
    body,
    rawBody,
  };
  fetchCalls.push(record);
  return await fetchHandler(record);
}

function MockOption(text = "", value, defaultSelected = false, selected = false) {
  const el = document.createElement("option");
  el.textContent = String(text);
  if (value !== undefined) el.value = String(value);
  if (defaultSelected || selected) el.selected = true;
  return el;
}

const forbiddenConfirm = () => {
  throw new Error("Forbidden window.confirm usage detected");
};
const forbiddenAlert = () => {
  throw new Error("Forbidden window.alert usage detected");
};

window.window = window;
window.self = window;
window.globalThis = window;
window.document = document;
window.fetch = mockFetch;
window.URL = URL;
window.URLSearchParams = URLSearchParams;
window.Event = MockEvent;
window.CustomEvent = MockCustomEvent;
window.KeyboardEvent = MockEvent;
window.MouseEvent = MockEvent;
window.AbortController = AbortController;
window.Option = MockOption;
window.Element = MockElement;
window.HTMLElement = MockElement;
window.Node = MockNode;
window.console = console;
window.setTimeout = setTimeout;
window.clearTimeout = clearTimeout;
window.setInterval = setInterval;
window.clearInterval = clearInterval;
window.queueMicrotask = queueMicrotask;
window.Promise = Promise;
window.encodeURIComponent = encodeURIComponent;
window.decodeURIComponent = decodeURIComponent;
window.confirm = forbiddenConfirm;
window.alert = forbiddenAlert;
window.location = {
  href: "http://localhost/learn",
  origin: "http://localhost",
  pathname: "/learn",
  search: "",
  assign() {},
  replace() {},
};
window.matchMedia = () => ({
  matches: false,
  addEventListener() {},
  removeEventListener() {},
});
window.LearnTopics = {
  invalidateTopics() {
    invalidatedCount += 1;
  },
  mapUrl(topic, clip) {
    const query = new URLSearchParams({ tab: "knowledge" });
    if (topic) query.set("topic", topic);
    if (clip) query.set("clip", clip);
    return "/learn?" + query;
  },
};

/* Verify runtime traps are armed before running module */
{
  const probe = document.createElement("div");
  assert.throws(() => {
    probe.innerHTML = "<span>bad</span>";
  }, /Forbidden innerHTML usage detected/);
  assert.throws(() => {
    probe.outerHTML = "<span>bad</span>";
  }, /Forbidden innerHTML usage detected/);
  assert.throws(() => {
    probe.insertAdjacentHTML("beforeend", "<span>bad</span>");
  }, /Forbidden innerHTML usage detected/);
  assert.throws(() => window.confirm("delete?"), /Forbidden window\.confirm usage detected/);
  assert.throws(() => document.write("bad"), /Forbidden document\.write usage detected/);
}

vm.runInNewContext(studioSource, {
  window,
  self: window,
  globalThis: window,
  document,
  fetch: mockFetch,
  URL,
  URLSearchParams,
  Event: MockEvent,
  CustomEvent: MockCustomEvent,
  KeyboardEvent: MockEvent,
  MouseEvent: MockEvent,
  AbortController,
  Option: MockOption,
  Element: MockElement,
  HTMLElement: MockElement,
  Node: MockNode,
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  queueMicrotask,
  Promise,
  encodeURIComponent,
  decodeURIComponent,
  confirm: forbiddenConfirm,
  alert: forbiddenAlert,
  Intl,
});

/* ============================================================================
 * 4. Shared Test Helpers
 * ========================================================================== */

async function flushAsync(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function isEffectivelyHidden(el, stopAt) {
  let cur = el;
  while (cur && cur.nodeType === 1) {
    if (cur.hidden || cur.style?.display === "none") return true;
    if (cur === stopAt) break;
    cur = cur.parentNode;
  }
  return false;
}

function setFieldValue(el, value, { dispatchChange = true } = {}) {
  assert.ok(el, "Expected form control element to exist");
  el.value = value;
  el.dispatchEvent(new MockEvent("input", { bubbles: true }));
  if (dispatchChange) {
    el.dispatchEvent(new MockEvent("change", { bubbles: true }));
  }
}

function byField(root, name) {
  return (
    root.querySelector(`[data-field="${name}"]`) ||
    root.querySelector(`[name="${name}"]`) ||
    root.querySelector(`[data-role="${name}"]`)
  );
}

function byAction(root, name) {
  return root.querySelector(`button[data-action="${name}"], [data-action="${name}"]`);
}

function findSubmitButton(root) {
  return (
    root.querySelector('button[type="submit"]') ||
    root.querySelector('button[data-action="submit"]') ||
    root.querySelector('input[type="submit"]') ||
    root.querySelectorAll("form button").find((btn) => btn.type === "submit") ||
    null
  );
}

function isSelectAllCheckbox(cb) {
  const role = cb.getAttribute("data-role") || "";
  const action = cb.getAttribute("data-action") || "";
  const field = cb.getAttribute("data-field") || "";
  return role === "select-all" || action === "select-all" || field === "select-all";
}

function getBatchItemCheckboxes(root) {
  return root.querySelectorAll('input[type="checkbox"]').filter((cb) => !isSelectAllCheckbox(cb));
}

function findBatchItemContainer(root, textMatcher) {
  const candidates = root.querySelectorAll("*").filter((el) => {
    const itemBoxes = getBatchItemCheckboxes(el);
    return itemBoxes.length === 1 && textMatcher(el);
  });
  assert.ok(candidates.length > 0, "Expected to find batch preview item container");
  // The first pre-order element with exactly 1 item checkbox is the topmost item card container.
  return candidates[0];
}

function getStageCards(root) {
  const byClass = root.querySelectorAll(".ts-stage-card");
  return byClass.length > 0 ? byClass : root.querySelectorAll('[data-role="stage-card"]');
}

function getStageDocRows(stageCard) {
  const byClass = stageCard.querySelectorAll(".ts-stage-doc-row");
  return byClass.length > 0 ? byClass : stageCard.querySelectorAll('[data-role="stage-doc-row"]');
}

function getStageTitleInput(stageCard) {
  return (
    stageCard.querySelector('input[data-field="stage-title"]') ||
    stageCard.querySelector('input[data-role="stage-title"]') ||
    stageCard.querySelectorAll("input").find((inp) => inp.type === "text") ||
    null
  );
}

function getStageTitleText(stageCard) {
  const input = getStageTitleInput(stageCard);
  if (input) return input.value.trim();
  const heading = stageCard.querySelector("h3, h4, strong, .ts-stage-title");
  return heading ? heading.textContent.trim() : stageCard.textContent.trim();
}

function findStageCardByTitle(root, title) {
  return getStageCards(root).find((card) => getStageTitleText(card) === title) || null;
}

function findDocRowByTitle(stageCard, docTitle) {
  return getStageDocRows(stageCard).find((row) => row.textContent.includes(docTitle)) || null;
}

function toOuterRealm(val) {
  if (Array.isArray(val)) return Array.from(val, toOuterRealm);
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = toOuterRealm(v);
    }
    return out;
  }
  return val;
}

function resetFetchState() {
  fetchCalls.length = 0;
  invalidatedCount = 0;
  document.body.replaceChildren();
}

/* ============================================================================
 * 5. Exports Verification
 * ========================================================================== */

assert.equal(typeof window.LearnTopicStudio, "object", "window.LearnTopicStudio should be exported");
assert.equal(
  typeof window.LearnTopicStudio.createBatchImportPanel,
  "function",
  "createBatchImportPanel should be a function",
);
assert.equal(
  typeof window.LearnTopicStudio.createTopicDrawer,
  "function",
  "createTopicDrawer should be a function",
);

/* ============================================================================
 * 6. Scenario A — createBatchImportPanel
 * ========================================================================== */

{
  resetFetchState();

  const importedCalls = [];
  const topicCreatedCalls = [];
  const startedLessonTopics = [];

  const panel = window.LearnTopicStudio.createBatchImportPanel({
    topics: [{ id: "t-llm", title: "大模型原理" }],
    defaultTopicId: "t-llm",
    onImported(result) {
      importedCalls.push(result);
    },
    onTopicCreated(topic) {
      topicCreatedCalls.push(topic);
    },
    onStartTopicLesson(topic) {
      startedLessonTopics.push(topic);
    },
  });

  document.body.append(panel.toggle, panel.section);

  // 1-2. Initially hidden; open()/close()/toggle.click() toggle visibility & aria-expanded
  assert.equal(panel.section.hidden, true, "Batch panel section should start hidden");
  panel.open();
  assert.equal(panel.section.hidden, false, "Batch panel section should be visible after open()");
  assert.equal(
    panel.toggle.getAttribute("aria-expanded"),
    "true",
    "Toggle should reflect aria-expanded='true' when opened",
  );
  panel.close();
  assert.equal(panel.section.hidden, true, "Batch panel section should hide after close()");
  assert.equal(panel.toggle.getAttribute("aria-expanded"), "false");
  panel.toggle.click();
  assert.equal(panel.section.hidden, false, "Clicking toggle should reopen batch panel");
  assert.equal(panel.toggle.getAttribute("aria-expanded"), "true");

  // Verify setTopics updates <select> options and retains defaultTopicId
  const topicSelect = byField(panel.section, "topic-select");
  assert.ok(topicSelect && topicSelect.tagName === "SELECT", "topic-select <select> must exist");
  assert.equal(topicSelect.value, "t-llm", "defaultTopicId should be selected initially");

  panel.setTopics([
    { id: "t-llm", title: "大模型原理" },
    { id: "t-rag", title: "RAG 检索增强" },
  ]);
  assert.ok(
    topicSelect.options.some((opt) => opt.value === "t-rag" && opt.textContent.includes("RAG 检索增强")),
    "setTopics() must update topic-select options",
  );
  assert.ok(
    topicSelect.options.some((opt) => opt.value === "__new__"),
    "topic-select must include '__new__' option",
  );

  // 3-4. Paste multiline text + XSS probe and trigger preview via Ctrl+Enter
  const batchTextarea = panel.section.querySelector('textarea[data-field="batch-text"]');
  assert.ok(batchTextarea, 'textarea[data-field="batch-text"] must exist');
  const rawInput = [
    "1706.03762",
    "https://example.org/notes.pdf",
    "not-a-url",
    "<img src=x onerror=alert(1)>",
  ].join("\n");
  setFieldValue(batchTextarea, rawInput, { dispatchChange: false });

  const xssTitle = "Attention Is All You Need <script>xss</script>";
  const xssSummary = "Dominant transduction model <img src=x onerror=alert(1)>";
  const xssInvalidReason = "无法识别 <img src=x onerror=alert(1)>";

  const createdTopic = {
    id: "topic-tf",
    title: "Transformer 专题",
    goal: "精读核心论文",
    vault: "",
    terms: ["注意力", "位置编码"],
    documentIds: ["doc-attn"],
    notePaths: [],
    stages: [{ title: "奠基论文", documentIds: ["doc-attn"] }],
    connections: [],
  };

  let importAttempt = 0;
  fetchHandler = async (req) => {
    if (req.method === "POST" && req.url === "/api/learn/library/batch/preview") {
      return jsonResponse({
        items: [
          {
            id: "preview-1706",
            raw: "1706.03762",
            kind: "arxiv-pdf",
            url: "https://arxiv.org/pdf/1706.03762.pdf",
            arxivId: "1706.03762",
            pdfUrl: "https://arxiv.org/pdf/1706.03762.pdf",
            htmlUrl: "https://arxiv.org/html/1706.03762",
            absUrl: "https://arxiv.org/abs/1706.03762",
            title: xssTitle,
            authors: ["Ashish Vaswani", "Noam Shazeer"],
            published: "2017-06-12T00:00:00Z",
            summary: xssSummary,
            alreadyImported: true,
            existingDocumentId: "doc-attn",
          },
          {
            id: "preview-notes",
            raw: "https://example.org/notes.pdf",
            kind: "remote-pdf",
            url: "https://example.org/notes.pdf",
            title: "Notes PDF",
          },
        ],
        invalid: [{ raw: "not-a-url", reason: xssInvalidReason }],
        maxItems: 20,
      });
    }

    if (req.method === "POST" && req.url === "/api/learn/library/batch/import") {
      importAttempt += 1;
      if (importAttempt === 1) {
        return jsonResponse({
          results: [
            {
              url: "https://arxiv.org/html/1706.03762",
              kind: "arxiv-html",
              arxivId: "1706.03762",
              ok: true,
              alreadyImported: true,
              document: {
                id: "doc-attn",
                title: "Attention Is All You Need",
                kind: "pdf",
                pageCount: 15,
              },
            },
            {
              url: "https://example.org/notes.pdf",
              kind: "remote-pdf",
              ok: false,
              error: "下载超时",
            },
          ],
          importedDocumentIds: ["doc-attn"],
          succeededCount: 1,
          failedCount: 1,
          topic: createdTopic,
        });
      }
      return jsonResponse({
        results: [
          {
            url: "https://example.org/notes.pdf",
            kind: "remote-pdf",
            ok: true,
            document: {
              id: "doc-notes",
              title: "Notes PDF",
              kind: "pdf",
              pageCount: 8,
            },
          },
        ],
        importedDocumentIds: ["doc-notes"],
        succeededCount: 1,
        failedCount: 0,
        topic: {
          ...createdTopic,
          documentIds: ["doc-attn", "doc-notes"],
          stages: [{ title: "奠基论文", documentIds: ["doc-attn", "doc-notes"] }],
        },
      });
    }

    throw new Error(`Unexpected request in Scenario A: ${req.method} ${req.url}`);
  };

  batchTextarea.dispatchEvent(
    new MockEvent("keydown", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
      metaKey: false,
      key: "Enter",
    }),
  );
  await flushAsync();

  assert.equal(fetchCalls.length, 1, "Ctrl+Enter should trigger preview API once");
  assert.equal(fetchCalls[0].method, "POST");
  assert.equal(fetchCalls[0].url, "/api/learn/library/batch/preview");
  assert.deepEqual(fetchCalls[0].body, { text: rawInput });

  // Verify safe textContent rendering of XSS payloads (no injected <script> or <img> nodes)
  assert.equal(panel.section.querySelector("script"), null, "Must never inject <script> elements");
  assert.equal(panel.section.querySelector("img"), null, "Must never inject <img> elements");
  assert.ok(panel.section.textContent.includes(xssTitle), "Title should render safely via textContent");
  assert.ok(panel.section.textContent.includes(xssInvalidReason), "Invalid reason should render safely via textContent");

  // 6. Verify both items checked by default (including alreadyImported), badge, 2 / 2, invalid box
  const item1Card = findBatchItemContainer(panel.section, (el) => el.textContent.includes("Attention Is All You Need"));
  const item2Card = findBatchItemContainer(panel.section, (el) => el.textContent.includes("Notes PDF"));
  const item1Cb = getBatchItemCheckboxes(item1Card)[0];
  const item2Cb = getBatchItemCheckboxes(item2Card)[0];

  assert.equal(item1Cb.checked, true, "alreadyImported item must still be checked by default");
  assert.equal(item2Cb.checked, true, "remote-pdf item must be checked by default");
  assert.ok(item1Card.textContent.includes("已在书架"), 'Item 1 must display "已在书架" badge');
  assert.match(panel.section.textContent, /2\s*\/\s*2/, "Selection count should display 2 / 2");

  // Verify checkbox toggle + select-all indeterminate state
  const selectAllCb = panel.section.querySelector('input[type="checkbox"][data-role="select-all"]');
  if (selectAllCb) {
    assert.equal(selectAllCb.checked, true);
    assert.equal(selectAllCb.indeterminate, false);
    item2Cb.click();
    assert.equal(item2Cb.checked, false);
    assert.equal(selectAllCb.indeterminate, true, "select-all should become indeterminate on partial selection");
    assert.match(panel.section.textContent, /1\s*\/\s*2/, "Selection count should update to 1 / 2");
    item2Cb.click();
    assert.equal(item2Cb.checked, true);
    assert.equal(selectAllCb.checked, true);
    assert.equal(selectAllCb.indeterminate, false);
    assert.match(panel.section.textContent, /2\s*\/\s*2/, "Selection count should restore to 2 / 2");
  }

  const invalidTextNodeHolder = panel.section
    .querySelectorAll("*")
    .filter((el) => el.textContent.includes("not-a-url") && el.textContent.includes("无法识别"))
    .pop();
  assert.ok(invalidTextNodeHolder, "Invalid items box should render invalid entries");
  assert.equal(
    isEffectivelyHidden(invalidTextNodeHolder, panel.section),
    false,
    "Invalid items box must be visible when invalid lines exist",
  );

  // Click HTML format toggle on Item 1
  const htmlToggleBefore = item1Card.querySelector('button[data-format="arxiv-html"]');
  assert.ok(htmlToggleBefore, 'Item 1 must expose button[data-format="arxiv-html"]');
  htmlToggleBefore.click();
  await flushAsync(2);

  const item1AfterToggle = findBatchItemContainer(panel.section, (el) =>
    el.textContent.includes("Attention Is All You Need"),
  );
  const htmlToggleAfter = item1AfterToggle.querySelector('button[data-format="arxiv-html"]');
  assert.ok(htmlToggleAfter, 'button[data-format="arxiv-html"] must remain present after toggle');
  assert.equal(
    htmlToggleAfter.getAttribute("aria-pressed"),
    "true",
    'HTML toggle must have aria-pressed="true" after clicking',
  );
  assert.ok(
    item1AfterToggle.textContent.includes("arXiv HTML"),
    'Item 1 kind badge must switch to "arXiv HTML"',
  );

  // 7. Select "__new__" topic and fill new-topic inputs + stage-title
  setFieldValue(topicSelect, "__new__");
  await flushAsync(2);

  const newTopicTitle = byField(panel.section, "new-topic-title");
  const newTopicTerms = byField(panel.section, "new-topic-terms");
  const newTopicGoal = byField(panel.section, "new-topic-goal");
  const stageTitleInput = byField(panel.section, "stage-title");

  assert.ok(newTopicTitle, "new-topic-title input must exist");
  assert.equal(
    isEffectivelyHidden(newTopicTitle, panel.section),
    false,
    "new-topic fields must be visible after selecting __new__",
  );
  setFieldValue(newTopicTitle, "Transformer 专题");
  setFieldValue(newTopicTerms, "注意力，位置编码");
  setFieldValue(newTopicGoal, "精读核心论文");
  setFieldValue(stageTitleInput, "奠基论文");

  // 8. Click import and inspect payload
  const importBtn = panel.section.querySelector('button[data-action="import"]');
  assert.ok(importBtn, 'button[data-action="import"] must exist');
  importBtn.click();
  await flushAsync();

  assert.equal(fetchCalls.length, 2, "Import click should invoke POST /api/learn/library/batch/import");
  const firstImportReq = fetchCalls[1];
  assert.equal(firstImportReq.method, "POST");
  assert.equal(firstImportReq.url, "/api/learn/library/batch/import");
  assert.equal(firstImportReq.body.items.length, 2);
  assert.equal(firstImportReq.body.items[0].kind, "arxiv-html");
  assert.equal(firstImportReq.body.items[0].url, "https://arxiv.org/html/1706.03762");
  assert.equal(firstImportReq.body.items[0].arxivId, "1706.03762");
  assert.equal(firstImportReq.body.items[1].kind, "remote-pdf");
  assert.equal(firstImportReq.body.items[1].url, "https://example.org/notes.pdf");
  assert.deepEqual(firstImportReq.body.newTopic, {
    title: "Transformer 专题",
    goal: "精读核心论文",
    terms: ["注意力", "位置编码"],
  });
  assert.equal(firstImportReq.body.stageTitle, "奠基论文");
  assert.equal(firstImportReq.body.topicId, undefined, "Should not send topicId when creating newTopic");

  // 10. Assert partial failure UI state, reading link, outcome bar, callbacks, cache invalidation
  const item1AfterImport = findBatchItemContainer(panel.section, (el) =>
    el.textContent.includes("Attention Is All You Need"),
  );
  const item2AfterImport = findBatchItemContainer(panel.section, (el) =>
    el.textContent.includes("Notes PDF"),
  );

  const docLink = item1AfterImport.querySelector('a[href="/?doc=doc-attn"]');
  assert.ok(docLink, 'Succeeded item 1 must display reading link "/?doc=doc-attn"');
  assert.equal(
    getBatchItemCheckboxes(item1AfterImport)[0].checked,
    false,
    "Succeeded item 1 must be unchecked after import",
  );
  assert.equal(
    getBatchItemCheckboxes(item2AfterImport)[0].checked,
    true,
    "Failed item 2 must stay checked after partial failure",
  );
  assert.ok(
    item2AfterImport.textContent.includes("下载超时"),
    'Failed item 2 must display error "下载超时"',
  );

  const startLessonBtn = panel.section
    .querySelectorAll("button")
    .find((btn) => btn.textContent.includes("开始课题学习 →"));
  assert.ok(startLessonBtn, 'Outcome bar must render "开始课题学习 →" button');
  assert.equal(
    isEffectivelyHidden(startLessonBtn, panel.section),
    false,
    "Outcome bar start-lesson button must be visible",
  );
  startLessonBtn.click();
  assert.equal(startedLessonTopics.length, 1, "Clicking start-lesson must invoke onStartTopicLesson");
  assert.deepEqual(toOuterRealm(startedLessonTopics[0]), createdTopic);

  const graphLink = panel.section
    .querySelectorAll("a")
    .find((a) => a.textContent.includes("打开课题图谱"));
  assert.ok(graphLink, 'Outcome bar must render "打开课题图谱" link');
  assert.equal(
    isEffectivelyHidden(graphLink, panel.section),
    false,
    "Outcome bar topic-graph link must be visible",
  );
  assert.equal(graphLink.getAttribute("href"), "/learn?tab=knowledge&topic=topic-tf");

  assert.equal(importedCalls.length, 1, "onImported must be called after batch import");
  assert.equal(importedCalls[0].succeededCount, 1);
  assert.equal(importedCalls[0].failedCount, 1);
  assert.equal(topicCreatedCalls.length, 1, "onTopicCreated must be called when newTopic is created");
  assert.deepEqual(toOuterRealm(topicCreatedCalls[0]), createdTopic);
  assert.ok(invalidatedCount >= 1, "window.LearnTopics.invalidateTopics() should be called after creating topic");

  // 11. Click retry-failed -> only failed Item 2, targets topicId "topic-tf", no duplicate newTopic
  const retryBtn = panel.section.querySelector('button[data-action="retry-failed"]');
  assert.ok(retryBtn, 'button[data-action="retry-failed"] must exist after partial failure');
  assert.equal(isEffectivelyHidden(retryBtn, panel.section), false, "retry-failed button must be visible");
  retryBtn.click();
  await flushAsync();

  assert.equal(fetchCalls.length, 3, "Retry click should send a second batch import request");
  const retryReq = fetchCalls[2];
  assert.equal(retryReq.method, "POST");
  assert.equal(retryReq.url, "/api/learn/library/batch/import");
  assert.equal(retryReq.body.items.length, 1, "Retry must send ONLY the failed item");
  assert.equal(retryReq.body.items[0].url, "https://example.org/notes.pdf");
  assert.equal(retryReq.body.items[0].kind, "remote-pdf");
  assert.equal(retryReq.body.topicId, "topic-tf", "Retry must target the newly created topicId");
  assert.equal(retryReq.body.newTopic, undefined, "Retry must NOT create a duplicate newTopic");
  assert.equal(importedCalls.length, 2, "onImported should be called again after retry succeeds");
  assert.ok(
    panel.section.querySelector('a[href="/?doc=doc-notes"]'),
    "Retried item should render its new reading link",
  );
}

/* ============================================================================
 * 7. Scenario B — createTopicDrawer in mode: "create"
 * ========================================================================== */

{
  resetFetchState();

  const docs = [
    { id: "d-agent", title: "Building Effective Agents", pageCount: 12, kind: "web" },
    { id: "d-rag", title: "RAG Survey 2024", pageCount: 28, kind: "pdf" },
    { id: "d-mem", title: "Cognitive Memory Architectures", pageCount: 18, kind: "pdf" },
  ];

  const savedCalls = [];
  let closedCount = 0;

  const drawer = window.LearnTopicStudio.createTopicDrawer({
    mode: "create",
    documents: docs,
    onSaved(topic, meta) {
      savedCalls.push({ topic, meta });
    },
    onClose() {
      closedCount += 1;
    },
  });

  document.body.append(drawer.panel);
  assert.equal(typeof drawer.focus, "function");
  assert.equal(typeof drawer.update, "function");

  // 2. Fill topic metadata and verify drawer.focus()
  const titleInput = byField(drawer.panel, "topic-title");
  const goalInput = byField(drawer.panel, "topic-goal");
  const termsInput = byField(drawer.panel, "topic-terms");
  assert.ok(titleInput && goalInput && termsInput, "Create drawer metadata fields must exist");

  drawer.focus();
  assert.equal(document.activeElement, titleInput, "drawer.focus() should focus the topic title input");

  setFieldValue(titleInput, "Agent 系统架构");
  setFieldValue(goalInput, "掌握规划与记忆设计");
  setFieldValue(termsInput, "Agent, 规划、记忆");

  // 3. Use doc-search to filter library list, pick 1 doc, clear search, verify selection preserved
  const docSearch = byField(drawer.panel, "doc-search");
  const startLessonCb = byField(drawer.panel, "start-lesson");
  assert.ok(docSearch, "doc-search input must exist");
  assert.ok(startLessonCb, "start-lesson checkbox must exist");

  function getVisibleLibraryDocCheckboxes() {
    return drawer.panel
      .querySelectorAll('input[type="checkbox"]')
      .filter((cb) => cb !== startLessonCb && cb.getAttribute("data-field") !== "start-lesson")
      .filter((cb) => !isEffectivelyHidden(cb, drawer.panel));
  }

  assert.equal(getVisibleLibraryDocCheckboxes().length, 3, "All 3 library docs should be visible initially");

  setFieldValue(docSearch, "Agents");
  await flushAsync(2);

  const filteredBoxes = getVisibleLibraryDocCheckboxes();
  assert.equal(filteredBoxes.length, 1, "doc-search should filter library list down to 1 matching doc");
  const pickedBox = filteredBoxes[0];
  const pickedRowText = (pickedBox.closest("label") || pickedBox.parentNode || pickedBox).textContent;
  assert.ok(
    pickedBox.value === "d-agent" ||
      pickedBox.dataset.docId === "d-agent" ||
      pickedRowText.includes("Building Effective Agents"),
    "Filtered visible doc should be Building Effective Agents (d-agent)",
  );

  // Ensure non-matching docs are not visible
  const visibleNonMatching = drawer.panel
    .querySelectorAll("*")
    .filter((el) => !isEffectivelyHidden(el, drawer.panel))
    .filter((el) => el.childNodes.every((c) => c.nodeType === 3))
    .some((el) => el.textContent.includes("RAG Survey 2024") || el.textContent.includes("Cognitive Memory Architectures"));
  assert.equal(visibleNonMatching, false, "Non-matching docs must be hidden/filtered out during search");

  pickedBox.click();
  assert.equal(pickedBox.checked, true, "Clicking filtered doc checkbox should check it");

  // Clear search -> all 3 visible again, selection preserved
  setFieldValue(docSearch, "");
  await flushAsync(2);

  const restoredBoxes = getVisibleLibraryDocCheckboxes();
  assert.equal(restoredBoxes.length, 3, "Clearing doc-search should restore all 3 library docs");
  const checkedBoxes = restoredBoxes.filter((cb) => cb.checked);
  assert.equal(checkedBoxes.length, 1, "Checked doc selection must be preserved after clearing search");
  const checkedRowText = (checkedBoxes[0].closest("label") || checkedBoxes[0].parentNode || checkedBoxes[0]).textContent;
  assert.ok(
    checkedBoxes[0].value === "d-agent" ||
      checkedBoxes[0].dataset.docId === "d-agent" ||
      checkedRowText.includes("Building Effective Agents"),
    "Preserved checked doc must be d-agent",
  );

  // 4. Verify submit button text initially "创建课题", then updates to "创建课题并导入资料"
  const submitBtn = findSubmitButton(drawer.panel);
  assert.ok(submitBtn, "Create drawer submit button must exist");
  assert.equal(submitBtn.textContent.trim(), "创建课题", 'Submit button text must initially be "创建课题"');

  const pasteLinks = byField(drawer.panel, "paste-links");
  const pasteStage = byField(drawer.panel, "paste-stage");
  assert.ok(pasteLinks && pasteStage, "paste-links and paste-stage fields must exist");

  setFieldValue(pasteLinks, "2308.11432");
  setFieldValue(pasteStage, "核心论文");
  await flushAsync(2);

  assert.equal(
    submitBtn.textContent.trim(),
    "创建课题并导入资料",
    'Submit button text must update to "创建课题并导入资料" when paste-links is non-empty',
  );

  // 5. Check start-lesson
  if (!startLessonCb.checked) startLessonCb.click();
  assert.equal(startLessonCb.checked, true);

  // 6. Submit form and verify exact 3-call sequence
  const initialCreatedTopic = {
    id: "topic-agent",
    title: "Agent 系统架构",
    goal: "掌握规划与记忆设计",
    vault: "",
    terms: ["Agent", "规划", "记忆"],
    documentIds: ["d-agent"],
    notePaths: [],
    stages: [],
    connections: [],
  };
  const finalTopicAfterImport = {
    ...initialCreatedTopic,
    documentIds: ["d-agent", "doc-2308"],
    stages: [{ title: "核心论文", documentIds: ["doc-2308"] }],
  };
  const batchImportPayload = {
    results: [
      {
        url: "https://arxiv.org/pdf/2308.11432.pdf",
        kind: "arxiv-pdf",
        arxivId: "2308.11432",
        ok: true,
        document: {
          id: "doc-2308",
          title: "A Survey on LLM based Autonomous Agents",
          kind: "pdf",
          pageCount: 42,
        },
      },
    ],
    importedDocumentIds: ["doc-2308"],
    succeededCount: 1,
    failedCount: 0,
    topic: finalTopicAfterImport,
  };

  fetchHandler = async (req) => {
    if (req.method === "POST" && req.url === "/api/learn/topics") {
      return jsonResponse({ topic: initialCreatedTopic }, 201);
    }
    if (req.method === "POST" && req.url === "/api/learn/library/batch/preview") {
      return jsonResponse({
        items: [
          {
            id: "item-2308",
            raw: "2308.11432",
            kind: "arxiv-pdf",
            url: "https://arxiv.org/pdf/2308.11432.pdf",
            arxivId: "2308.11432",
            pdfUrl: "https://arxiv.org/pdf/2308.11432.pdf",
            htmlUrl: "https://arxiv.org/html/2308.11432",
            absUrl: "https://arxiv.org/abs/2308.11432",
            title: "A Survey on LLM based Autonomous Agents",
          },
        ],
        invalid: [],
        maxItems: 20,
      });
    }
    if (req.method === "POST" && req.url === "/api/learn/library/batch/import") {
      return jsonResponse(batchImportPayload);
    }
    throw new Error(`Unexpected request in Scenario B: ${req.method} ${req.url}`);
  };

  submitBtn.click();
  await flushAsync();

  assert.equal(fetchCalls.length, 3, "Create + paste-links flow must make exactly 3 API calls");

  // Call 1: POST /api/learn/topics
  assert.equal(fetchCalls[0].method, "POST");
  assert.equal(fetchCalls[0].url, "/api/learn/topics");
  assert.equal(fetchCalls[0].body.title, "Agent 系统架构");
  assert.equal(fetchCalls[0].body.goal, "掌握规划与记忆设计");
  assert.deepEqual(fetchCalls[0].body.terms, ["Agent", "规划", "记忆"]);
  assert.deepEqual(fetchCalls[0].body.documentIds, ["d-agent"]);

  // Call 2: POST /api/learn/library/batch/preview
  assert.equal(fetchCalls[1].method, "POST");
  assert.equal(fetchCalls[1].url, "/api/learn/library/batch/preview");
  assert.deepEqual(fetchCalls[1].body, { text: "2308.11432" });

  // Call 3: POST /api/learn/library/batch/import
  assert.equal(fetchCalls[2].method, "POST");
  assert.equal(fetchCalls[2].url, "/api/learn/library/batch/import");
  assert.equal(fetchCalls[2].body.topicId, "topic-agent");
  assert.equal(fetchCalls[2].body.stageTitle, "核心论文");
  assert.equal(fetchCalls[2].body.items.length, 1);
  assert.equal(fetchCalls[2].body.items[0].url, "https://arxiv.org/pdf/2308.11432.pdf");
  assert.equal(fetchCalls[2].body.items[0].kind, "arxiv-pdf");
  assert.equal(fetchCalls[2].body.items[0].arxivId, "2308.11432");

  // 7. Verify onSaved called with updated topic from batch import + startLesson & importedResult
  assert.equal(savedCalls.length, 1, "onSaved must be called once after create + import");
  assert.deepEqual(toOuterRealm(savedCalls[0].topic), finalTopicAfterImport);
  assert.equal(savedCalls[0].meta?.startLesson, true);
  assert.deepEqual(toOuterRealm(savedCalls[0].meta?.importedResult), batchImportPayload);
  assert.ok(invalidatedCount >= 1, "window.LearnTopics.invalidateTopics() should be called after topic creation");
  assert.equal(closedCount, 0);
}

/* ============================================================================
 * 8. Scenario C — createTopicDrawer in mode: "edit"
 * ========================================================================== */

{
  resetFetchState();

  const docs = [
    { id: "d1", title: "Attention Paper", pageCount: 15, kind: "pdf" },
    { id: "d2", title: "BERT Pretraining", pageCount: 16, kind: "pdf" },
    { id: "d3", title: "GPT-3 Scaling", pageCount: 40, kind: "pdf" },
  ];

  const existingTopic = {
    id: "topic-edit-1",
    title: "语言模型基础",
    goal: "梳理经典架构",
    vault: "",
    terms: ["Transformer", "预训练"],
    documentIds: ["d1", "d2"],
    notePaths: [],
    stages: [],
    connections: [],
  };

  const savedCalls = [];
  const deletedIds = [];

  const drawer = window.LearnTopicStudio.createTopicDrawer({
    mode: "create",
    documents: docs,
    onSaved(topic, meta) {
      savedCalls.push({ topic, meta });
    },
    onDeleted(topicId) {
      deletedIds.push(topicId);
    },
    onClose() {},
  });

  document.body.append(drawer.panel);

  // 1. Switch to edit mode with stages: [] and documentIds: ["d1", "d2"] -> fallback "默认阶段"
  drawer.update({
    mode: "edit",
    topic: existingTopic,
    documents: docs,
  });
  await flushAsync(2);

  const initialCards = getStageCards(drawer.panel);
  assert.equal(initialCards.length, 1, 'Empty stages with documents should fall back to 1 "默认阶段"');
  assert.equal(getStageTitleText(initialCards[0]), "默认阶段");
  const initialRows = getStageDocRows(initialCards[0]);
  assert.equal(initialRows.length, 2, '"默认阶段" should contain both d1 and d2');
  assert.ok(initialRows[0].textContent.includes("Attention Paper"));
  assert.ok(initialRows[1].textContent.includes("BERT Pretraining"));

  // 2. Add new stage "进阶阅读" and rename "默认阶段" -> "基础必读"
  const newStageInput = byField(drawer.panel, "new-stage-name");
  const addStageBtn = byAction(drawer.panel, "add-stage");
  assert.ok(newStageInput && addStageBtn, "new-stage-name input and add-stage button must exist");

  setFieldValue(newStageInput, "进阶阅读");
  addStageBtn.click();
  await flushAsync(2);

  assert.equal(getStageCards(drawer.panel).length, 2, 'Should have 2 stages after adding "进阶阅读"');
  assert.ok(findStageCardByTitle(drawer.panel, "进阶阅读"), '"进阶阅读" stage card must be rendered');

  const defaultStageCard = findStageCardByTitle(drawer.panel, "默认阶段");
  assert.ok(defaultStageCard, '"默认阶段" stage card must exist before rename');
  const defaultStageTitleInput = getStageTitleInput(defaultStageCard);
  assert.ok(defaultStageTitleInput, "Stage card must provide editable title input");
  setFieldValue(defaultStageTitleInput, "基础必读");
  await flushAsync(2);

  assert.ok(findStageCardByTitle(drawer.panel, "基础必读"), 'Stage should be renamed to "基础必读"');

  // 3. Add empty stage "临时阶段" and delete it via delete-stage
  const newStageInput2 = byField(drawer.panel, "new-stage-name");
  setFieldValue(newStageInput2, "临时阶段");
  byAction(drawer.panel, "add-stage").click();
  await flushAsync(2);

  assert.equal(getStageCards(drawer.panel).length, 3, 'Should have 3 stages after adding "临时阶段"');
  const tempStageCard = findStageCardByTitle(drawer.panel, "临时阶段");
  assert.ok(tempStageCard, '"临时阶段" stage card must exist');
  assert.equal(getStageDocRows(tempStageCard).length, 0, '"临时阶段" should be empty');

  const deleteTempStageBtn = byAction(tempStageCard, "delete-stage");
  assert.ok(deleteTempStageBtn, 'Empty stage must have button[data-action="delete-stage"]');
  deleteTempStageBtn.click();
  await flushAsync(2);

  assert.equal(getStageCards(drawer.panel).length, 2, "Deleting empty stage should remove it");
  assert.equal(findStageCardByTitle(drawer.panel, "临时阶段"), null);

  // 4. Move "d2" from "基础必读" to "进阶阅读" via select[data-role="doc-stage-select"]
  const baseStageBeforeMove = findStageCardByTitle(drawer.panel, "基础必读");
  const d2Row = findDocRowByTitle(baseStageBeforeMove, "BERT Pretraining");
  assert.ok(d2Row, 'd2 ("BERT Pretraining") must be in "基础必读" before move');

  const stageSelect = d2Row.querySelector('select[data-role="doc-stage-select"]');
  assert.ok(stageSelect, 'Doc row must have select[data-role="doc-stage-select"]');
  const advancedOpt = stageSelect.options.find((opt) => opt.textContent.trim().includes("进阶阅读"));
  assert.ok(advancedOpt, 'doc-stage-select must offer "进阶阅读" option');
  setFieldValue(stageSelect, advancedOpt.value);
  await flushAsync(2);

  const baseAfterMove = findStageCardByTitle(drawer.panel, "基础必读");
  const advAfterMove = findStageCardByTitle(drawer.panel, "进阶阅读");
  assert.equal(getStageDocRows(baseAfterMove).length, 1);
  assert.ok(findDocRowByTitle(baseAfterMove, "Attention Paper"));
  assert.equal(getStageDocRows(advAfterMove).length, 1);
  assert.ok(findDocRowByTitle(advAfterMove, "BERT Pretraining"));

  // 5. Add "d3" from library add-docs panel (add-existing-doc) into "基础必读"
  const stageCardsNow = getStageCards(drawer.panel);
  const nonStageSelects = drawer.panel
    .querySelectorAll("select")
    .filter((sel) => !stageCardsNow.some((card) => card.contains(sel)));

  for (const sel of nonStageSelects) {
    const baseStageOpt = sel.options.find((opt) => opt.textContent.trim().includes("基础必读"));
    if (baseStageOpt) {
      setFieldValue(sel, baseStageOpt.value);
      continue;
    }
    const d3Opt = sel.options.find(
      (opt) => opt.value === "d3" || opt.textContent.includes("GPT-3 Scaling"),
    );
    if (d3Opt) {
      setFieldValue(sel, d3Opt.value);
    }
  }

  const addExistingButtons = drawer.panel.querySelectorAll('button[data-action="add-existing-doc"]');
  assert.ok(addExistingButtons.length > 0, 'Library add-docs panel must expose button[data-action="add-existing-doc"]');
  const d3AddBtn =
    addExistingButtons.find(
      (btn) =>
        btn.dataset.docId === "d3" ||
        btn.getAttribute("data-doc-id") === "d3" ||
        (btn.parentNode && btn.parentNode.textContent.includes("GPT-3 Scaling")),
    ) || addExistingButtons[0];
  d3AddBtn.click();
  await flushAsync(2);

  const baseAfterAdd = findStageCardByTitle(drawer.panel, "基础必读");
  const baseRowsAfterAdd = getStageDocRows(baseAfterAdd);
  assert.equal(baseRowsAfterAdd.length, 2, '"基础必读" should now contain d1 and d3');
  assert.ok(baseRowsAfterAdd[0].textContent.includes("Attention Paper"));
  assert.ok(baseRowsAfterAdd[1].textContent.includes("GPT-3 Scaling"));

  // 6. Reorder "d3" above "d1" via move-up, verify move-down, then restore ["d3", "d1"]
  const d3RowBeforeUp = findDocRowByTitle(baseAfterAdd, "GPT-3 Scaling");
  const moveUpBtn = d3RowBeforeUp.querySelector('button[data-action="move-up"]');
  assert.ok(moveUpBtn, 'Doc row must have button[data-action="move-up"]');
  moveUpBtn.click();
  await flushAsync(2);

  const baseAfterUp = findStageCardByTitle(drawer.panel, "基础必读");
  const baseRowsAfterUp = getStageDocRows(baseAfterUp);
  assert.equal(baseRowsAfterUp.length, 2);
  assert.ok(baseRowsAfterUp[0].textContent.includes("GPT-3 Scaling"), "d3 should be first after move-up");
  assert.ok(baseRowsAfterUp[1].textContent.includes("Attention Paper"), "d1 should be second after move-up");

  // Also test move-down and move back up
  const d3RowForDown = findDocRowByTitle(baseAfterUp, "GPT-3 Scaling");
  const moveDownBtn = d3RowForDown.querySelector('button[data-action="move-down"]');
  assert.ok(moveDownBtn, 'Doc row must have button[data-action="move-down"]');
  moveDownBtn.click();
  await flushAsync(2);

  const baseAfterDown = findStageCardByTitle(drawer.panel, "基础必读");
  const baseRowsAfterDown = getStageDocRows(baseAfterDown);
  assert.ok(baseRowsAfterDown[0].textContent.includes("Attention Paper"), "d1 should be first after move-down");
  assert.ok(baseRowsAfterDown[1].textContent.includes("GPT-3 Scaling"), "d3 should be second after move-down");

  findDocRowByTitle(baseAfterDown, "GPT-3 Scaling").querySelector('button[data-action="move-up"]').click();
  await flushAsync(2);

  const baseRestored = findStageCardByTitle(drawer.panel, "基础必读");
  const baseRowsRestored = getStageDocRows(baseRestored);
  assert.ok(baseRowsRestored[0].textContent.includes("GPT-3 Scaling"), "d3 should be restored to first");
  assert.ok(baseRowsRestored[1].textContent.includes("Attention Paper"), "d1 should be restored to second");

  // 7. Remove "d2" via button[data-action="remove-doc"]
  const advBeforeRemove = findStageCardByTitle(drawer.panel, "进阶阅读");
  const d2RowToRemove = findDocRowByTitle(advBeforeRemove, "BERT Pretraining");
  assert.ok(d2RowToRemove, 'd2 must be in "进阶阅读" before removal');
  const removeDocBtn = d2RowToRemove.querySelector('button[data-action="remove-doc"]');
  assert.ok(removeDocBtn, 'Doc row must have button[data-action="remove-doc"]');
  removeDocBtn.click();
  await flushAsync(2);

  assert.equal(
    drawer.panel.querySelectorAll(".ts-stage-doc-row").some((row) => row.textContent.includes("BERT Pretraining")),
    false,
    "Removed d2 must no longer appear in stage doc rows",
  );

  // 8. Update title/goal/terms and submit "保存课题整理" -> verify PATCH payload
  setFieldValue(byField(drawer.panel, "topic-title"), "语言模型精读");
  setFieldValue(byField(drawer.panel, "topic-goal"), "掌握核心架构与扩展律");
  setFieldValue(byField(drawer.panel, "topic-terms"), "Transformer, Scaling Law");

  const saveEditBtn = findSubmitButton(drawer.panel);
  assert.ok(saveEditBtn, "Edit drawer submit button must exist");
  assert.equal(saveEditBtn.textContent.trim(), "保存课题整理", 'Edit submit button text must be "保存课题整理"');

  const updatedTopic = {
    id: "topic-edit-1",
    title: "语言模型精读",
    goal: "掌握核心架构与扩展律",
    vault: "",
    terms: ["Transformer", "Scaling Law"],
    documentIds: ["d3", "d1"],
    notePaths: [],
    stages: [{ title: "基础必读", documentIds: ["d3", "d1"] }],
    connections: [],
  };

  fetchHandler = async (req) => {
    if (req.method === "PATCH" && req.url === "/api/learn/topics/topic-edit-1") {
      return jsonResponse({ topic: updatedTopic });
    }
    if (req.method === "DELETE" && req.url === "/api/learn/topics/topic-edit-1") {
      return jsonResponse({ deleted: true, id: "topic-edit-1" });
    }
    throw new Error(`Unexpected request in Scenario C: ${req.method} ${req.url}`);
  };

  saveEditBtn.click();
  await flushAsync();

  assert.equal(fetchCalls.length, 1, "Saving edits must issue exactly 1 PATCH request");
  const patchReq = fetchCalls[0];
  assert.equal(patchReq.method, "PATCH");
  assert.equal(patchReq.url, "/api/learn/topics/topic-edit-1");
  assert.equal(patchReq.body.title, "语言模型精读");
  assert.equal(patchReq.body.goal, "掌握核心架构与扩展律");
  assert.deepEqual(patchReq.body.terms, ["Transformer", "Scaling Law"]);
  assert.deepEqual(patchReq.body.stages, [{ title: "基础必读", documentIds: ["d3", "d1"] }]);
  assert.deepEqual(patchReq.body.documentIds, ["d3", "d1"]);
  assert.deepEqual(patchReq.body.removeDocumentIds, ["d2"]);
  assert.equal(savedCalls.length, 1, "onSaved must be invoked after PATCH succeeds");
  assert.deepEqual(toOuterRealm(savedCalls[0].topic), updatedTopic);
  assert.ok(invalidatedCount >= 1, "window.LearnTopics.invalidateTopics() should be called after PATCH");

  // 9-11. Inline two-step DELETE (zero window.confirm usage)
  const callsBeforeDelete = fetchCalls.length;
  const deleteRequestBtn = byAction(drawer.panel, "delete-request");
  assert.ok(deleteRequestBtn, 'button[data-action="delete-request"] must exist in edit mode');
  assert.ok(deleteRequestBtn.textContent.includes("删除课题"));

  deleteRequestBtn.click();
  await flushAsync(2);

  assert.equal(fetchCalls.length, callsBeforeDelete, "First delete click must NOT fire DELETE request");
  const deleteConfirmBox = drawer.panel.querySelector('[data-role="delete-confirm"]');
  assert.ok(deleteConfirmBox, '[data-role="delete-confirm"] inline confirm box must exist');
  assert.equal(deleteConfirmBox.hidden, false, "Inline delete confirm box must become visible");

  const deleteCancelBtn = byAction(drawer.panel, "delete-cancel");
  assert.ok(deleteCancelBtn, 'button[data-action="delete-cancel"] must exist');
  assert.ok(deleteCancelBtn.textContent.includes("取消"));
  deleteCancelBtn.click();
  await flushAsync(2);

  assert.equal(deleteConfirmBox.hidden, true, "Clicking cancel must hide inline delete confirm box");
  assert.equal(fetchCalls.length, callsBeforeDelete, "Canceling delete must NOT fire DELETE request");

  // Click delete-request again, then confirm delete
  const invalidatedBeforeDelete = invalidatedCount;
  byAction(drawer.panel, "delete-request").click();
  await flushAsync(2);
  assert.equal(deleteConfirmBox.hidden, false, "Second delete-request click must reveal confirm box again");

  const deleteConfirmBtn = byAction(drawer.panel, "delete-confirm");
  assert.ok(deleteConfirmBtn, 'button[data-action="delete-confirm"] must exist');
  assert.ok(deleteConfirmBtn.textContent.includes("确认删除"));
  deleteConfirmBtn.click();
  await flushAsync();

  assert.equal(fetchCalls.length, callsBeforeDelete + 1, "Confirming delete must fire DELETE request");
  const deleteReq = fetchCalls[callsBeforeDelete];
  assert.equal(deleteReq.method, "DELETE");
  assert.equal(deleteReq.url, "/api/learn/topics/topic-edit-1");
  assert.deepEqual(deletedIds, ["topic-edit-1"], "onDeleted must be invoked with deleted topic id");
  assert.ok(
    invalidatedCount > invalidatedBeforeDelete,
    "window.LearnTopics.invalidateTopics() should be called after DELETE",
  );
}

// Scenario D: Create topic succeeds, batch preview fails, retry MUST reuse created topic without duplicate POST
{
  fetchCalls.length = 0;
  const created = { id: "topic-retry-1", title: "重试测试课题", goal: "避免重复建课题", terms: [], documentIds: [], stages: [] };
  const imported = { ...created, documentIds: ["doc-retry-1"] };
  let previewCalls = 0;
  let createCalls = 0;

  fetchHandler = async (req) => {
    if (req.method === "POST" && req.url === "/api/learn/topics") {
      createCalls += 1;
      return jsonResponse({ topic: created }, 201);
    }
    if (req.method === "POST" && req.url === "/api/learn/library/batch/preview") {
      previewCalls += 1;
      if (previewCalls === 1) {
        return jsonResponse({ error: "临时网络错误" }, 502);
      }
      return jsonResponse({
        items: [{ id: "i1", raw: "1706.03762", kind: "arxiv-pdf", url: "https://arxiv.org/pdf/1706.03762.pdf", arxivId: "1706.03762", absUrl: "https://arxiv.org/abs/1706.03762", title: "Attention Is All You Need" }],
        invalid: [],
        maxItems: 20,
      });
    }
    if (req.method === "POST" && req.url === "/api/learn/library/batch/import") {
      assert.equal(req.body.topicId, "topic-retry-1", "Retry import must target already created topic");
      return jsonResponse({
        results: [{ url: "https://arxiv.org/pdf/1706.03762.pdf", kind: "arxiv-pdf", arxivId: "1706.03762", ok: true, document: { id: "doc-retry-1", title: "Attention Is All You Need", pageCount: 15 } }],
        importedDocumentIds: ["doc-retry-1"],
        succeededCount: 1,
        failedCount: 0,
        topic: imported,
      });
    }
    throw new Error(`Unexpected request in Scenario D: ${req.method} ${req.url}`);
  };

  const drawer = window.LearnTopicStudio.createTopicDrawer({
    mode: "create",
    topic: null,
    documents: [],
    onSaved() {},
  });

  const titleEl = byField(drawer.panel, "topic-title");
  const pasteEl = byField(drawer.panel, "paste-links");
  const submitBtn = findSubmitButton(drawer.panel);
  setFieldValue(titleEl, "重试测试课题");
  setFieldValue(pasteEl, "1706.03762");

  // First click: creates topic, preview fails
  submitBtn.click();
  await flushAsync();
  assert.equal(createCalls, 1, "First submit must create topic once");
  assert.equal(previewCalls, 1, "First submit must call batch preview once");
  assert.ok(submitBtn.textContent.includes("重新导入"), "Submit button should indicate retry into created topic");

  // Second click: MUST NOT POST /api/learn/topics again, only retries batch preview + import
  submitBtn.click();
  await flushAsync();
  assert.equal(createCalls, 1, "Retry submit must NOT create a duplicate topic");
  assert.equal(previewCalls, 2, "Retry submit must call batch preview a second time");
}

// Scenario E: Create drawer handles topicWarning (topic deleted mid-import) without passing stale topic
{
  fetchCalls.length = 0;
  const created = { id: "topic-vanished", title: "中途被删课题", goal: "测试警告处理", terms: [], documentIds: [], stages: [] };
  const savedEvents = [];

  fetchHandler = async (req) => {
    if (req.method === "POST" && req.url === "/api/learn/topics") {
      return jsonResponse({ topic: created }, 201);
    }
    if (req.method === "POST" && req.url === "/api/learn/library/batch/preview") {
      return jsonResponse({
        items: [{ id: "v1", raw: "1706.03762", kind: "arxiv-pdf", url: "https://arxiv.org/pdf/1706.03762.pdf", arxivId: "1706.03762", title: "Attention Is All You Need" }],
        invalid: [],
        maxItems: 20,
      });
    }
    if (req.method === "POST" && req.url === "/api/learn/library/batch/import") {
      return jsonResponse({
        results: [{ url: "https://arxiv.org/pdf/1706.03762.pdf", kind: "arxiv-pdf", arxivId: "1706.03762", ok: true, document: { id: "doc-v1", title: "Attention Is All You Need", pageCount: 15 } }],
        importedDocumentIds: ["doc-v1"],
        succeededCount: 1,
        failedCount: 0,
        topic: null,
        topicWarning: "资料已导入书架，但目标课题在导入期间已被删除，未能自动归入课题。",
      });
    }
    throw new Error(`Unexpected request in Scenario E: ${req.method} ${req.url}`);
  };

  const drawer = window.LearnTopicStudio.createTopicDrawer({
    mode: "create",
    topic: null,
    documents: [],
    onSaved(topic, meta) {
      savedEvents.push({ topic, meta });
    },
  });
  setFieldValue(byField(drawer.panel, "topic-title"), "中途被删课题");
  setFieldValue(byField(drawer.panel, "paste-links"), "1706.03762");
  byField(drawer.panel, "start-lesson").click();

  findSubmitButton(drawer.panel).click();
  await flushAsync();

  const statusNode = drawer.panel.querySelector('[data-role="drawer-status"]');
  const reportNode = drawer.panel.querySelector('[data-role="import-report"]');
  assert.ok(statusNode.textContent.includes("已被删除"), "Drawer status must display topicWarning");
  assert.equal(statusNode.dataset.state, "error", "topicWarning status state must be error");
  assert.equal(reportNode.hidden, false, "Import report must remain visible for topicWarning");
  assert.equal(savedEvents.length, 1);
  assert.equal(savedEvents[0].topic, null, "Must NOT pass vanished topic to onSaved");
  assert.equal(savedEvents[0].meta.startLesson, false, "Must NOT start lesson for vanished topic");
}

console.log("topic-studio ok");
