import assert from "node:assert/strict";
import test from "node:test";
import { computePageAccess, type AccessSourceRow } from "./access";

const row = (id: string, parentId: string | null, ownerId: string, share: "view" | "edit" | null = null): AccessSourceRow => ({
  id,
  parentId,
  ownerId,
  ownerName: ownerId.toUpperCase(),
  share,
  deleted: false,
});

// mom: diary(나만) / trip → plan, budget(budget 은 아빠에게 편집으로 따로 공유)
// dad: notes
const rows = [
  row("diary", null, "mom"),
  row("trip", null, "mom", "view"),
  row("plan", "trip", "mom"),
  row("budget", "trip", "mom", "edit"),
  row("notes", null, "dad"),
];

test("owner edits everything in their space", () => {
  const mom = computePageAccess(rows, "mom", true);
  assert.deepEqual([...mom.keys()].sort(), ["budget", "diary", "plan", "trip"]);
  assert.ok([...mom.values()].every((info) => info.level === "edit" && info.own && !info.sharedRoot));
});

test("shared pages: subtree inherits, higher share wins, only the top is a shared root", () => {
  // rows carry dad's shares (share column is per-viewer)
  const dad = computePageAccess(rows, "dad", true);
  assert.equal(dad.has("diary"), false, "private page hidden");
  assert.equal(dad.get("trip")?.level, "view");
  assert.equal(dad.get("trip")?.sharedRoot, true);
  assert.equal(dad.get("trip")?.ownerName, "MOM");
  assert.equal(dad.get("plan")?.level, "view", "child inherits");
  assert.equal(dad.get("plan")?.sharedRoot, false);
  assert.equal(dad.get("budget")?.level, "edit", "child share upgrades");
  assert.equal(dad.get("notes")?.own, true);
});

test("viewer accounts are capped to view; strangers see nothing", () => {
  const dad = computePageAccess(rows, "dad", false);
  assert.equal(dad.get("budget")?.level, "view");
  assert.equal(dad.get("notes")?.level, "view");
  const guestRows = rows.map((r) => ({ ...r, share: null }));
  assert.equal(computePageAccess(guestRows, "guest", true).size, 0);
});

test("edit share on a parent is not downgraded by a view share below", () => {
  const tree = [row("a", null, "mom", "edit"), row("b", "a", "mom", "view")];
  assert.equal(computePageAccess(tree, "dad", true).get("b")?.level, "edit");
});
