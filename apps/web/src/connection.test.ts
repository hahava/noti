import assert from "node:assert/strict";
import test from "node:test";
import { connectionState, markDown, markGaveUp, markUp, onReconnect, reconnectNow } from "./connection";

test("connection: offline while any source is down; give-up clears on recovery or manual reconnect", () => {
  assert.deepEqual(connectionState(), { offline: false, gaveUp: false });
  markDown("a");
  markDown("b");
  markUp("a");
  assert.equal(connectionState().offline, true);
  markGaveUp();
  assert.equal(connectionState().gaveUp, true);

  let calls = 0;
  const off = onReconnect(() => calls++);
  reconnectNow();
  assert.equal(calls, 1);
  assert.deepEqual(connectionState(), { offline: true, gaveUp: false });
  off();

  markGaveUp();
  markUp("b");
  assert.deepEqual(connectionState(), { offline: false, gaveUp: false });
});
