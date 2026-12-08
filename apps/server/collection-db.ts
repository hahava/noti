import { loadPageAccess, PageAccessError, requirePageAccess } from "./access.js";
import * as Y from "yjs";
import { pool } from "./db.js";
import { collectionMap, initializeCollectionMap, readCollectionMap } from "@noty/shared/collection-yjs";
import { migrateLegacyCollectionData } from "@noty/shared/collection-schema";
import type { CollectionData } from "@noty/shared/collection-types";

const COLLECTION_ID = /^collection-[a-zA-Z0-9_-]+$/;

export function assertCollectionId(id: string): void {
  if (!COLLECTION_ID.test(id)) throw new Error("Invalid collection ID");
}

function asCollectionData(value: unknown): CollectionData {
  if (!value || typeof value !== "object") throw new Error("Invalid collection data");
  const data = value as CollectionData;
  if (typeof data.title !== "string" || !Array.isArray(data.views) || !Array.isArray(data.properties) || !Array.isArray(data.rows)) {
    throw new Error("Invalid collection data");
  }
  return data;
}

/*
 * 공유 워크스페이스: 로그인한 사용자는 모든 페이지(와 그 안의 컬렉션)에 접근한다.
 * 페이지 목록/본문 REST 와 협업 서버가 같은 기준을 쓴다. userId 인자는 호출 호환을 위해 남겨 둔다.
 */
export async function ensureCollectionInDb(id: string, ownerPageId: string, initial: unknown, userId: string): Promise<CollectionData> {
  assertCollectionId(id);
  if (!/^[a-zA-Z0-9_-]+$/.test(ownerPageId)) throw new Error("Invalid page ID");
  const existing = await pool.query(
    "SELECT c.initial_data, c.owner_page_id FROM collections c JOIN pages p ON p.id = c.owner_page_id WHERE c.id = $1 AND p.deleted_at IS NULL",
    [id],
  );
  if (existing.rowCount) {
    await requirePageAccess(userId, String(existing.rows[0].owner_page_id), "view");
    return asCollectionData(existing.rows[0].initial_data);
  }
  // 보기 권한이면 저장된 본문에 이미 그 블록이 있을 때만 기록을 만든다 (블록을 처음 여는 읽기 전용 사용자용)
  const { level } = await requirePageAccess(userId, ownerPageId, "view");
  if (level !== "edit") {
    const inPage = await pool.query(
      // 정확히 일치: 블록 id 가 "collection-<블록id>" 의 블록id 이거나, 블록 dataJson 의 collectionId 가 같다
      `SELECT 1 FROM pages p WHERE p.id = $1 AND (
         (left($2, 11) = 'collection-' AND jsonb_path_exists(p.blocks, '$.** ? (@.id == $bid)', jsonb_build_object('bid', substr($2, 12))))
         OR EXISTS (SELECT 1 FROM jsonb_path_query(p.blocks, '$.**.dataJson') d
                     WHERE strpos(d #>> '{}', '"collectionId":"' || $2 || '"') > 0))`,
      [ownerPageId, id],
    );
    if (!inPage.rowCount) throw new PageAccessError("이 페이지는 보기만 할 수 있습니다.");
  }
  const data = migrateLegacyCollectionData({ ...asCollectionData(initial), collectionId: id });
  const doc = new Y.Doc();
  initializeCollectionMap(collectionMap(doc, id), data);
  const state = Buffer.from(Y.encodeStateAsUpdate(doc));
  doc.destroy();

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const owner = await client.query("SELECT 1 FROM pages WHERE id = $1 AND deleted_at IS NULL", [ownerPageId]);
    if (!owner.rowCount) throw new Error("Owner page not found");
    const inserted = await client.query(
      `INSERT INTO collections (id, owner_page_id, title, initial_data)
       VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT (id) DO NOTHING RETURNING id`,
      [id, ownerPageId, data.title, JSON.stringify(data)],
    );
    if (inserted.rowCount) {
      await client.query(
        "INSERT INTO collection_documents (collection_id, yjs_state) VALUES ($1, $2)",
        [id, state],
      );
    }
    const result = await client.query(
      "SELECT c.initial_data FROM collections c JOIN pages p ON p.id = c.owner_page_id WHERE c.id = $1 AND p.deleted_at IS NULL",
      [id],
    );
    if (!result.rowCount) throw new Error("Collection not found");
    await client.query("COMMIT");
    return asCollectionData(result.rows[0].initial_data);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function listCollectionsFromDb(userId: string): Promise<Array<{ id: string; title: string; ownerPageTitle: string }>> {
  const access = await loadPageAccess(userId);
  // 블록을 지워도 컬렉션 기록은 남는다(실행 취소로 되살릴 수 있게). 연결 목록에는 지금 어느 페이지엔가 놓인 것만 보인다.
  // shortcut: 페이지 본문(JSON) 전체에서 id 를 찾는다, 페이지·컬렉션이 수천 개가 되면 블록↔컬렉션 참조 표를 따로 둔다.
  const result = await pool.query(
    `SELECT c.id, c.title, p.title AS owner_page_title, c.owner_page_id
     FROM collections c JOIN pages p ON p.id = c.owner_page_id
     WHERE p.deleted_at IS NULL
       -- dataJson 에 collectionId 를 아직 저장하지 않은 블록은 블록 id 로 가리킨다 (collection-<블록 id>)
       AND EXISTS (SELECT 1 FROM pages q WHERE q.deleted_at IS NULL
                   AND (strpos(q.blocks::text, c.id) > 0 OR strpos(q.blocks::text, substr(c.id, 12)) > 0))
     ORDER BY c.created_at DESC`,
  );
  return result.rows
    .filter((row) => access.has(String(row.owner_page_id)))
    .map((row) => ({ id: String(row.id), title: String(row.title), ownerPageTitle: String(row.owner_page_title) }));
}

export async function getCollectionFromDb(
  id: string,
  userId: string,
): Promise<{ data: CollectionData; rowTexts: Record<string, string> } | null> {
  assertCollectionId(id);
  const result = await pool.query(
    "SELECT c.initial_data, c.row_texts, c.owner_page_id FROM collections c JOIN pages p ON p.id = c.owner_page_id WHERE c.id = $1 AND p.deleted_at IS NULL",
    [id],
  );
  if (result.rowCount && !(await loadPageAccess(userId)).has(String(result.rows[0].owner_page_id))) return null;
  return result.rowCount
    ? { data: asCollectionData(result.rows[0].initial_data), rowTexts: result.rows[0].row_texts ?? {} }
    : null;
}

/** BlockNote Yjs 본문을 줄 단위 글자로 (블록 하나 = 한 줄) */
function fragmentPlainText(fragment: Y.XmlFragment): string {
  const lines: string[] = [];
  const textOf = (node: Y.XmlElement | Y.XmlText | Y.XmlHook): string => {
    if (node instanceof Y.XmlText) {
      return node.toDelta().map((op: { insert?: unknown }) => (typeof op.insert === "string" ? op.insert : "")).join("");
    }
    if (node instanceof Y.XmlElement) return node.toArray().map((child) => textOf(child as Y.XmlElement)).join("");
    return "";
  };
  const walk = (node: Y.XmlFragment | Y.XmlElement) => {
    for (const child of node.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue;
      if (child.nodeName === "blockGroup" || child.nodeName === "blockContainer") walk(child);
      else {
        const line = textOf(child).trim();
        if (line) lines.push(line);
      }
    }
  };
  walk(fragment);
  return lines.join("\n");
}

/**
 * 행을 열었을 때 옆 창에 쓰는 본문(collection-row:<행 id>:body)은 컬렉션 Yjs 문서에만 있어서,
 * 색인·AI 가 읽을 수 있게 행 id → 글자로 뽑아 collections.row_texts 에 둔다.
 */
export function collectionRowTexts(doc: Y.Doc): Record<string, string> {
  const texts: Record<string, string> = {};
  for (const name of Array.from(doc.share.keys())) {
    const match = /^collection-row:(.+):body$/.exec(name);
    if (!match) continue;
    const text = fragmentPlainText(doc.getXmlFragment(name));
    if (text) texts[match[1]] = text;
  }
  return texts;
}

/** 이 기능 전에 저장된 컬렉션의 row_texts 를 채운다 (한 번에 몇 개씩) */
export async function backfillCollectionRowTexts(limit = 20): Promise<number> {
  const result = await pool.query<{ collection_id: string; yjs_state: Buffer }>(
    `SELECT d.collection_id, d.yjs_state FROM collection_documents d JOIN collections c ON c.id = d.collection_id
      WHERE c.row_texts IS NULL LIMIT $1`,
    [limit],
  );
  for (const row of result.rows) {
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, new Uint8Array(row.yjs_state));
      await pool.query("UPDATE collections SET row_texts = $2::jsonb WHERE id = $1", [row.collection_id, JSON.stringify(collectionRowTexts(doc))]);
    } catch (error) {
      console.error(`[collection] ${row.collection_id} 본문 글자 추출 실패:`, error instanceof Error ? error.message : error);
      await pool.query("UPDATE collections SET row_texts = '{}'::jsonb WHERE id = $1", [row.collection_id]);
    } finally {
      doc.destroy();
    }
  }
  return result.rows.length;
}

export async function collectionExists(id: string): Promise<boolean> {
  assertCollectionId(id);
  const result = await pool.query(
    "SELECT 1 FROM collections c JOIN pages p ON p.id = c.owner_page_id WHERE c.id = $1 AND p.deleted_at IS NULL",
    [id],
  );
  return Boolean(result.rowCount);
}

export async function loadCollectionState(id: string): Promise<Uint8Array | null> {
  assertCollectionId(id);
  const result = await pool.query("SELECT yjs_state FROM collection_documents WHERE collection_id = $1", [id]);
  return result.rows[0]?.yjs_state ? new Uint8Array(result.rows[0].yjs_state as Buffer) : null;
}

export async function storeCollectionState(id: string, state: Uint8Array): Promise<void> {
  assertCollectionId(id);
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  const data = readCollectionMap(collectionMap(doc, id));
  const rowTexts = collectionRowTexts(doc);
  doc.destroy();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO collection_documents (collection_id, yjs_state) VALUES ($1, $2)
       ON CONFLICT (collection_id) DO UPDATE SET yjs_state = EXCLUDED.yjs_state, updated_at = NOW()`,
      [id, Buffer.from(state)],
    );
    if (data) await client.query(
      "UPDATE collections SET title = $2, initial_data = $3::jsonb, row_texts = $4::jsonb, updated_at = NOW() WHERE id = $1",
      [id, data.title, JSON.stringify(data), JSON.stringify(rowTexts)],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
