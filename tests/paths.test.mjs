import test from "node:test";
import assert from "node:assert/strict";
import { expandHomePath } from "../dist/paths.js";

test("expandHomePath expands ~ and ~/prefix, leaving other paths untouched", () => {
  assert.equal(expandHomePath("~", "/home/tester"), "/home/tester");
  assert.equal(expandHomePath("~/data", "/home/tester"), "/home/tester/data");
  assert.equal(expandHomePath("/abs/~/path", "/home/tester"), "/abs/~/path");
  assert.equal(expandHomePath("relative~/path", "/home/tester"), "relative~/path");
});
