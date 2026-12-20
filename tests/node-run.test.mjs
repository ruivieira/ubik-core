import test from "node:test";
import assert from "node:assert/strict";

import { nodeCommandRunner, NODE_COMMAND_STREAM_LIMIT } from "../dist/process/node-run.js";

test("nodeCommandRunner captures stdout, stderr and the exit code", async () => {
  const result = await nodeCommandRunner().exec(process.execPath, [
    "-e",
    "process.stdout.write('out'); process.stderr.write('err')",
  ]);
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "out");
  assert.equal(result.stderr, "err");
});

test("nodeCommandRunner writes input to stdin and closes it", async () => {
  const result = await nodeCommandRunner().exec(
    process.execPath,
    ["-e", "process.stdin.pipe(process.stdout)"],
    { input: "hello" },
  );
  assert.equal(result.stdout, "hello");
});

test("nodeCommandRunner keeps only the tail of each stream in the result", async () => {
  const result = await nodeCommandRunner({ streamLimit: 5 }).exec(process.execPath, [
    "-e",
    "process.stdout.write('abcdefghij')",
  ]);
  assert.equal(result.stdout, "fghij");
  assert.equal(NODE_COMMAND_STREAM_LIMIT, 64 * 1024);
});

test("nodeCommandRunner reports a non-zero exit without rejecting", async () => {
  const result = await nodeCommandRunner().exec(process.execPath, ["-e", "process.exit(3)"]);
  assert.equal(result.code, 3);
});
