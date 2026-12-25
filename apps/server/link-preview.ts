import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";

/**
 * 북마크 블록용 링크 정보 (제목·설명·대표 이미지·사이트 아이콘).
 *
 * 서버가 사용자가 준 주소에 접속하므로 내부망을 찌르는 데 쓰이지 않게 막는다 (SSRF):
 *  - http(s) 와 기본 포트(80·443)만, 사용자 이름·비밀번호가 든 주소는 거절
 *  - 접속하는 순간 실제 IP 를 확인해 사설·루프백·링크 로컬 등 내부 주소면 거절 (DNS 를 바꿔치는 공격도 막힌다)
 *  - 리디렉션은 3번까지, 매번 같은 검사를 다시 한다
 *  - 5초 시간 제한, HTML 만, 최대 512KB 까지만 읽는다
 */

export interface LinkPreview {
  url: string;
  title: string;
  description: string;
  image: string;
  icon: string;
  siteName: string;
}

export class LinkPreviewError extends Error {}

const MAX_BYTES = 512 * 1024;
const TIMEOUT_MS = 5000;
const MAX_REDIRECTS = 3;

/**
 * 막는 대역. IPv6 안에 IPv4 를 담는 형식(::ffff:7f00:1 등)도 IPv4 규칙으로 걸리도록 BlockList 로 검사한다.
 * IPv6 목록은 IPv4 검사와 섞이면 ::/96 이 모든 IPv4 를 막아 버려서 따로 둔다.
 */
const IPV4_RANGES = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["127.0.0.0", 8],
  ["100.64.0.0", 10], // CGNAT
  ["169.254.0.0", 16], // 링크 로컬 (클라우드 메타데이터 포함)
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["192.0.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3], // 멀티캐스트·예약
] as const;
const BLOCKED_V4 = new net.BlockList();
const BLOCKED_V6 = new net.BlockList();
for (const [range, bits] of IPV4_RANGES) {
  BLOCKED_V4.addSubnet(range, bits, "ipv4");
  BLOCKED_V6.addSubnet(range, bits, "ipv4");
}
for (const [range, bits] of [
  ["::", 96], // ::, ::1, IPv4 호환 주소
  ["::ffff:0:0", 96], // IPv4 매핑 (아래에서 IPv4 로 한 번 더 본다)
  ["64:ff9b::", 96], // NAT64
  ["2002::", 16], // 6to4
  ["fc00::", 7], // 고유 로컬
  ["fe80::", 10], // 링크 로컬
  ["ff00::", 8], // 멀티캐스트
] as const) BLOCKED_V6.addSubnet(range, bits, "ipv6");

/** 내부망·특수 용도 주소인지 */
export function isBlockedAddress(address: string): boolean {
  if (net.isIPv4(address)) return BLOCKED_V4.check(address, "ipv4");
  if (net.isIPv6(address)) return BLOCKED_V6.check(address, "ipv6");
  return true;
}

/** 접속할 때 쓰는 DNS 조회: 내부 주소가 하나라도 나오면 거절한다 */
const safeLookup: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "", 0);
    const list = addresses as dns.LookupAddress[];
    const blocked = list.find((entry) => isBlockedAddress(entry.address));
    if (blocked || list.length === 0) {
      return callback(new LinkPreviewError("내부 네트워크 주소는 가져올 수 없습니다."), "", 0);
    }
    if ((options as dns.LookupOptions).all) return (callback as any)(null, list);
    callback(null, list[0].address, list[0].family);
  });
};

function validateUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new LinkPreviewError("주소 형식이 올바르지 않습니다.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new LinkPreviewError("http(s) 주소만 가져올 수 있습니다.");
  if (url.username || url.password) throw new LinkPreviewError("계정 정보가 든 주소는 가져올 수 없습니다.");
  if (url.port && url.port !== "80" && url.port !== "443") throw new LinkPreviewError("기본 포트(80·443) 주소만 가져올 수 있습니다.");
  // IP 를 직접 쓴 주소도 같은 기준으로 막는다 (lookup 을 거치지 않으므로)
  const bareHost = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(bareHost) && isBlockedAddress(bareHost)) throw new LinkPreviewError("내부 네트워크 주소는 가져올 수 없습니다.");
  return url;
}

interface FetchKind {
  accept: string;
  type: RegExp;
  maxBytes: number;
  /** 넘치면 앞부분만 쓸지(HTML), 거절할지(파일) */
  truncate: boolean;
  /** 본문까지 다 받는 데 쓸 수 있는 전체 시간 */
  deadlineMs: number;
}
const HTML_KIND: FetchKind = { accept: "text/html,application/xhtml+xml", type: /text\/html|application\/xhtml/i, maxBytes: MAX_BYTES, truncate: true, deadlineMs: 10_000 };

function fetchOnce(url: URL, kind: FetchKind = HTML_KIND): Promise<{ status: number; location?: string; contentType: string; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const client = url.protocol === "https:" ? https : http;
    const req = client.get(
      url,
      {
        lookup: safeLookup,
        timeout: TIMEOUT_MS,
        headers: { "User-Agent": "NotyLinkPreview/1.0", Accept: kind.accept },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const contentType = String(res.headers["content-type"] ?? "");
        if (status >= 300 && status < 400 && res.headers.location) {
          res.destroy();
          return resolve({ status, location: res.headers.location, contentType, body: Buffer.alloc(0) });
        }
        if (!kind.type.test(contentType)) {
          res.destroy();
          return resolve({ status, contentType, body: Buffer.alloc(0) });
        }
        if (!kind.truncate && Number(res.headers["content-length"]) > kind.maxBytes) {
          res.destroy();
          return reject(new LinkPreviewError("파일이 너무 큽니다."));
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > kind.maxBytes) {
            if (!kind.truncate) {
              res.destroy();
              return reject(new LinkPreviewError("파일이 너무 큽니다."));
            }
            // 앞부분(<head>)만 있으면 충분하다
            chunks.push(chunk.subarray(0, Math.max(0, chunk.length - (total - kind.maxBytes))));
            res.destroy();
            return resolve({ status, contentType, body: Buffer.concat(chunks) });
          }
          chunks.push(chunk);
        });
        res.on("end", () => resolve({ status, contentType, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new LinkPreviewError("사이트가 시간 안에 응답하지 않았습니다.")));
    // timeout 은 '멈춰 있는 시간'만 재므로, 조금씩 흘려 보내는 응답도 끊기게 전체 시간도 잰다
    const deadline = setTimeout(() => req.destroy(new LinkPreviewError("사이트가 시간 안에 응답하지 않았습니다.")), kind.deadlineMs);
    req.on("close", () => clearTimeout(deadline));
    req.on("error", reject);
  });
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, code: string) => {
    if (code[0] === "#") {
      const n = code[1].toLowerCase() === "x" ? Number.parseInt(code.slice(2), 16) : Number.parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : all;
    }
    return ENTITIES[code.toLowerCase()] ?? all;
  });
}

const clean = (text: string | undefined, max: number) => decodeEntities(text ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** HTML 에서 링크 정보를 뽑는다 (Open Graph → 일반 meta → <title> 순) */
export function parseLinkPreview(html: string, pageUrl: string): LinkPreview {
  const head = html.slice(0, MAX_BYTES);
  const metas = new Map<string, string>();
  for (const tag of head.match(/<meta\b[^>]*>/gi) ?? []) {
    const attr = (name: string) => tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
    const key = attr("property") ?? attr("name");
    const content = attr("content");
    if (!key || !content) continue;
    const k = (key[2] ?? key[3] ?? key[4] ?? "").toLowerCase();
    if (k && !metas.has(k)) metas.set(k, content[2] ?? content[3] ?? content[4] ?? "");
  }
  const absolute = (value: string | undefined) => {
    if (!value) return "";
    try {
      const resolved = new URL(decodeEntities(value.trim()), pageUrl);
      return resolved.protocol === "http:" || resolved.protocol === "https:" ? resolved.toString() : "";
    } catch {
      return "";
    }
  };
  let icon = "";
  for (const tag of head.match(/<link\b[^>]*>/gi) ?? []) {
    if (/\brel\s*=\s*["']?[^"'>]*\bicon\b/i.test(tag)) {
      const href = tag.match(/\bhref\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/i);
      if (href) {
        icon = absolute(href[2] ?? href[3] ?? href[4]);
        if (icon) break;
      }
    }
  }
  const titleTag = head.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  const host = new URL(pageUrl).hostname.replace(/^www\./, "");
  return {
    url: pageUrl,
    title: clean(metas.get("og:title") ?? metas.get("twitter:title") ?? titleTag, 300) || host,
    description: clean(metas.get("og:description") ?? metas.get("twitter:description") ?? metas.get("description"), 500),
    image: absolute(metas.get("og:image") ?? metas.get("og:image:url") ?? metas.get("twitter:image")),
    icon: icon || absolute("/favicon.ico"),
    siteName: clean(metas.get("og:site_name"), 100) || host,
  };
}

function decodeBody(body: Buffer, contentType: string): string {
  const fromHeader = contentType.match(/charset=([\w-]+)/i)?.[1];
  const fromMeta = body.subarray(0, 2048).toString("latin1").match(/<meta[^>]+charset=["']?([\w-]+)/i)?.[1];
  const charset = (fromHeader || fromMeta || "utf-8").toLowerCase();
  try {
    return new TextDecoder(charset).decode(body);
  } catch {
    return body.toString("utf8");
  }
}

export async function fetchLinkPreview(raw: string): Promise<LinkPreview> {
  let url = validateUrl(raw);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const res = await fetchOnce(url);
    if (res.location) {
      url = validateUrl(new URL(res.location, url).toString());
      continue;
    }
    if (res.status >= 400) throw new LinkPreviewError(`사이트가 오류로 응답했습니다 (${res.status}).`);
    if (res.body.length === 0) {
      // HTML 이 아닌 주소 (파일·이미지 등): 주소만으로 카드를 만든다
      const host = url.hostname.replace(/^www\./, "");
      return { url: url.toString(), title: decodeURIComponent(url.pathname.split("/").pop() || host), description: "", image: "", icon: "", siteName: host };
    }
    return parseLinkPreview(decodeBody(res.body, res.contentType), url.toString());
  }
  throw new LinkPreviewError("리디렉션이 너무 많습니다.");
}

const IMAGE_KIND: FetchKind = { accept: "image/*", type: /^image\//i, maxBytes: 20 * 1024 * 1024, truncate: false, deadlineMs: 30_000 };

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * 붙여 넣은 바깥 사진을 받아 온다 (노션 등 원본 주소가 만료되거나 로그인이 필요해 깨지는 것을 막으려고 첨부로 옮긴다).
 * 링크 정보와 같은 내부망 차단·리디렉션 검사를 거치고, 이미지만 20MB 까지 받는다.
 * 노션의 www.notion.so/image/<원본 주소> 는 로그인이 필요할 수 있어, 실패하면 안에 든 원본 주소로 한 번 더 시도한다.
 */
export async function fetchRemoteImage(raw: string): Promise<{ bytes: Buffer; contentType: string; name: string }> {
  const first = validateUrl(raw);
  const tries = [first];
  const inner = first.hostname.endsWith("notion.so") && first.pathname.startsWith("/image/") ? safeDecode(first.pathname.slice("/image/".length)) : "";
  if (/^https?:\/\//i.test(inner)) tries.push(validateUrl(inner));
  let lastError: unknown;
  for (const start of tries) {
    try {
      let url = start;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        const res = await fetchOnce(url, IMAGE_KIND);
        if (res.location) {
          url = validateUrl(new URL(res.location, url).toString());
          continue;
        }
        if (res.status >= 400) throw new LinkPreviewError(`사이트가 오류로 응답했습니다 (${res.status}).`);
        if (res.body.length === 0) throw new LinkPreviewError("사진이 아닌 주소입니다.");
        const name = safeDecode(url.pathname.split("/").pop() || "");
        return { bytes: res.body, contentType: res.contentType.split(";")[0].trim(), name: name || "image" };
      }
      throw new LinkPreviewError("리디렉션이 너무 많습니다.");
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}
