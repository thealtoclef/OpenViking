import test from "node:test";
import assert from "node:assert/strict";
import { isSubagent } from "../lib/host-adapter.mjs";

test("a spawned session is detected by identity kind, not depth", () => {
  assert.equal(isSubagent({ agent: { kind: "sub", depth: 0 } }), true, "/tan clones are depth 0");
  assert.equal(isSubagent({ agent: { kind: "sub", depth: 3 } }), true);
  assert.equal(isSubagent({ agent: { kind: "main", depth: 0 } }), false);
});

test("a host without agent identity is never a subagent", () => {
  // pi has no agent identity and no subagents; treating it as one would disable
  // the extension outright.
  assert.equal(isSubagent(undefined), false);
  assert.equal(isSubagent({}), false);
  assert.equal(isSubagent({ agent: {} }), false);
});
