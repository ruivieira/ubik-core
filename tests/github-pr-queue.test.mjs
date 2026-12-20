import test from "node:test";
import assert from "node:assert/strict";
import { Github } from "../dist/git/github.js";

test("reviewRequestedOnly returns assigned review requests without authored/thread queries", async () => {
  const commands = [];
  const runner = {
    async exec(command, args = []) {
      commands.push([command, ...args]);
      if (args[0] === "api" && args[1] === "user") {
        return { code: 0, stdout: JSON.stringify({ login: "reviewer" }), stderr: "" };
      }
      if (args[0] === "search" && args[2] === "--review-requested") {
        return {
          code: 0,
          stdout: JSON.stringify([{
            repository: { nameWithOwner: "example/repo" },
            number: 42,
            title: "Change",
            url: "https://github.com/example/repo/pull/42",
            isDraft: false,
            updatedAt: "2026-05-02T12:00:00Z",
          }]),
          stderr: "",
        };
      }
      throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
    },
  };

  const result = await Github.prQueue(runner, { reviewRequestedOnly: true });
  assert.equal(result.viewer.login, "reviewer");
  assert.equal(result.coverage.complete, true);
  assert.deepEqual(result.pullRequests.map(({ url, sourceQueue }) => ({ url, sourceQueue })), [{
    url: "https://github.com/example/repo/pull/42",
    sourceQueue: ["review-request"],
  }]);
  assert.equal(commands.filter((args) => args[0] === "gh" && args[1] === "search").length, 1);
  assert.equal(commands.some((args) => args[1] === "api" && args[2] === "graphql"), false);
});
