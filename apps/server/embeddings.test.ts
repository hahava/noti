import assert from "node:assert/strict";
import test from "node:test";
import * as Y from "yjs";
import { collectionRowTexts } from "./collection-db";
import { chunkPage, collectionTextSections, rowContextLine } from "./embeddings";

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

test("side-panel row bodies are extracted from the collection doc and indexed per row", () => {
  const doc = new Y.Doc();
  // BlockNote 구조: blockGroup > blockContainer > paragraph > text
  const fragment = doc.getXmlFragment("collection-row:row-1:body");
  const group = new Y.XmlElement("blockGroup");
  fragment.insert(0, [group]);
  for (const line of ["12월의 첫날이다.", "산책을 했다."]) {
    const container = new Y.XmlElement("blockContainer");
    const paragraph = new Y.XmlElement("paragraph");
    paragraph.insert(0, [new Y.XmlText(line)]);
    container.insert(0, [paragraph]);
    group.insert(group.length, [container]);
  }
  doc.getXmlFragment("collection-row:row-2:body"); // 빈 본문은 빠진다
  const texts = collectionRowTexts(doc);
  assert.deepEqual(texts, { "row-1": "12월의 첫날이다.\n산책을 했다." });

  const sections = collectionTextSections("일기", [
    {
      collection: "컬렉션",
      properties: [{ id: "d", name: "날짜", type: "date" }],
      rows: [{ id: "row-1", title: "일기", values: { d: "2026-12-01" } }, { id: "row-2", title: "빈 행" }],
      texts,
    },
  ]);
  assert.deepEqual(sections, [{ context: "일기 > 컬렉션 > 일기\n[컬렉션 항목] 날짜: 2026-12-01", text: "12월의 첫날이다.\n산책을 했다." }]);
  const chunks = chunkPage("일기", [], new Map(), "", sections);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].content, "일기 > 컬렉션 > 일기\n[컬렉션 항목] 날짜: 2026-12-01\n12월의 첫날이다.\n산책을 했다.");
});
