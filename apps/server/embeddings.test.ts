import assert from "node:assert/strict";
import test from "node:test";
import { chunkPage, rowContextLine } from "./embeddings";

test("collection row info is attached to every chunk of the linked page", () => {
  const line = rowContextLine({
    collection: "컬렉션",
    ownerTitle: "일기",
    properties: [{ id: "d", name: "날짜", type: "date" }],
    row: { id: "r", title: "일기", values: { d: "2026-12-01" } },
  });
  assert.equal(line, "[컬렉션 항목: 일기 › 컬렉션] 날짜: 2026-12-01");
  assert.equal(rowContextLine(null), "");

  const blocks = [{ id: "b1", type: "paragraph", content: [{ type: "text", text: "산책을 했다" }] }];
  const [chunk] = chunkPage("일기", blocks, new Map(), line);
  assert.equal(chunk.content, `일기\n${line}\n산책을 했다`);
  // 본문이 비어도 행 정보로 찾을 수 있다
  assert.equal(chunkPage("", [], new Map(), line)[0].content, `제목 없는 문서\n${line}`);
  // 행이 아니면 예전과 같다
  assert.equal(chunkPage("일기", blocks)[0].content, "일기\n산책을 했다");
});
