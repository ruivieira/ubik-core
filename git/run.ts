/**
 * The one way the git modules run git: a shared environment, a throwing
 * wrapper for the steps that must succeed, and a result-shaped wrapper for the
 * probes whose failure is an answer.
 *
 * The environment matters as much as the wrappers. Git prompts for
 * credentials on a terminal and pages long output; a tool session has
 * neither, so GIT_TERMINAL_PROMPT=0 turns a would-be hang into a fast
 * failure and the pager variables keep captured output unpagged. Every git
 * command through this module gets that environment — which is what the
 * reference-tree module always did on its own, and what the clone and
 * pull-request modules now share instead of leaving a `git clone` of a
 * private repo waiting on a prompt no one will answer.
 *
 * Like `Github` in `github.ts`, `Git` is a namespace, not a client: every
 * operation is static and takes the `CommandRunner` it should use, so the
 * caller owns the transport and the tests supply a fake.
 */

import { lstat } from "node:fs/promises";

import { run, type CommandOutputHandler, type CommandRunner } from "../process/run.ts";

export interface GitResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
}

export class Git {
  private constructor() {}

  /** The environment every git command here runs with. */
  static environment(): Record<string, string> {
    // Only defined entries: a spawn environment turns an `undefined` value into the
    // string "undefined", which for a variable like GIT_DIR would be worse than
    // absent.
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(process.env)) {
      if (typeof value === "string") env[name] = value;
    }
    // Never prompt on a terminal that is not there, and never page a captured
    // command.
    env.GIT_TERMINAL_PROMPT = "0";
    env.GIT_PAGER = "cat";
    env.PAGER = "cat";
    return env;
  }

  /** Run git and return its stdout; a non-zero exit throws from `run`. */
  static async run(
    runner: CommandRunner,
    args: string[],
    options: { signal?: AbortSignal; cwd?: string; onOutput?: CommandOutputHandler } = {},
  ): Promise<string> {
    const { stdout } = await run(runner, "git", args, {
      signal: options.signal,
      cwd: options.cwd,
      onOutput: options.onOutput,
      env: Git.environment(),
    });
    return stdout;
  }

  /** Run git, keeping the exit status instead of throwing: a probe answers no. */
  static async try(
    runner: CommandRunner,
    args: string[],
    options: { cwd?: string; signal?: AbortSignal } = {},
  ): Promise<GitResult> {
    let result;
    try {
      result = await runner.exec("git", args, {
        cwd: options.cwd,
        signal: options.signal,
        env: Git.environment(),
      });
    } catch (error) {
      // A spawn failure is a failed command, not an exception: no `git` on PATH, or
      // a checkout directory that vanished between two calls. Every caller records
      // a per-checkout outcome, and none of them should abort the whole tree; the
      // flow's first step checks `git --version` separately, so a missing binary is
      // still reported once, clearly.
      return {
        ok: false,
        code: 1,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
      };
    }
    return {
      ok: result.code === 0,
      code: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  }

  /** Whether a path exists, without throwing on the absent case. */
  static async pathExists(path: string): Promise<boolean> {
    try {
      await lstat(path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  /**
   * Whether a name is a plain git branch name: not an option (`-` prefix), not
   * padded, not a range (`..`), and whitespace-free. The union of the checks the
   * clone and reference-tree modules each used to spell out slightly
   * differently; each caller keeps its own error message, so only the rejected
   * set grows — strictly safer, since every extra rejection is a name that would
   * have reached git's argv and failed there, or been interpreted as one.
   */
  static isPlainBranchName(branch: string): boolean {
    return !(
      branch.startsWith("-") ||
      branch.trim() !== branch ||
      branch.includes("..") ||
      /\s/.test(branch)
    );
  }
}
