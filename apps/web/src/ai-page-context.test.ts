import assert from "node:assert/strict";
import test from "node:test";
import { createDefaultCollectionData } from "@noty/shared/collection-schema";
import { collectionContextText, rowExcerptChars } from "./ai-page-context";
import type { CollectionData } from "@noty/shared/collection-types";

test("collection rows become text with properties and linked page excerpts, newest first", () => {
  const data: CollectionData = {
    ...createDefaultCollectionData("일기"),
    properties: [{ id: "d", name: "날짜", type: "date" as const }],
    rows: [
      { id: "a", title: "일기", values: { d: "2026-12-01" }, linkedPageId: "p1" },
      { id: "b", title: "일기", values: { d: "2026-12-02" }, linkedPageId: "p2" },
      { id: "c", title: "", values: {} },
    ],
  };
  assert.equal(
    collectionContextText(data, { p1: "산책", p2: "독서" }),
    "[컬렉션: 일기] (행 3개)\n- 일기 · 날짜: 2026-12-02\n  본문: 독서\n- 일기 · 날짜: 2026-12-01\n  본문: 산책\n- 제목 없음",
  );
  assert.equal(rowExcerptChars(data), 1200);
  assert.equal(rowExcerptChars({ ...data, rows: [] }), 0);
});
