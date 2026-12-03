import assert from "node:assert/strict";
import test from "node:test";
import { collectionRowSummary } from "./collection-context";
import { MULTI_VALUE_SEPARATOR } from "./collection-schema";
import type { CollectionProperty } from "./collection-types";

test("collectionRowSummary lists plain property values and skips computed ones", () => {
  const properties: CollectionProperty[] = [
    { id: "d", name: "날짜", type: "date" },
    { id: "t", name: "태그", type: "multi_select" },
    { id: "c", name: "운동", type: "checkbox" },
    { id: "f", name: "점수", type: "formula", formula: "1" },
    { id: "e", name: "메모", type: "text" },
  ];
  const row = { id: "r", title: "일기", values: { d: "2026-12-01", t: `회고${MULTI_VALUE_SEPARATOR}가족`, c: false, f: "9", e: "" } };
  assert.equal(collectionRowSummary(properties, row), "날짜: 2026-12-01 · 태그: 회고, 가족 · 운동: 아니오");
  assert.equal(collectionRowSummary(properties, { id: "x", title: "" }), "");
});
