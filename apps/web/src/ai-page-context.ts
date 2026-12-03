import { collectionRowSummary } from "@noty/shared/collection-context";
import type { CollectionData } from "@noty/shared/collection-types";

const MAX_ROWS = 60;
const EXCERPT_BUDGET = 8000;
const MAX_EXCERPT = 1200;

/** AI 채팅에 넘길 페이지 정보에 컬렉션 행(속성·연결 문서 본문)을 붙일 때, 본문을 몇 자씩 가져올지 */
export function rowExcerptChars(data: CollectionData, rowTexts: Record<string, string> = {}): number {
  const withBody = contextRows(data).filter((row) => row.linkedPageId || rowTexts[row.id]).length;
  return withBody ? Math.min(MAX_EXCERPT, Math.floor(EXCERPT_BUDGET / withBody)) : 0;
}

/** 날짜 속성이 있으면 최근 행부터 (뒤쪽은 서버에서 잘릴 수 있으므로) */
export function contextRows(data: CollectionData) {
  const date = data.properties.find((property) => property.type === "date");
  const rows = date
    ? [...data.rows].sort((a, b) => String(b.values?.[date.id] ?? "").localeCompare(String(a.values?.[date.id] ?? "")))
    : data.rows;
  return rows.slice(0, MAX_ROWS);
}

/** 컬렉션은 블록에 글자가 없어 페이지 본문에서 빠지므로, 행을 글로 풀어 쓴다. bodies: 행 id → 본문 */
export function collectionContextText(data: CollectionData, bodies: Record<string, string>): string {
  const rows = contextRows(data);
  const lines = [`[컬렉션: ${data.title || "컬렉션"}] (행 ${data.rows.length}개${data.rows.length > rows.length ? `, 앞 ${rows.length}개만` : ""})`];
  for (const row of rows) {
    const summary = collectionRowSummary(data.properties, row);
    const excerpt = (bodies[row.id] ?? "").replace(/\s+/g, " ").trim();
    lines.push(`- ${row.title || "제목 없음"}${summary ? ` · ${summary}` : ""}${excerpt ? `\n  본문: ${excerpt}` : ""}`);
  }
  return lines.join("\n");
}
