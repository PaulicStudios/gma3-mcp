import { test } from "node:test";
import assert from "node:assert/strict";
import { buildResult } from "../src/results.ts";

test("a repeated warning is named once", () => {
  assert.deepEqual(buildResult({ operation: "x", target: {}, steps: [], warnings: ["a", "b", "a"] }).warnings, ["a", "b"]);
});
