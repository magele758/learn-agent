import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { promisify } from "node:util";
import ipaddr from "ipaddr.js";

const run = promisify(execFile);
const PAGE_LIMIT = 5 * 1024 * 1024;
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

export class WebImportError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "WebImportError";
    this.status = status;
  }
}

export interface FetchedPage {
  url: string;
  html: string;
  bytes: number;
}

export type PageFetcher = (url: string, origin?: string) => Promise<FetchedPage>;

export function webUrl(input: unknown): URL {
  if (typeof input !== "string" || input.length > 4096) {
    throw new WebImportError(400, "请输入有效的网页地址。");
  }
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new WebImportError(400, "请输入包含 https:// 或 http:// 的网页地址。");
  }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.port) {
    throw new WebImportError(400, "请输入使用标准端口、无需登录的公开网页地址。");
  }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    (!hostname.includes(".") && !hostname.includes(":"))
  ) {
    throw new WebImportError(400, "仅支持公开网站地址。");
  }
  const literal = hostname.replace(/^\[|\]$/g, "");
  if (isIP(literal) && !publicAddress(literal)) throw new WebImportError(400, "仅支持公开网站地址。");
  url.hash = "";
  return url;
}

function publicAddress(address: string): boolean {
  if (!ipaddr.isValid(address)) return false;
  const ip = ipaddr.process(address);
  return ip.range() === "unicast" && (ip.kind() === "ipv4" || (ip.toByteArray()[0] & 0xe0) === 0x20);
}

async function resolvePublicAddress(url: URL): Promise<string> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return host;
  let timeout: NodeJS.Timeout | undefined;
  const records = await Promise.race([
    lookup(host, { all: true }),
    new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error("DNS timeout")), 4500);
      timeout.unref();
    }),
  ])
    .catch(() => {
      throw new WebImportError(502, "无法解析网站地址，请检查链接。");
    })
    .finally(() => clearTimeout(timeout));
  if (!records.length || records.some((item) => !publicAddress(item.address))) {
    throw new WebImportError(400, "仅支持公开网站地址。");
  }
  return (records.find((item) => item.family === 4) ?? records[0]).address;
}

async function fetchHop(url: URL, accept: string) {
  const address = await resolvePublicAddress(url);
  const port = url.protocol === "https:" ? 443 : 80;
  const target = isIP(address) === 6 ? `[${address}]` : address;
  // Pin the public IP for both direct and proxy connections. TLS and Host still use the original name.
  const args = [
    "--disable",
    "--silent",
    "--show-error",
    "--globoff",
    "--proto",
    "=http,https",
    "--proxytunnel",
    "--suppress-connect-headers",
    "--connect-to",
    `${url.hostname}:${port}:${target}:${port}`,
    "--connect-timeout",
    "6",
    "--max-time",
    "18",
    "--max-filesize",
    String(PAGE_LIMIT),
    "--compressed",
    "--dump-header",
    "-",
    "--user-agent",
    "LearnAgent-DocsReader/1.0",
    "--header",
    "Accept: " + accept,
    "--",
    url.href,
  ];
  try {
    const { stdout } = await run("curl", args, {
      encoding: "buffer",
      maxBuffer: PAGE_LIMIT + 65536,
      timeout: 20000,
    });
    let raw = stdout;
    // Servers can send informational responses before the final HTTP headers.
    for (let i = 0; i < 5; i++) {
      const split = raw.indexOf("\r\n\r\n");
      if (split < 0 || split > 65536) break;
      const lines = raw.subarray(0, split).toString("latin1").split("\r\n");
      const status = Number(lines.shift()?.match(/^HTTP\/[\d.]+\s+(\d{3})/)?.[1]);
      raw = raw.subarray(split + 4);
      if (status >= 100 && status < 200 && status !== 101) continue;
      const headers = new Map<string, string>();
      for (const line of lines) {
        const colon = line.indexOf(":");
        if (colon > 0) headers.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim());
      }
      if (raw.length > PAGE_LIMIT) throw new WebImportError(413, "网页过大，请选择较小的章节。");
      return { status, headers, body: raw };
    }
    throw new WebImportError(502, "网站返回了无法识别的响应。");
  } catch (error) {
    if (error instanceof WebImportError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (String(code) === "63" || code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      throw new WebImportError(413, "网页过大，请选择较小的章节。");
    }
    throw new WebImportError(502, "无法连接该网站或读取超时，请稍后重试。");
  }
}

async function fetchPublicText(input: string, origin: string | undefined, css: boolean) {
  let url = webUrl(input);
  for (let hop = 0; hop < 5; hop++) {
    if (origin && url.origin !== origin) throw new WebImportError(422, "章节重定向到了资料目录以外的网站。");
    const { status, headers, body } = await fetchHop(url, css ? "text/css" : "text/html,application/xhtml+xml");
    if (REDIRECT_CODES.has(status)) {
      const location = headers.get("location");
      if (!location) break;
      try {
        url = webUrl(new URL(location, url).href);
      } catch (error) {
        if (error instanceof WebImportError) throw error;
        throw new WebImportError(422, "网页提供了无效的跳转地址。");
      }
      continue;
    }
    if (status < 200 || status >= 300) throw new WebImportError(502, `网站返回 HTTP ${status || "错误"}。`);
    const type = headers.get("content-type") ?? "";
    if (css ? !/^text\/css(?:\s*;|\s*$)/i.test(type) : !/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|\s*$)/i.test(type)) {
      throw new WebImportError(415, "该地址没有返回 HTML 文档。");
    }
    const charset = type.match(/charset=["']?([\w-]+)/i)?.[1] ?? "utf-8";
    let decoder: TextDecoder;
    try {
      decoder = new TextDecoder(charset);
    } catch {
      decoder = new TextDecoder();
    }
    const hashes = css ? ["sha256", "sha384", "sha512"].map((h) => h + "-" + createHash(h).update(body).digest("base64")) : [];
    return { url: url.href, html: decoder.decode(body), bytes: body.length, hashes };
  }
  throw new WebImportError(422, "网页跳转次数过多或缺少目标地址。");
}

export const fetchWebPage: PageFetcher = (input, origin) => fetchPublicText(input, origin, false);

export async function fetchWebStylesheet(input: string) {
  const { url, html: css, hashes } = await fetchPublicText(input, undefined, true);
  return { url, css, hashes };
}
