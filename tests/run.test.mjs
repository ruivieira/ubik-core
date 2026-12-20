import test from "node:test";
import assert from "node:assert/strict";

import { commandDetail, commandFailureMessage, run } from "../dist/process/run.js";

/** A runner that records the last call and answers with one canned result. */
function recordingRunner(result = { code: 0, stdout: "out", stderr: "" }) {
  const calls = [];
  return {
    calls,
    runner: {
      exec(command, args = [], options) {
        calls.push({ command, args, options });
        return Promise.resolve(result);
      },
    },
  };
}

test("the positional shape still reaches the shared run", async () => {
  const { calls, runner } = recordingRunner();
  const controller = new AbortController();

  const result = await run(runner, "git", ["status"], controller.signal, "/tmp", () => {});

  assert.equal(result.stdout, "out");
  assert.deepEqual(calls[0].args, ["status"]);
  assert.equal(calls[0].options.signal, controller.signal);
  assert.equal(calls[0].options.cwd, "/tmp");
  assert.equal(typeof calls[0].options.onOutput, "function");
});

test("the options shape carries env and input the positional shape could not", async () => {
  const { calls, runner } = recordingRunner();

  await run(runner, "kubectl", ["apply", "-f", "-"], {
    env: { KIND_EXPERIMENTAL_PROVIDER: "podman" },
    input: '{"kind":"Namespace"}',
    signal: undefined,
  });

  assert.deepEqual(calls[0].options.env, { KIND_EXPERIMENTAL_PROVIDER: "podman" });
  assert.equal(calls[0].options.input, '{"kind":"Namespace"}');
});

test("a failed command throws by default", async () => {
  const { runner } = recordingRunner({ code: 2, stdout: "", stderr: "boom" });

  await assert.rejects(() => run(runner, "gh", ["api"]), /gh api failed \(exit 2\):\nboom/);
});

test("a caller-supplied error factory decides the error type and wording", async () => {
  class CustomError extends Error {}

  const { runner } = recordingRunner({ code: 1, stdout: "", stderr: "denied" });
  await assert.rejects(
    () =>
      run(runner, "oc", ["apply"], {
        error: (_command, _args, result) => new CustomError(`custom:${result.code}`),
      }),
    (error) => error instanceof CustomError && error.message === "custom:1",
  );
});

test("the error factory receives the command, its args and the result", async () => {
  const { runner } = recordingRunner({ code: 3, stdout: "s", stderr: "e" });
  let seen;
  await assert.rejects(() =>
    run(runner, "kind", ["load"], {
      error: (command, args, result) => {
        seen = { command, args, result };
        return new Error("stop");
      },
    }),
  );
  assert.equal(seen.command, "kind");
  assert.deepEqual(seen.args, ["load"]);
  assert.equal(seen.result.code, 3);
});

test("commandFailureMessage matches the default error text", async () => {
  const result = { code: 4, stdout: "line1", stderr: "line2" };
  const { runner } = recordingRunner(result);

  assert.equal(
    commandFailureMessage("tool", ["a", "b"], result),
    "tool a b failed (exit 4):\nline1\nline2",
  );
  await assert.rejects(() => run(runner, "tool", ["a", "b"]), /tool a b failed \(exit 4\)/);
});

test("commandDetail falls back to the exit code when a command printed nothing", () => {
  assert.equal(commandDetail({ code: 7, stdout: "  ", stderr: "" }), "exit 7");
  assert.equal(commandDetail({ code: 1, stdout: "a", stderr: "b" }), "a\nb");
});

test("no output means no trailing colon in the default message", async () => {
  const { runner } = recordingRunner({ code: 9, stdout: "  ", stderr: "" });

  await assert.rejects(
    () => run(runner, "tool", []),
    (error) => error.message === "tool  failed (exit 9):",
  );
});
