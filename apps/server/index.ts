import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import {
  authenticateUserInDb,
  createPageInDb,
  deletePageInDb,
  deletePagesBatchInDb,
  ensureSchema,
  encryptStoredSecrets,
  PageStructureError,
  getEffectiveUploadsDir,
  getSystemSettingsFromDb,
  getUserBySessionToken,
  listPagesFromDb,
  listTrashFromDb,
  loadDocumentFromDb,
  purgeExpiredTrash,
  restorePageFromTrash,
  reorderChildPagesInDb,
  canEditContent,
  revokeSessionToken,
  saveDocumentToDb,
  getPageAuthorshipFromDb,
  saveWorkspaceLayoutToDb,
  listPageVersionsFromDb,
  getPageVersionFromDb,
  preparePageVersionRestore,
  updatePageInDb,
  type WorkspaceLayoutState,
  listPageTemplatesFromDb,
  createPageTemplateInDb,
  updatePageTemplateInDb,
  deletePageTemplateFromDb,
  type PageTemplateInput,
} from "./db.js";
import { fetchLinkPreview, fetchRemoteImage, LinkPreviewError } from "./link-preview.js";
import { ensureCollectionInDb, getCollectionFromDb, listCollectionsFromDb } from "./collection-db.js";
import { AbortedError, buildRetrievalQuery, chatWithAI, streamChatWithAI, type AIChatRequest } from "./ai-chat.js";
import {
  registerAttachment,
  semanticSearch,
  startEmbeddingIndexer,
} from "./embeddings.js";
import { hybridSearch, retrieveSources } from "./search.js";
import { LoginThrottle, parseAllowedOrigins, resolveAllowedOrigin } from "@noty/core/http-security";
import { classifyLoginFailure, recordAuthEvent, recordTokenProbe } from "@noty/core/auth-events";
import { DEFAULT_UPLOADS_DIR } from "@noty/core/paths";
import { attachCollaborationProxy, serveWebApp } from "./web-gateway.js";
import { getCanvasSnapshot, getPagePreviews, getWorkspaceGraph } from "./graph.js";
import { createSignedUploadUrl, parseUploadFileName, UPLOADS_PREFIX, verifyUploadSignature } from "./file-access.js";
import {
  getDigestSummaries,
  getPageDigest,
  startDigestWorker,
} from "./digests.js";
import { findConcepts, getConceptArticlesForQuery, getConceptDetail, getPageConcepts, getWikiOverview } from "./wiki-concepts.js";
import {
  listInheritedShares,
  listPageShares,
  listShareableUsers,
  loadPageAccess,
  PageAccessError,
  replacePageShares,
  requirePageAccess,
  visiblePageIds,
} from "./access.js";

const PORT = Number(process.env.PORT || 4000);
const HOST = process.env.HOST || "127.0.0.1";
const UPLOADS_DIR = DEFAULT_UPLOADS_DIR;
const MAX_BODY_BYTES = 30 * 1024 * 1024;

/** 읽기 전용 계정도 할 수 있는 쓰기 요청 */
const VIEWER_ALLOWED_WRITES: ReadonlyArray<readonly [string, string]> = [
  ["POST", "/api/auth/logout"],
  ["POST", "/api/ai/chat"],
  ["POST", "/api/ai/chat/stream"],
  // 내 탭·분할 레이아웃 (계정별 화면 상태)
  ["PUT", "/api/workspace-layout"],
  // 본문에 이미 있는 컬렉션 블록의 기록을 처음 열 때 만드는 요청 (내용 변경 없음)
  ["POST", "/api/collections"],
];

const ALLOWED_ORIGINS = parseAllowedOrigins(process.env.CORS_ALLOWED_ORIGINS);
const loginThrottle = new LoginThrottle();

function setCorsHeaders(req: IncomingMessage, res: ServerResponse) {
  const origin = resolveAllowedOrigin(req.headers.origin, ALLOWED_ORIGINS);
  if (ALLOWED_ORIGINS.length > 0) res.setHeader("Vary", "Origin");
  if (!origin) return;
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
}

/**
 * 접속한 쪽의 주소 (로그인 시도 제한용).
 * X-Forwarded-For 는 누구나 꾸며 보낼 수 있으므로 TRUST_PROXY=1(리버스 프록시 뒤)일 때만 믿는다.
 */
const TRUST_PROXY = process.env.TRUST_PROXY === "1";
function clientIp(req: IncomingMessage): string {
  if (TRUST_PROXY) {
    const forwarded = req.headers["x-forwarded-for"];
    const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();
    if (first) return first;
  }
  return req.socket.remoteAddress || "unknown";
}

const userAgentOf = (req: IncomingMessage) => String(req.headers["user-agent"] || "");

/** 토큰을 보냈는데 맞지 않으면 (만료·위조) 보안 기록에 IP별 횟수로 남긴다. 토큰이 아예 없으면 남기지 않는다. */
function noteBadToken(req: IncomingMessage, token: string | null, pathname: string): void {
  if (token) void recordTokenProbe({ ip: clientIp(req), path: pathname, userAgent: userAgentOf(req) });
}

function extractBearerToken(req: IncomingMessage): string | null {
  const raw = req.headers.authorization;
  if (!raw || typeof raw !== "string") return null;
  const match = raw.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

/** 첨부 저장 (올리기·바깥 사진 옮기기 공용): 이름은 확장자만 남기고 무작위로 바꾼다 */
async function saveAttachment(userId: string, name: string, type: string, bytes: Buffer) {
  const ext = path
    .extname(name)
    .toLowerCase()
    .replace(/[^a-z0-9.]/g, "")
    .slice(0, 12);
  const fileName = `${randomUUID()}${ext}`;
  const uploadsDir = await getEffectiveUploadsDir();
  await mkdir(uploadsDir, { recursive: true });
  await writeFile(path.join(uploadsDir, fileName), bytes);
  // 첨부파일 기록 → 인덱서가 텍스트를 추출해 검색/AI 참고에 쓴다.
  await registerAttachment({
    id: fileName,
    userId,
    originalName: name,
    mimeType: type,
    sizeBytes: bytes.length,
  }).catch((error) => console.error("[attachments] 기록 실패:", error));
  return { name, type, size: bytes.length, url: `/uploads/${fileName}` };
}

/** 템플릿 요청 본문 검사 (requireBlocks: 새로 만들 때는 본문이 꼭 있어야 한다) */
function parseTemplateInput(body: Record<string, unknown>, requireBlocks: boolean): PageTemplateInput | string {
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 100) return "이름은 1~100자여야 합니다.";
  const icon = typeof body.icon === "string" && body.icon.trim() ? body.icon.trim() : "📄";
  if (icon.length > 16) return "아이콘이 너무 깁니다.";
  const description = typeof body.description === "string" ? body.description.trim() : "";
  if (description.length > 300) return "설명은 300자 이하여야 합니다.";
  if (body.blocks !== undefined && !Array.isArray(body.blocks)) return "blocks 는 배열이어야 합니다.";
  if (requireBlocks && !Array.isArray(body.blocks)) return "blocks 가 필요합니다.";
  return { name, icon, description, blocks: body.blocks as unknown[] | undefined };
}

async function readJsonBody<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new RangeError("Payload too large");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? (JSON.parse(raw) as T) : ({} as T);
}

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

const server = http.createServer(async (req, res) => {
  try {
    setCorsHeaders(req, res);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || "/", `http://${req.headers.host || `${HOST}:${PORT}`}`);
    const { pathname } = url;

    // 운영: 빌드된 웹 화면 (NOTY_WEB_DIST). /api, /uploads, /collab 은 아래에서 처리한다.
    if (await serveWebApp(req, res, pathname)) return;

    // 1. Health check (GET 및 wait-on의 HEAD 요청 모두 허용)
    if ((req.method === "GET" || req.method === "HEAD") && pathname === "/api/health") {
      sendJson(res, 200, {
        status: "ok",
        serverName: "Noty Workspace Server",
        version: "1.1.0",
      });
      return;
    }

    // 1.5. Auth: POST /api/auth/login (사전 발급된 계정으로만 로그인 허용)
    if (req.method === "POST" && pathname === "/api/auth/login") {
      const body = await readJsonBody<{ username?: string; password?: string }>(req);
      const username = body.username?.trim() || "";
      const password = body.password || "";
      if (!username || !password) {
        sendJson(res, 400, { error: "아이디와 비밀번호를 모두 입력해 주세요." });
        return;
      }
      const ip = clientIp(req);
      const userAgent = userAgentOf(req);
      const retryAfter = loginThrottle.retryAfterSeconds(username, ip);
      if (retryAfter > 0) {
        void recordAuthEvent({ source: "app", username, ip, userAgent, result: "throttled" });
        res.setHeader("Retry-After", String(retryAfter));
        sendJson(res, 429, { error: `로그인 시도가 너무 많습니다. ${Math.ceil(retryAfter / 60)}분 뒤에 다시 시도해 주세요.` });
        return;
      }
      const auth = await authenticateUserInDb(username, password);
      if (!auth) {
        loginThrottle.recordFailure(username, ip);
        void classifyLoginFailure(username)
          .then((result) => recordAuthEvent({ source: "app", username, ip, userAgent, result }))
          .catch(() => undefined);
        sendJson(res, 401, {
          error: "아이디 또는 비밀번호가 일치하지 않습니다.",
        });
        return;
      }
      loginThrottle.recordSuccess(username, ip);
      void recordAuthEvent({ source: "app", username: auth.user.username, ip, userAgent, result: "success" });
      sendJson(res, 200, auth);
      return;
    }

    // 1.6. Auth: POST /api/auth/logout
    if (req.method === "POST" && pathname === "/api/auth/logout") {
      const token = extractBearerToken(req);
      if (token) {
        await revokeSessionToken(token);
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    // 1.7. Auth: GET /api/auth/me
    if (req.method === "GET" && pathname === "/api/auth/me") {
      const token = extractBearerToken(req);
      const user = token ? await getUserBySessionToken(token) : null;
      if (!user) {
        noteBadToken(req, token, pathname);
        sendJson(res, 401, { error: "로그인이 필요하거나 세션이 만료되었습니다." });
        return;
      }
      sendJson(res, 200, { user });
      return;
    }

    // 6. 첨부 파일: GET /uploads/:fileName
    //    서명 주소(?exp=&sig=, /api/files/sign 으로 발급) 또는 로그인 토큰이 있어야 열린다.
    if ((req.method === "GET" || req.method === "HEAD") && pathname.startsWith(UPLOADS_PREFIX)) {
      const fileName = parseUploadFileName(pathname);
      if (!fileName) {
        sendJson(res, 400, { error: "Invalid file name" });
        return;
      }
      const signed = await verifyUploadSignature(fileName, url.searchParams.get("exp"), url.searchParams.get("sig"));
      if (!signed) {
        const token = extractBearerToken(req);
        const viewer = token ? await getUserBySessionToken(token) : null;
        if (!viewer) {
          noteBadToken(req, token, pathname);
          sendJson(res, 401, { error: "파일을 보려면 로그인이 필요합니다." });
          return;
        }
      }
      const ext = path.extname(fileName).toLowerCase();
      const contentType = MIME_BY_EXT[ext] || "application/octet-stream";
      const candidates = [path.join(await getEffectiveUploadsDir(), fileName), path.join(UPLOADS_DIR, fileName)];
      for (const filePath of candidates) {
        const fileBuffer = await readFile(filePath).catch(() => null);
        if (!fileBuffer) continue;
        res.writeHead(200, {
          "Content-Type": contentType,
          "Content-Length": fileBuffer.length,
          // 서명 주소는 만료 전까지 같은 주소라 브라우저 캐시를 쓰되, 공용 캐시에는 남기지 않는다.
          "Cache-Control": "private, max-age=3600",
          "X-Content-Type-Options": "nosniff",
          // SVG 등을 직접 열어도 스크립트가 이 사이트 권한으로 돌지 않게 한다.
          // (PDF 는 sandbox 를 걸면 브라우저 내장 뷰어가 열리지 않아 제외)
          ...(ext === ".pdf" ? {} : { "Content-Security-Policy": "sandbox" }),
        });
        res.end(req.method === "HEAD" ? undefined : fileBuffer);
        return;
      }
      sendJson(res, 404, { error: "File not found" });
      return;
    }

    // 이후 모든 /api/* 엔드포인트는 인증된 세션 토큰 필수
    const bearerToken = extractBearerToken(req);
    const authUser = bearerToken ? await getUserBySessionToken(bearerToken) : null;
    if (!authUser) {
      noteBadToken(req, bearerToken, pathname);
      sendJson(res, 401, { error: "인증이 필요합니다. 먼저 서버에 로그인해 주세요." });
      return;
    }

    // 읽기 전용(viewer) 계정: 보기와 AI 질문, 내 화면 상태 저장만 허용하고 나머지 쓰기 요청은 막는다.
    // (허용 목록 방식이라 새로 추가되는 쓰기 API 도 기본으로 막힌다.)
    if (req.method !== "GET" && req.method !== "HEAD" && !canEditContent(authUser.role)) {
      const allowed = VIEWER_ALLOWED_WRITES.some(([method, path]) => req.method === method && pathname === path);
      if (!allowed) {
        sendJson(res, 403, { error: "읽기 전용 계정은 페이지를 만들거나 수정할 수 없습니다." });
        return;
      }
    }

    if (pathname === "/api/collections") {
      if (req.method === "GET") {
        sendJson(res, 200, { collections: await listCollectionsFromDb(authUser.id) });
        return;
      }
      if (req.method === "POST") {
        const body = await readJsonBody<{ id?: string; ownerPageId?: string; initialData?: unknown }>(req);
        if (!body.id || !body.ownerPageId) {
          sendJson(res, 400, { error: "id and ownerPageId are required" });
          return;
        }
        const data = await ensureCollectionInDb(body.id, body.ownerPageId, body.initialData, authUser.id);
        sendJson(res, 200, { data });
        return;
      }
    }
    const collectionMatch = pathname.match(/^\/api\/collections\/(collection-[a-zA-Z0-9_-]+)$/);
    if (collectionMatch && req.method === "GET") {
      const found = await getCollectionFromDb(collectionMatch[1], authUser.id);
      sendJson(res, found ? 200 : 404, found ?? { error: "Collection not found" });
      return;
    }

    // 2.1. 그래프 뷰: 페이지(점)와 링크(선)
    if (req.method === "GET" && pathname === "/api/graph") {
      sendJson(res, 200, await getWorkspaceGraph(await visiblePageIds(authUser.id)));
      return;
    }

    // 2.2. 캔버스 카드에 보여 줄 페이지 미리보기: GET /api/pages/previews?ids=a,b
    if (req.method === "GET" && pathname === "/api/pages/previews") {
      const ids = (url.searchParams.get("ids") || "").split(",").map((id) => id.trim()).filter(Boolean);
      // AI 채팅이 컬렉션 행 문서 본문을 함께 보낼 때는 더 길게 (최대 2000자)
      const chars = Math.min(2000, Math.max(1, Number(url.searchParams.get("chars")) || 220));
      const access = await loadPageAccess(authUser.id);
      sendJson(res, 200, { previews: await getPagePreviews(ids.filter((id) => access.has(id)), chars) });
      return;
    }

    // 2.3. 캔버스 내용(카드·선) 읽기 — 페이지 안 미리보기 블록용: GET /api/pages/:id/canvas
    const canvasMatch = pathname.match(/^\/api\/pages\/([^/]+)\/canvas$/);
    if (canvasMatch && req.method === "GET") {
      await requirePageAccess(authUser.id, decodeURIComponent(canvasMatch[1]), "view");
      const snapshot = await getCanvasSnapshot(decodeURIComponent(canvasMatch[1]));
      sendJson(res, snapshot ? 200 : 404, snapshot ? { canvas: snapshot } : { error: "캔버스를 찾을 수 없습니다." });
      return;
    }

    // 2. Pages list & create (로그인한 계정별 개인 페이지 공간 분리)
    if (pathname === "/api/pages") {
      if (req.method === "GET") {
        const result = await listPagesFromDb(authUser.id);
        sendJson(res, 200, result);
        return;
      }
      if (req.method === "POST") {
        const body = await readJsonBody<{
          parentId?: string | null;
          title?: string;
          insertIntoParentBlocks?: boolean;
          kind?: "page" | "canvas";
        }>(req);
        const result = await createPageInDb(body, authUser.id);
        sendJson(res, 201, result);
        return;
      }
    }

    if (pathname === "/api/trash" && req.method === "GET") {
      sendJson(res, 200, { pages: await listTrashFromDb(authUser.id) });
      return;
    }
    const restoreMatch = pathname.match(/^\/api\/trash\/([^/]+)\/restore$/);
    if (restoreMatch && req.method === "POST") {
      const result = await restorePageFromTrash(decodeURIComponent(restoreMatch[1]), authUser.id);
      sendJson(res, 200, result);
      return;
    }

    // 2.5. Workspace layout state (tabs & split panes): PUT /api/workspace-layout
    if (pathname === "/api/workspace-layout" && req.method === "PUT") {
      const body = await readJsonBody<WorkspaceLayoutState>(req);
      if (body && Array.isArray(body.tabs)) {
        await saveWorkspaceLayoutToDb(body, authUser.id);
        sendJson(res, 200, { ok: true });
        return;
      }
      sendJson(res, 400, { error: "Invalid layout state" });
      return;
    }

    // 2.55. 북마크 블록용 링크 정보: GET /api/link-preview?url=
    if (pathname === "/api/link-preview" && req.method === "GET") {
      try {
        sendJson(res, 200, { preview: await fetchLinkPreview(url.searchParams.get("url") ?? "") });
      } catch (error) {
        const message = error instanceof LinkPreviewError ? error.message : "링크 정보를 가져오지 못했습니다.";
        sendJson(res, 422, { error: message });
      }
      return;
    }

    // 2.6. 내 페이지 템플릿: GET/POST /api/templates, PUT/DELETE /api/templates/:id
    if (pathname === "/api/templates") {
      if (req.method === "GET") {
        sendJson(res, 200, { templates: await listPageTemplatesFromDb(authUser.id) });
        return;
      }
      if (req.method === "POST") {
        const input = parseTemplateInput(await readJsonBody(req), true);
        if (typeof input === "string") {
          sendJson(res, 400, { error: input });
          return;
        }
        sendJson(res, 201, { template: await createPageTemplateInDb(authUser.id, input) });
        return;
      }
    }
    const templateMatch = pathname.match(/^\/api\/templates\/([^/]+)$/);
    if (templateMatch) {
      const templateId = decodeURIComponent(templateMatch[1]);
      if (req.method === "PUT") {
        const input = parseTemplateInput(await readJsonBody(req), false);
        if (typeof input === "string") {
          sendJson(res, 400, { error: input });
          return;
        }
        const template = await updatePageTemplateInDb(authUser.id, templateId, input);
        sendJson(res, template ? 200 : 404, template ? { template } : { error: "템플릿을 찾을 수 없습니다." });
        return;
      }
      if (req.method === "DELETE") {
        const deleted = await deletePageTemplateFromDb(authUser.id, templateId);
        sendJson(res, deleted ? 200 : 404, deleted ? { ok: true } : { error: "템플릿을 찾을 수 없습니다." });
        return;
      }
    }

    // 3. Page document load & save: /api/pages/:id/document
    const docMatch = pathname.match(/^\/api\/pages\/([^/]+)\/document$/);
    if (docMatch) {
      const pageId = decodeURIComponent(docMatch[1]);
      if (req.method === "GET") {
        // 없는 페이지(홈 화면 등)와 볼 수 없는 페이지는 똑같이 "본문 없음"으로 답한다 (있는지 여부도 알리지 않음)
        const info = (await loadPageAccess(authUser.id)).get(pageId);
        if (!info) {
          sendJson(res, 200, { blocks: null, path: `postgres://pages/${pageId}`, backlinks: [] });
          return;
        }
        const result = await loadDocumentFromDb(pageId, authUser.id);
        sendJson(res, 200, { ...result, access: info.level });
        return;
      }
      if (req.method === "PUT") {
        await requirePageAccess(authUser.id, pageId, "edit");
        const body = await readJsonBody<{ blocks?: unknown[]; title?: string }>(req);
        if (!Array.isArray(body.blocks)) {
          sendJson(res, 400, { error: "blocks array is required" });
          return;
        }
        const result = await saveDocumentToDb(pageId, body.blocks, body.title, authUser.id);
        sendJson(res, 200, result);
        return;
      }
    }

    // 3.2. 페이지 기록: GET /api/pages/:id/versions[/:vid], POST /api/pages/:id/versions/:vid/restore
    const versionMatch = pathname.match(/^\/api\/pages\/([^/]+)\/versions(?:\/([^/]+)(\/restore)?)?$/);
    if (versionMatch) {
      const pageId = decodeURIComponent(versionMatch[1]);
      const versionId = versionMatch[2] ? decodeURIComponent(versionMatch[2]) : null;
      await requirePageAccess(authUser.id, pageId, versionMatch[3] ? "edit" : "view");
      if (!versionId && req.method === "GET") {
        const [versions, authorship] = await Promise.all([listPageVersionsFromDb(pageId), getPageAuthorshipFromDb(pageId)]);
        sendJson(res, 200, { versions, authorship });
        return;
      }
      if (versionId && !versionMatch[3] && req.method === "GET") {
        const version = await getPageVersionFromDb(pageId, versionId);
        sendJson(res, version ? 200 : 404, version ? { version } : { error: "기록을 찾을 수 없습니다." });
        return;
      }
      if (versionId && versionMatch[3] && req.method === "POST") {
        const blocks = await preparePageVersionRestore(pageId, versionId);
        sendJson(res, blocks ? 200 : 404, blocks ? { blocks } : { error: "기록을 찾을 수 없습니다." });
        return;
      }
    }

    // 3.3. LLM 위키 페이지 정리본: GET /api/pages/:id/digest
    const digestMatch = pathname.match(/^\/api\/pages\/([a-zA-Z0-9_-]+)\/digest$/);
    if (digestMatch && req.method === "GET") {
      await requirePageAccess(authUser.id, digestMatch[1], "view");
      const visible = await visiblePageIds(authUser.id);
      const [digest, concepts] = await Promise.all([getPageDigest(digestMatch[1]), getPageConcepts(digestMatch[1], visible)]);
      sendJson(res, 200, { ...digest, concepts });
      return;
    }

    // 3.30. LLM 위키 개요 (AI 패널 위키 탭): GET /api/wiki/overview
    if (req.method === "GET" && pathname === "/api/wiki/overview") {
      sendJson(res, 200, await getWikiOverview(await visiblePageIds(authUser.id)));
      return;
    }

    // 3.31. LLM 위키 개념: GET /api/wiki/concepts?q=&limit=, GET /api/wiki/concepts/:id
    if (req.method === "GET" && pathname === "/api/wiki/concepts") {
      const limit = Number(url.searchParams.get("limit") || 20);
      const visible = await visiblePageIds(authUser.id);
      sendJson(res, 200, { concepts: await findConcepts(url.searchParams.get("q") || "", Number.isFinite(limit) ? limit : 20, visible) });
      return;
    }
    const conceptMatch = pathname.match(/^\/api\/wiki\/concepts\/(concept-[a-f0-9]{16})$/);
    if (conceptMatch && req.method === "GET") {
      const detail = await getConceptDetail(conceptMatch[1], await visiblePageIds(authUser.id));
      if (!detail) {
        sendJson(res, 404, { error: "개념을 찾을 수 없습니다." });
        return;
      }
      sendJson(res, 200, detail);
      return;
    }

    // 3.4. Child page order (에디터 본문 page 블록 순서 → 사이드바 순서): PUT /api/pages/:id/children-order
    const childrenOrderMatch = pathname.match(/^\/api\/pages\/([^/]+)\/children-order$/);
    if (childrenOrderMatch && req.method === "PUT") {
      const parentId = decodeURIComponent(childrenOrderMatch[1]);
      const body = await readJsonBody<{ orderedIds?: unknown }>(req);
      if (!Array.isArray(body.orderedIds)) {
        sendJson(res, 400, { error: "orderedIds array is required" });
        return;
      }
      const orderedIds = body.orderedIds.filter((id): id is string => typeof id === "string");
      const result = await reorderChildPagesInDb(parentId, orderedIds, authUser.id);
      sendJson(res, 200, result);
      return;
    }

    // 3.5. Batch delete pages: POST /api/pages/batch-delete
    if (pathname === "/api/pages/batch-delete" && req.method === "POST") {
      const body = await readJsonBody<{ ids?: string[] }>(req);
      if (!Array.isArray(body.ids)) {
        sendJson(res, 400, { error: "ids array is required" });
        return;
      }
      const result = await deletePagesBatchInDb(body.ids, authUser.id);
      sendJson(res, 200, result);
      return;
    }

    // 3.6. 페이지 공유: GET/PUT /api/pages/:id/shares (주인만), GET /api/users (공유할 사람 고르기)
    const sharesMatch = pathname.match(/^\/api\/pages\/([^/]+)\/shares$/);
    if (sharesMatch && (req.method === "GET" || req.method === "PUT")) {
      const pageId = decodeURIComponent(sharesMatch[1]);
      const info = await requirePageAccess(authUser.id, pageId, "view");
      if (!info.own) {
        sendJson(res, 403, { error: "페이지 주인만 공유를 바꿀 수 있습니다." });
        return;
      }
      if (req.method === "GET") {
        sendJson(res, 200, { shares: await listPageShares(pageId), inherited: await listInheritedShares(pageId) });
        return;
      }
      const body = await readJsonBody<{ shares?: Array<{ userId: string; level: "view" | "edit" | "none" }> }>(req);
      if (!Array.isArray(body.shares)) {
        sendJson(res, 400, { error: "shares array is required" });
        return;
      }
      sendJson(res, 200, { shares: await replacePageShares(pageId, authUser.id, body.shares), inherited: await listInheritedShares(pageId) });
      return;
    }
    if (req.method === "GET" && pathname === "/api/users") {
      sendJson(res, 200, { users: await listShareableUsers(authUser.id) });
      return;
    }

    // 4. Page metadata update & delete: /api/pages/:id
    const pageMatch = pathname.match(/^\/api\/pages\/([^/]+)$/);
    if (pageMatch) {
      const pageId = decodeURIComponent(pageMatch[1]);
      if (req.method === "PATCH") {
        const body = await readJsonBody<{
          title?: string;
          icon?: string | null;
          pageWidth?: string | null;
          parentId?: string | null;
          targetId?: string;
          placement?: "before" | "inside" | "after";
        }>(req);
        const result = await updatePageInDb({ id: pageId, ...body }, authUser.id);
        sendJson(res, 200, result);
        return;
      }
      if (req.method === "DELETE") {
        const result = await deletePageInDb(pageId, authUser.id);
        sendJson(res, 200, result);
        return;
      }
    }

    // 5.1. 첨부 파일 서명 주소 발급: GET /api/files/sign?url=/uploads/<파일>
    if (req.method === "GET" && pathname === "/api/files/sign") {
      const fileName = parseUploadFileName(url.searchParams.get("url") || "");
      if (!fileName) {
        sendJson(res, 400, { error: "/uploads/ 파일 주소가 아닙니다." });
        return;
      }
      sendJson(res, 200, await createSignedUploadUrl(fileName));
      return;
    }

    // 5. Attachment upload: POST /api/attachments
    if (req.method === "POST" && pathname === "/api/attachments") {
      const body = await readJsonBody<{
        name?: string;
        type?: string;
        base64?: string;
      }>(req);

      if (!body.name || !body.base64) {
        sendJson(res, 400, { error: "name and base64 are required" });
        return;
      }

      sendJson(res, 201, await saveAttachment(authUser.id, body.name, body.type || "", Buffer.from(body.base64, "base64")));
      return;
    }

    // 5.1. 붙여 넣은 바깥 사진을 첨부로 옮기기: POST /api/attachments/from-url { url }
    if (req.method === "POST" && pathname === "/api/attachments/from-url") {
      const body = await readJsonBody<{ url?: string }>(req);
      try {
        const image = await fetchRemoteImage(body.url ?? "");
        const ext = path.extname(image.name) ? "" : `.${image.contentType.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "img"}`;
        sendJson(res, 201, await saveAttachment(authUser.id, image.name + ext, image.contentType, image.bytes));
      } catch (error) {
        sendJson(res, 422, { error: error instanceof LinkPreviewError ? error.message : "사진을 가져오지 못했습니다." });
      }
      return;
    }

    // 6.3. 통합 검색 (키워드 + 의미): GET /api/search?q=...&limit=20 (본인 문서만)
    if (req.method === "GET" && pathname === "/api/search") {
      const query = url.searchParams.get("q") || "";
      const limit = Number(url.searchParams.get("limit") || 20);
      try {
        sendJson(res, 200, await hybridSearch(authUser.id, query, Number.isFinite(limit) ? limit : 20));
      } catch (error) {
        sendJson(res, 500, { error: error instanceof Error ? error.message : "검색에 실패했습니다." });
      }
      return;
    }

    // 6.4. 시맨틱(벡터) 검색: GET /api/search/semantic?q=...&limit=10 (본인 문서만)
    if (req.method === "GET" && pathname === "/api/search/semantic") {
      const query = url.searchParams.get("q") || "";
      const limit = Number(url.searchParams.get("limit") || 10);
      try {
        const results = await semanticSearch(authUser.id, query, Number.isFinite(limit) ? limit : 10);
        sendJson(res, 200, { results });
      } catch (error) {
        sendJson(res, 400, { error: error instanceof Error ? error.message : "검색에 실패했습니다." });
      }
      return;
    }

    // 6.5. AI 어시스턴트: GET /api/ai/status, POST /api/ai/chat (로그인한 모든 사용자)
    if (req.method === "GET" && pathname === "/api/ai/status") {
      const config = await getSystemSettingsFromDb(false);
      const provider = config.ai.provider;
      sendJson(res, 200, {
        provider,
        model: config.ai.model,
        configured: Boolean(config.ai.model) && (provider === "ollama" || provider === "custom" || Boolean(config.ai.apiKey)),
      });
      return;
    }

    // 스트리밍 응답: NDJSON (한 줄에 하나의 이벤트)
    //   {"type":"sources","sources":[...]}  워크스페이스 참고 시 출처 목록 (맨 앞)
    //   {"type":"delta","text":"..."}  응답 텍스트 조각
    //   {"type":"done","provider","model","truncated"}  정상 종료
    //   {"type":"error","message":"..."}  오류 종료
    if (req.method === "POST" && pathname === "/api/ai/chat/stream") {
      const body = await readJsonBody<AIChatRequest>(req);
      const config = await getSystemSettingsFromDb(false);
      const abort = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) abort.abort();
      });
      res.writeHead(200, {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders?.();
      const writeEvent = (event: Record<string, unknown>) => {
        if (!res.writableEnded && !res.destroyed) res.write(`${JSON.stringify(event)}\n`);
      };
      try {
        // 워크스페이스 참고: 관련 조각을 찾아 출처 목록을 먼저 보내고 프롬프트에 넣는다.
        let sources: Awaited<ReturnType<typeof retrieveSources>>["sources"] = [];
        let conceptArticles: Awaited<ReturnType<typeof getConceptArticlesForQuery>> = [];
        if (body.useWorkspace) {
          const retrievalQuery = buildRetrievalQuery(body.messages);
          // 질문과 맞는 개념의 종합 글(LLM 위키)을 먼저 찾고, 근거 조각을 함께 넣는다.
          conceptArticles = await getConceptArticlesForQuery(retrievalQuery, await visiblePageIds(authUser.id)).catch(() => []);
          const retrieved = await retrieveSources(authUser.id, retrievalQuery);
          sources = retrieved.sources;
          writeEvent({
            type: "sources",
            sources: sources.map(({ content: _content, ...meta }) => meta),
            ...(retrieved.semanticError ? { warning: `의미 검색 실패: ${retrieved.semanticError}` } : {}),
          });
        }
        // 출처 페이지의 LLM 정리본 요약을 함께 넣어 페이지 전체 맥락을 준다.
        const sourcePages = Array.from(new Map(sources.map((source) => [source.pageId, source.pageTitle])).entries());
        const summaries = await getDigestSummaries(sourcePages.map(([pageId]) => pageId));
        const pageSummaries = sourcePages
          .filter(([pageId]) => summaries.has(pageId))
          .map(([pageId, pageTitle]) => ({ pageTitle, summary: summaries.get(pageId)! }));
        const result = await streamChatWithAI(
          config.ai,
          body,
          (text) => writeEvent({ type: "delta", text }),
          abort.signal,
          sources,
          pageSummaries,
          conceptArticles,
        );
        writeEvent({ type: "done", ...result });
      } catch (error) {
        if (!(error instanceof AbortedError)) {
          writeEvent({ type: "error", message: error instanceof Error ? error.message : "AI 요청에 실패했습니다." });
        }
      }
      if (!res.writableEnded) res.end();
      return;
    }

    if (req.method === "POST" && pathname === "/api/ai/chat") {
      const body = await readJsonBody<AIChatRequest>(req);
      const config = await getSystemSettingsFromDb(false);
      try {
        const result = await chatWithAI(config.ai, body);
        sendJson(res, 200, result);
      } catch (error) {
        sendJson(res, 502, { error: error instanceof Error ? error.message : "AI 요청에 실패했습니다." });
      }
      return;
    }

    // 관리 기능(계정·모델·시스템 설정)은 별도 포트의 어드민 서버(apps/admin)로 옮겼다.

    sendJson(res, 404, { error: "Not found" });
  } catch (error) {
    if (error instanceof PageStructureError) {
      sendJson(res, 400, { error: error.message });
      return;
    }
    if (error instanceof PageAccessError) {
      sendJson(res, error.status, { error: error.message });
      return;
    }
    console.error("[server error]", error);
    sendJson(res, 500, {
      error: error instanceof Error ? error.message : "Internal server error",
    });
  }
});

async function bootstrap() {
  let retries = 15;
  while (retries > 0) {
    try {
      await ensureSchema();
      // 예전에 평문으로 저장된 API 키 등을 암호화해 둔다.
      const sealed = await encryptStoredSecrets();
      if (sealed) console.log(`[settings] 평문으로 저장돼 있던 비밀값 ${sealed}건을 암호화했습니다.`);
      break;
    } catch (error) {
      retries -= 1;
      if (retries === 0) {
        console.error(
          "PostgreSQL(pgvector) 연결 실패. `npm run db:up`으로 Docker 컨테이너가 실행 중인지 확인해 주세요.",
          error,
        );
        process.exit(1);
      }
      console.log(`PostgreSQL 연결 대기 중... (남은 재시도: ${retries})`);
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }

  attachCollaborationProxy(server);
  server.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") {
      console.error(
        `\n[API Server] ${HOST}:${PORT} 포트를 이미 다른 프로그램이 쓰고 있어 시작하지 못했습니다.\n` +
          "  - 설치 마법사로 설치한 Noty(Docker)가 같은 포트를 쓰고 있다면: docker stop noty-api noty-collab noty-admin noty-db\n" +
          "  - 다른 개발 서버(npm run dev / dev:web:lan)가 이미 켜져 있다면 그쪽을 끄세요.\n" +
          `  - 확인: lsof -nP -iTCP:${PORT} -sTCP:LISTEN\n`,
      );
      process.exit(1);
    }
    throw error;
  });
  server.listen(PORT, HOST, () => {
    console.log(`[API Server] Listening on http://${HOST}:${PORT}`);
  });
  const trashCleanupTimer = setInterval(() => {
    void purgeExpiredTrash().catch((error) => console.error("[trash cleanup]", error));
  }, 24 * 60 * 60 * 1000);
  trashCleanupTimer.unref();
  startEmbeddingIndexer();
  startDigestWorker();
}

void bootstrap();
