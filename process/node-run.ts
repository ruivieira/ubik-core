/**
 * A `CommandRunner` backed by Node's `child_process`.
 *
 * `run.ts` defines the interface and the failure normalization; it stays
 * runtime-independent. The concrete runners live with their runtime, because a
 * harness, a Next server, and a workflow worker all need the same command
 * semantics but not the same process plumbing:
 *
 *   - Pi extensions pass `ExtensionAPI.exec` (the SDK's own runner);
 *   - the Next app passes its own server-side runner;
 *   - a workflow worker or CLI uses this one.
 *
 * Behavior worth knowing, because workflows depend on it:
 *
 *   - the environment is `process.env` unless the caller supplies a complete
 *     replacement, so a step that needs a filtered environment says so;
 *   - `signal` terminates the child with SIGTERM (a long cluster command must
 *     die when the run is cancelled), and the promise still settles with the
 *     exit code rather than rejecting;
 *   - `input` is written to stdin and stdin is then closed, so a command that
 *     unexpectedly prompts fails instead of waiting on a terminal that is not
 *     there;
 *   - both streams are kept for the result and bounded, so a chatty build cannot
 *     grow the process heap; `onOutput` still sees every chunk.
 */

import { spawn } from "node:child_process";

import type { CommandExecOptions, CommandResult, CommandRunner } from "./run.ts";

/** Default bound for each captured stream; the handler sees everything regardless. */
export const NODE_COMMAND_STREAM_LIMIT = 64 * 1024;

export interface NodeCommandRunnerOptions {
  /** Bytes kept per stream in the returned result. */
  streamLimit?: number;
}

/** Keep the last `limit` bytes: a failure's cause is at the end of the output. */
function tail(text: string, limit: number): string {
  return text.length > limit ? text.slice(text.length - limit) : text;
}

export function nodeCommandRunner(options: NodeCommandRunnerOptions = {}): CommandRunner {
  const streamLimit = options.streamLimit ?? NODE_COMMAND_STREAM_LIMIT;
  return {
    exec(
      command: string,
      args: string[] = [],
      execOptions: CommandExecOptions = {},
    ): Promise<CommandResult> {
      return new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(command, args, {
          cwd: execOptions.cwd,
          env: execOptions.env ?? process.env,
          stdio: [execOptions.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        const capture = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
          const text = chunk.toString("utf8");
          if (stream === "stdout") stdout = tail(stdout + text, streamLimit);
          else stderr = tail(stderr + text, streamLimit);
          execOptions.onOutput?.(stream, text);
        };
        child.stdout?.on("data", capture("stdout"));
        child.stderr?.on("data", capture("stderr"));
        if (execOptions.input !== undefined) {
          child.stdin?.end(execOptions.input);
        }
        const abort = () => child.kill("SIGTERM");
        execOptions.signal?.addEventListener("abort", abort, { once: true });
        const settle = () => execOptions.signal?.removeEventListener("abort", abort);
        child.once("error", (error) => {
          settle();
          rejectPromise(error);
        });
        child.once("close", (code) => {
          settle();
          resolvePromise({ code: code ?? 1, stdout, stderr });
        });
      });
    },
  };
}
