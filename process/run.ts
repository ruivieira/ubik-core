export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type CommandOutputStream = "stdout" | "stderr";
export type CommandOutputHandler = (stream: CommandOutputStream, chunk: string) => void;

export interface CommandExecOptions {
  cwd?: string;
  signal?: AbortSignal;
  /**
   * Complete environment for the child, replacing the process environment. A
   * caller that wants to extend it starts from `process.env` and adds its own
   * variables on top.
   */
  env?: Record<string, string>;
  onOutput?: CommandOutputHandler;
  /**
   * Text written to the process's stdin, which is then closed. Closing it even
   * when there is nothing to write keeps a command that unexpectedly prompts
   * from waiting forever on an interactive terminal that does not exist.
   */
  input?: string;
}

export interface CommandRunner {
  exec(command: string, args?: string[], options?: CommandExecOptions): Promise<CommandResult>;
}

/**
 * Everything a caller may vary about one command, plus the two things a harness needs
 * that the child process does not: which error to throw and how to word a failure.
 *
 * This is the single options object both `run` shapes accept. A harness that has its own
 * error type passes `error`, so a failed command is reported the way the rest of its
 * failures are; a library that has none leaves it out and gets a plain `Error`.
 */
export interface RunOptions extends CommandExecOptions {
  /** Builds the error thrown for a failed command, from the command, its args and result. */
  error?: (command: string, args: readonly string[], result: CommandResult) => Error;
}

function commandOutput(stdout: string, stderr: string): string {
  return [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
}

/**
 * A failed command's output as one line-ready detail, falling back to its exit code.
 *
 * Use this wherever a checked result is turned into a report or an error suffix: a command
 * that failed silently still has to say *something*, and `exit N` is what every caller here
 * expects. `commandFailureMessage` keeps its own join because a default error message that
 * printed `exit N` twice would be noise.
 */
export function commandDetail(result: CommandResult): string {
  return commandOutput(result.stdout, result.stderr) || `exit ${result.code}`;
}

/** The message a failed command reports when the caller supplies no formatter. */
export function commandFailureMessage(
  command: string,
  args: readonly string[],
  result: CommandResult,
): string {
  const output = commandOutput(result.stdout, result.stderr);
  return `${command} ${args.join(" ")} failed (exit ${result.code}):${output ? `\n${output}` : ""}`;
}

/** `options` from either a `RunOptions` object or the legacy positional arguments. */
function normalizeRunOptions(
  signalOrOptions: AbortSignal | RunOptions | undefined,
  cwd?: string,
  onOutput?: CommandOutputHandler,
): RunOptions {
  if (signalOrOptions === undefined || isAbortSignal(signalOrOptions)) {
    return {
      ...(signalOrOptions ? { signal: signalOrOptions } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(onOutput !== undefined ? { onOutput } : {}),
    };
  }
  return signalOrOptions;
}

function isAbortSignal(value: AbortSignal | RunOptions): value is AbortSignal {
  return typeof (value as AbortSignal).aborted === "boolean";
}

/**
 * Execute a command through an injected runner and normalize command failures.
 *
 * Two call shapes reach the same behavior: `run(runner, cmd, args, options)`, where
 * `options` carries a signal, cwd, env, input, output handler and error factory; and the
 * original `run(runner, cmd, args, signal?, cwd?, onOutput?)`, kept so a caller that only
 * needs a signal and a working directory reads the same as before. Both throw on a
 * non-zero exit and return the result otherwise.
 */
export function run(
  runner: CommandRunner,
  command: string,
  args?: string[],
  signal?: AbortSignal,
  cwd?: string,
  onOutput?: CommandOutputHandler,
): Promise<CommandResult>;
export function run(
  runner: CommandRunner,
  command: string,
  args?: string[],
  options?: RunOptions,
): Promise<CommandResult>;
export async function run(
  runner: CommandRunner,
  command: string,
  args: string[] = [],
  signalOrOptions?: AbortSignal | RunOptions,
  cwd?: string,
  onOutput?: CommandOutputHandler,
): Promise<CommandResult> {
  const options = normalizeRunOptions(signalOrOptions, cwd, onOutput);
  const { error, ...execOptions } = options;
  const result = await runner.exec(command, args, execOptions);
  if (result.code !== 0) {
    throw (error ?? defaultFailure)(command, args, result);
  }
  return result;
}

function defaultFailure(command: string, args: readonly string[], result: CommandResult): Error {
  return new Error(commandFailureMessage(command, args, result));
}
