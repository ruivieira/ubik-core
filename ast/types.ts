/**
 * Types for the ast-grep-backed AST module.
 *
 * ast-grep (https://ast-grep.github.io) is the engine: tree-sitter parsing,
 * pattern rules and structural search. These types describe the normalised
 * findings the `Ast` class returns after running `ast-grep scan --json` or
 * `ast-grep run --json` — the wire format is stable regardless of how the
 * CLI formats its own output.
 */

/** ast-grep rule severities, in ascending order of concern. */
export type AstSeverity = "error" | "warning" | "info" | "hint";

/** One rule finding or syntax error, normalised from ast-grep JSON output. */
export interface AstFinding {
  /** Rule id, e.g. `py-bare-except` or `syntax-error.Rust`. */
  rule: string;
  severity: AstSeverity;
  /** Path relative to the scanned root. */
  file: string;
  /** 1-based line range of the matched node. */
  lineStart: number;
  lineEnd: number;
  /** The rule's `message`, or a default for syntax errors. */
  message: string;
  /** First line of the matched text, capped in length. */
  preview: string;
}

/** Result of `Ast.scan`: pattern-rule findings plus tree-sitter syntax errors. */
export interface AstScanResult {
  schema: "ast-scan-v1";
  /** Resolved root the scan ran against. */
  root: string;
  /** Resolved inputs (files or directories), root-relative in `file` fields. */
  paths: string[];
  /** Number of rule documents applied (syntax + starter + user). */
  ruleCount: number;
  /** Pattern-rule findings, sorted by file then line. */
  findings: AstFinding[];
  /** Tree-sitter ERROR-node findings from the built-in syntax rules. */
  syntaxErrors: AstFinding[];
  /** True when the result was capped at the maximum finding count. */
  truncated: boolean;
}

/** One declaration entry in a file skeleton. */
export interface AstSkeletonEntry {
  /** Rule id, encoding the declaration kind: `skeleton.function_item`. */
  rule: string;
  /** First line of the declaration (the signature), capped in length. */
  firstLine: string;
  /** 1-based line range of the declaration, for targeted reads. */
  lineStart: number;
  lineEnd: number;
}

/** Skeleton of one file: its declarations with exact line ranges. */
export interface AstSkeletonFile {
  /** Path relative to the root. */
  file: string;
  /** ast-grep language name, e.g. `Rust`. */
  language: string;
  entryCount: number;
  entries: AstSkeletonEntry[];
}

/** Result of `Ast.skeleton`: declaration indexes for the requested files. */
export interface AstSkeletonResult {
  schema: "ast-skeleton-v1";
  root: string;
  files: AstSkeletonFile[];
  truncated: boolean;
}

/** One structural pattern match from `Ast.query`. */
export interface AstQueryMatch {
  /** Path relative to the root. */
  file: string;
  lineStart: number;
  lineEnd: number;
  /** Matched text, first line, capped in length. */
  preview: string;
}

/** Result of `Ast.query`: structural matches for an ast-grep pattern. */
export interface AstQueryResult {
  schema: "ast-query-v1";
  root: string;
  pattern: string;
  /** Explicit ast-grep language, when the caller pinned one. */
  language?: string;
  paths: string[];
  matchCount: number;
  matches: AstQueryMatch[];
  truncated: boolean;
}

/** Constructor options for `Ast`: the transport and binary resolution inputs. */
export interface AstOptions {
  /** Runs the ast-grep binary; the caller owns the transport. */
  runner: import("../process/run.ts").CommandRunner;
  /**
   * Explicit ast-grep binary, skipping resolution. When omitted the binary
   * is resolved lazily on first use and cached for the instance's lifetime.
   */
  astGrep?: string;
  /** Environment used for binary resolution; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Home directory used for binary resolution; defaults to `os.homedir()`. */
  home?: string;
}

/** Per-call input for `Ast.scan`. */
export interface AstScanInput {
  /** Root the paths resolve against; `~` is expanded. */
  root: string;
  /** Files or directories to scan, root-relative or absolute. Defaults to the root. */
  paths?: string[];
  /** Directory of extra `*.yaml` rule files to apply. */
  rulesDir?: string;
  /** Include the built-in syntax-error and starter rules. Default true. */
  builtinRules?: boolean;
  signal?: AbortSignal;
}

/** Per-call input for `Ast.skeleton`. */
export interface AstSkeletonInput {
  /** Root the paths resolve against; `~` is expanded. */
  root: string;
  /** Files to skeletonise (directories are walked). */
  paths: string[];
  signal?: AbortSignal;
}

/** Per-call input for `Ast.query`. */
export interface AstQueryInput {
  /** Tree to search; `~` is expanded. */
  root: string;
  /** ast-grep pattern, e.g. `func $$$F($$$) { $$$ }`. */
  pattern: string;
  /** Pin the ast-grep language instead of relying on file-extension inference. */
  language?: string;
  /** Files or directories to search. Defaults to the root. */
  paths?: string[];
  /** Maximum matches returned (default 100). */
  limit?: number;
  signal?: AbortSignal;
}

/** Options for `Ast.resolveBinary`. */
export interface AstResolveBinaryOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
}
