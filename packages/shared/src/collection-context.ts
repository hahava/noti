import { MULTI_VALUE_SEPARATOR } from "./collection-schema";
import type { CollectionProperty, CollectionRow } from "./collection-types";

/**
 * 컬렉션 행의 속성을 AI 가 읽을 한 줄로 만든다. 날짜·상태 같은 값은 컬렉션에만 있고
 * 연결된 문서 본문에는 없어서, 색인·AI 채팅에 넘길 때 이 줄을 함께 붙인다.
 * 관계형·롤업·수식은 다른 행이나 계산이 필요해 뺀다.
 */
export function collectionRowSummary(properties: readonly CollectionProperty[], row: CollectionRow): string {
  const parts: string[] = [];
  for (const property of properties) {
    if (property.type === "relation" || property.type === "rollup" || property.type === "formula") continue;
    const raw = row.values?.[property.id];
    if (raw === undefined || raw === "") continue;
    if (property.type === "checkbox") {
      parts.push(`${property.name}: ${raw === true || raw === "true" ? "예" : "아니오"}`);
      continue;
    }
    const text = String(raw).split(MULTI_VALUE_SEPARATOR).filter(Boolean).join(", ").replace(/\s+/g, " ").trim();
    if (text) parts.push(`${property.name}: ${text.slice(0, 200)}`);
  }
  return parts.join(" · ");
}
