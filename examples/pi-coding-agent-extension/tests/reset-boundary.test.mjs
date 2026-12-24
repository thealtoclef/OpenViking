import test from "node:test";
import assert from "node:assert/strict";
import { latestResetBoundary } from "../lib/reset-boundary.mjs";

const entry = (id, type = "message") => ({ id, type });

test("finds the newest marker with its index", () => {
  assert.deepEqual(
    latestResetBoundary([entry("a"), entry("c1", "reset_boundary"), entry("b")]),
    { id: "c1", index: 1 },
  );
  assert.deepEqual(
    latestResetBoundary([entry("c1", "reset_boundary"), entry("c2", "reset_boundary")]),
    { id: "c2", index: 1 },
  );
});

test("a branch without a marker reports none and no index", () => {
  assert.deepEqual(latestResetBoundary([entry("a")]), { id: null, index: -1 });
  assert.deepEqual(latestResetBoundary([]), { id: null, index: -1 });
  assert.deepEqual(latestResetBoundary(undefined), { id: null, index: -1 });
});
