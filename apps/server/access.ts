import { pool } from "@noty/core/db";
import { PAGE_ACCESS_CHANGED_CHANNEL } from "./collaboration-page-structure.js";

/**
 * 페이지 권한 (개인 공간 + 공유).
 *
 * - 페이지 주인(pages.user_id)은 최상위 페이지 주인과 같다. 하위 페이지는 부모 주인의 공간에 속한다.
 * - 주인은 편집. 다른 사람은 page_shares 로 공유받은 페이지와 그 하위 페이지만 본다 (보기 / 편집).
 *   위아래에 공유가 겹치면 더 높은 권한을 쓴다.
 * - 관리자도 남의 개인 페이지는 못 본다. 읽기 전용 계정은 공유가 "편집"이어도 보기만 된다.
 */
export type AccessLevel = "view" | "edit";

export interface PageAccessInfo {
  level: AccessLevel;
  /** 내 페이지 */
  own: boolean;
  /** 남이 나에게 공유한 페이지 중 맨 위 (부모는 내가 못 봄) → 사이드바 「공유받은 페이지」 */
  sharedRoot: boolean;
  ownerName: string;
  deleted: boolean;
}

export interface AccessSourceRow {
  id: string;
  parentId: string | null;
  ownerId: string | null;
  ownerName: string;
  share: AccessLevel | null;
  deleted: boolean;
}

/** 순수 계산 (테스트용으로 분리) */
export function computePageAccess(rows: readonly AccessSourceRow[], userId: string, canEdit: boolean): Map<string, PageAccessInfo> {
  const children = new Map<string | null, AccessSourceRow[]>();
  const ids = new Set(rows.map((row) => row.id));
  for (const row of rows) {
    // 부모가 사라진(목록에 없는) 페이지는 최상위로 본다
    const parent = row.parentId && ids.has(row.parentId) ? row.parentId : null;
    const list = children.get(parent) ?? [];
    list.push(row);
    children.set(parent, list);
  }
  const result = new Map<string, PageAccessInfo>();
  const visit = (row: AccessSourceRow, inherited: AccessLevel | null, parentVisible: boolean) => {
    const own = row.ownerId === userId;
    const shared: AccessLevel | null = inherited === "edit" || row.share === "edit" ? "edit" : (row.share ?? inherited);
    const raw: AccessLevel | null = own ? "edit" : shared;
    if (raw) {
      result.set(row.id, {
        level: canEdit ? raw : "view",
        own,
        sharedRoot: !own && !parentVisible,
        ownerName: row.ownerName,
        deleted: row.deleted,
      });
    }
    for (const child of children.get(row.id) ?? []) visit(child, own ? null : shared, Boolean(raw));
  };
  for (const root of children.get(null) ?? []) visit(root, null, false);
  return result;
}

/** 이 사람이 볼 수 있는 모든 페이지 (휴지통 포함) */
export async function loadPageAccess(userId: string): Promise<Map<string, PageAccessInfo>> {
  const res = await pool.query(
    `SELECT p.id, p.parent_id, p.user_id, COALESCE(u.display_name, '') AS owner_name,
            s.level AS share, p.deleted_at IS NOT NULL AS deleted
       FROM pages p
       LEFT JOIN users u ON u.id = p.user_id
       LEFT JOIN page_shares s ON s.page_id = p.id AND s.user_id = $1`,
    [userId],
  );
  const role = (await pool.query("SELECT role FROM users WHERE id = $1", [userId])).rows[0]?.role;
  const rows: AccessSourceRow[] = res.rows.map((row) => ({
    id: String(row.id),
    parentId: row.parent_id ? String(row.parent_id) : null,
    ownerId: row.user_id ? String(row.user_id) : null,
    ownerName: String(row.owner_name),
    share: row.share === "edit" || row.share === "view" ? row.share : null,
    deleted: Boolean(row.deleted),
  }));
  return computePageAccess(rows, userId, role !== "viewer");
}

/** 볼 수 있는 (휴지통 아닌) 페이지 id 목록 — 검색·위키·그래프 거르기용 */
export async function visiblePageIds(userId: string): Promise<string[]> {
  const access = await loadPageAccess(userId);
  return [...access].filter(([, info]) => !info.deleted).map(([id]) => id);
}

export class PageAccessError extends Error {
  constructor(message: string, readonly status: 403 | 404 = 403) {
    super(message);
  }
}

/** 권한이 모자라면 PageAccessError (API 는 403/404 로 응답) */
export async function requirePageAccess(userId: string, pageId: string, need: AccessLevel): Promise<PageAccessInfo> {
  const info = (await loadPageAccess(userId)).get(pageId);
  if (!info) throw new PageAccessError("이 페이지를 볼 권한이 없거나 페이지가 없습니다.", 404);
  if (need === "edit" && info.level !== "edit") throw new PageAccessError("이 페이지는 보기만 할 수 있습니다.");
  return info;
}

export interface PageShare {
  userId: string;
  username: string;
  displayName: string;
  level: AccessLevel;
}

export async function listPageShares(pageId: string): Promise<PageShare[]> {
  const res = await pool.query(
    `SELECT s.user_id, u.username, u.display_name, s.level
       FROM page_shares s JOIN users u ON u.id = s.user_id
      WHERE s.page_id = $1 ORDER BY u.display_name`,
    [pageId],
  );
  return res.rows.map((row) => ({
    userId: String(row.user_id),
    username: String(row.username),
    displayName: String(row.display_name),
    level: row.level === "edit" ? "edit" : "view",
  }));
}

/** 공유 목록을 통째로 바꾼다. 주인만 (호출 전에 확인). */
export async function replacePageShares(pageId: string, ownerId: string, shares: Array<{ userId: string; level: AccessLevel }>): Promise<PageShare[]> {
  const clean = new Map<string, AccessLevel>();
  for (const share of shares) {
    if (typeof share?.userId !== "string" || share.userId === ownerId) continue;
    if (share.level !== "view" && share.level !== "edit") throw new PageAccessError("권한은 보기 또는 편집만 고를 수 있습니다.");
    clean.set(share.userId, share.level);
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const known = await client.query("SELECT id FROM users WHERE id = ANY($1::text[]) AND disabled_at IS NULL", [[...clean.keys()]]);
    if (known.rowCount !== clean.size) throw new PageAccessError("없는 사용자에게는 공유할 수 없습니다.");
    await client.query("DELETE FROM page_shares WHERE page_id = $1", [pageId]);
    for (const [userId, level] of clean) {
      await client.query("INSERT INTO page_shares (page_id, user_id, level) VALUES ($1, $2, $3)", [pageId, userId, level]);
    }
    await client.query("SELECT pg_notify($1, '')", [PAGE_ACCESS_CHANGED_CHANNEL]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  return listPageShares(pageId);
}

/** 공유할 상대 고르기용 사용자 목록 */
export async function listShareableUsers(exceptUserId: string): Promise<Array<{ id: string; username: string; displayName: string }>> {
  const res = await pool.query(
    "SELECT id, username, display_name FROM users WHERE disabled_at IS NULL AND id <> $1 ORDER BY display_name",
    [exceptUserId],
  );
  return res.rows.map((row) => ({ id: String(row.id), username: String(row.username), displayName: String(row.display_name) }));
}
