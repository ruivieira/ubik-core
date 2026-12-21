/**
 * ast-grep-backed AST operations: rule scans, syntax checks, file skeletons
 * and structural queries.
 *
 * ast-grep (https://ast-grep.github.io) is the engine: tree-sitter parsing,
 * YAML pattern rules and structural search over code in any grammar it
 * ships. `Ast` owns the small amount of policy a caller needs on top:
 *
 *   - resolving the `ast-grep` binary (env override, PATH, common slots);
 *   - the built-in rule set: tree-sitter syntax-error rules per language,
 *     declaration-skeleton rules per language, and a small starter set of
 *     review rules;
 *   - running `ast-grep scan`/`run` with `--inline-rules`, so no project
 *     configuration ever has to exist in the scanned tree;
 *   - normalising the JSON output into stable, root-relative results.
 *
 * `Ast` is a client, not a static namespace: it is constructed with the
 * `CommandRunner` that executes the binary (and optionally an explicit
 * binary path, environment and home directory), resolves the binary lazily
 * once, and offers `scan`, `skeleton` and `query` per call. Everything is
 * read-only — ast-grep never writes the scanned tree.
 *
 * Design notes, validated against ast-grep 0.51.4:
 *
 *   - `scan --inline-rules <yaml>` takes multiple rule documents separated
 *     by `---`, and positional paths, so the rules never touch disk and the
 *     target tree stays untouched. `--rule` (single file) exists but would
 *     need one invocation per rule.
 *   - `scan` exits 1 when error-severity findings exist. That is data, not
 *     a command failure: only other exit codes (rule parse errors, missing
 *     paths) are surfaced as errors.
 *   - Tree-sitter syntax errors are reported with a `kind: ERROR` rule per
 *     language, one rule document per language, with rule ids like
 *     `syntax-error.Rust` so they can be split from pattern findings.
 *   - A `rulesDir` is read and concatenated into the same `--inline-rules`
 *     text. Rule files containing a `---` separator inside a pattern string
 *     cannot be supported this way; keep such rules in an ast-grep project
 *     config and run `ast-grep scan` directly.
 *
 * Contract
 * --------
 * input   a `CommandRunner` in `AstOptions`, plus per-call inputs carrying
 *         a root and root-relative paths. Paths that escape the root are
 *         refused. Nothing here reads files beyond the ast-grep binary
 *         lookup and the optional `rulesDir`.
 * output  either a normalised result, or a thrown `Error`. Findings are
 *         root-relative so host-absolute paths never escape the call.
 * secrets no credentials are read, logged or returned; only the ast-grep
 *         binary and the scanned tree are touched.
 */

import { constants } from "node:fs";
import { access, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";

import { expandHomePath } from "../paths.ts";
import type { CommandResult, CommandRunner } from "../process/run.ts";

import type {
  AstFinding,
  AstOptions,
  AstQueryInput,
  AstQueryMatch,
  AstQueryResult,
  AstResolveBinaryOptions,
  AstScanInput,
  AstScanResult,
  AstSeverity,
  AstSkeletonEntry,
  AstSkeletonFile,
  AstSkeletonInput,
  AstSkeletonResult,
} from "./types.ts";

export type {
  AstFinding,
  AstOptions,
  AstQueryInput,
  AstQueryMatch,
  AstQueryResult,
  AstResolveBinaryOptions,
  AstScanInput,
  AstScanResult,
  AstSeverity,
  AstSkeletonEntry,
  AstSkeletonFile,
  AstSkeletonInput,
  AstSkeletonResult,
} from "./types.ts";

/** Rule-id prefix marking the built-in syntax-error rules. */
export const SYNTAX_ERROR_RULE_PREFIX = "syntax-error";
/** Rule-id prefix marking the built-in skeleton rules. */
export const SKELETON_RULE_PREFIX = "skeleton";

/** Hard caps keeping one result bounded. */
export const AST_MAX_PATHS = 200;
export const AST_MAX_FINDINGS = 200;
export const AST_MAX_ENTRIES_PER_FILE = 400;
export const AST_MAX_MATCHES = 200;
export const AST_MAX_PATTERN_CHARS = 4000;
export const AST_MAX_QUERY_LIMIT = 500;
export const AST_DEFAULT_QUERY_LIMIT = 100;
const PREVIEW_CHARS = 160;

/** Env var overriding the ast-grep binary location. */
export const AST_GREP_BIN_ENV = "AST_GREP_BIN";
/** The binary this module wraps. */
export const AST_BINARY_NAME = "ast-grep";

/**
 * ast-grep language per file extension. Everything else falls back to
 * ast-grep's own inference (which needs the language to be unambiguous).
 */
const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ".rs": "Rust",
  ".go": "Go",
  ".py": "Python",
  ".ts": "TypeScript",
  ".tsx": "TSX",
  ".mts": "TypeScript",
  ".cts": "TypeScript",
  ".js": "JavaScript",
  ".jsx": "JavaScript",
  ".mjs": "JavaScript",
  ".cjs": "JavaScript",
  ".java": "Java",
  ".kt": "Kotlin",
  ".swift": "Swift",
  ".rb": "Ruby",
  ".c": "C",
  ".h": "C",
  ".cc": "Cpp",
  ".cpp": "Cpp",
  ".cxx": "Cpp",
  ".hpp": "Cpp",
  ".cs": "CSharp",
  ".lua": "Lua",
  ".scala": "Scala",
  ".dart": "Dart",
};

/** Languages with a built-in `kind: ERROR` syntax rule. */
export const AST_SYNTAX_LANGUAGES = [
  "Rust",
  "Go",
  "Python",
  "TypeScript",
  "TSX",
  "JavaScript",
  "Java",
  "C",
  "Cpp",
] as const;

/** Declaration kinds per language for the skeleton rules. */
export const AST_SKELETON_KINDS: Record<string, string[]> = {
  Rust: ["function_item", "struct_item", "enum_item", "trait_item", "impl_item"],
  Go: ["function_declaration", "method_declaration", "type_declaration"],
  Python: ["function_definition", "class_definition"],
  TypeScript: [
    "function_declaration",
    "class_declaration",
    "method_definition",
    "interface_declaration",
    "type_alias_declaration",
    "abstract_class_declaration",
  ],
  TSX: [
    "function_declaration",
    "class_declaration",
    "method_definition",
    "interface_declaration",
    "type_alias_declaration",
  ],
  JavaScript: ["function_declaration", "class_declaration", "method_definition"],
  Java: ["class_declaration", "method_declaration", "record_declaration", "interface_declaration"],
  Kotlin: ["function_declaration", "class_declaration", "object_declaration"],
  Swift: ["function_declaration", "class_declaration", "struct_declaration", "protocol_declaration"],
  Ruby: ["method", "class", "module"],
};

/**
 * The starter review rules: deterministic findings a review pre-pass should
 * surface without any project setup. Intentionally small — callers point
 * `rulesDir` at their own rule set for anything more.
 */
export const AST_STARTER_RULES = [
  `id: py-bare-except
language: Python
severity: warning
message: bare except swallows all errors, including KeyboardInterrupt
rule:
  kind: except_clause
  not:
    has:
      kind: identifier`,
  `id: py-broad-except
language: Python
severity: info
message: catching Exception hides unexpected failures; catch the narrowest error raised here
rule:
  kind: except_clause
  has:
    pattern: Exception`,
  `id: go-fmt-print
language: Go
severity: hint
message: fmt.Print in committed code is usually debug residue
rule:
  any:
    - pattern: fmt.Print($$$)
    - pattern: fmt.Println($$$)
    - pattern: fmt.Printf($$$)
  not:
    inside:
      stopBy: end
      kind: function_declaration
      has:
        kind: identifier
        text: Test`,
];

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Syntax-error rule for one language (`kind: ERROR`, error severity). */
export function syntaxErrorRule(language: string): string {
  return `id: ${SYNTAX_ERROR_RULE_PREFIX}.${language}
language: ${language}
severity: error
message: tree-sitter could not parse this construct
rule:
  kind: ERROR`;
}

/** One skeleton rule document for one declaration kind. */
export function skeletonRule(language: string, kind: string): string {
  return `id: ${SKELETON_RULE_PREFIX}.${kind}
language: ${language}
severity: info
message: ${kind}
rule:
  kind: ${kind}`;
}

/** ast-grep language for a file path, or undefined when unknown. */
export function languageForPath(path: string): string | undefined {
  const name = path.toLowerCase();
  const dot = name.lastIndexOf(".");
  if (dot < 0) return undefined;
  return LANGUAGE_BY_EXTENSION[name.slice(dot)];
}

/** True when the path's last segment has a file extension at all. */
function hasExtension(path: string): boolean {
  const name = path.replace(/\/+$/, "").split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1;
}

/** The syntax-error rules for the languages present in `paths`. */
export function syntaxRulesForPaths(paths: string[]): string[] {
  const languages = new Set<string>();
  let sawExtensionless = false;
  for (const path of paths) {
    const language = languageForPath(path);
    if (language && (AST_SYNTAX_LANGUAGES as readonly string[]).includes(language)) {
      languages.add(language);
    } else if (!language && !hasExtension(path)) {
      // A directory or extensionless path: ast-grep decides per file, so
      // include every language with a built-in rule and let non-matching
      // rules simply not fire.
      sawExtensionless = true;
    }
  }
  if (sawExtensionless) {
    for (const language of AST_SYNTAX_LANGUAGES) languages.add(language);
  }
  return [...languages].sort().map(syntaxErrorRule);
}

/** The skeleton rules for the languages present in `paths`. */
export function skeletonRulesForPaths(paths: string[]): string[] {
  const languages = new Set<string>();
  let sawExtensionless = false;
  for (const path of paths) {
    const language = languageForPath(path);
    if (language && AST_SKELETON_KINDS[language]) {
      languages.add(language);
    } else if (!language && !hasExtension(path)) {
      sawExtensionless = true;
    }
  }
  if (sawExtensionless) {
    for (const language of Object.keys(AST_SKELETON_KINDS)) languages.add(language);
  }
  const rules: string[] = [];
  for (const language of [...languages].sort()) {
    for (const kind of AST_SKELETON_KINDS[language]) rules.push(skeletonRule(language, kind));
  }
  return rules;
}

// ---------------------------------------------------------------------------
// Binary resolution
// ---------------------------------------------------------------------------

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    const info = await stat(path);
    return info.isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve the ast-grep binary: env override, PATH, then common slots.
 *
 * The env override is `AST_GREP_BIN` and the searched slots are generic
 * per-user locations (`~/.local/bin`, `~/.cargo/bin`, `~/bin`) — nothing
 * about a particular host is hardcoded.
 */
export async function resolveAstGrepBinary(
  options: AstResolveBinaryOptions = {},
): Promise<string> {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();

  const configured = env[AST_GREP_BIN_ENV];
  if (configured && (await isExecutable(configured))) return configured;

  const searched: string[] = [];
  for (const directory of (env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, AST_BINARY_NAME);
    searched.push(candidate);
    if (await isExecutable(candidate)) return candidate;
  }

  for (const candidate of [
    join(home, ".local", "bin", AST_BINARY_NAME),
    join(home, ".cargo", "bin", AST_BINARY_NAME),
    join(home, "bin", AST_BINARY_NAME),
  ]) {
    searched.push(candidate);
    if (await isExecutable(candidate)) return candidate;
  }

  throw new Error(
    `${AST_BINARY_NAME} was not found. Install it from https://ast-grep.github.io ` +
      `(release binary into ~/.local/bin), or set ${AST_GREP_BIN_ENV}. ` +
      `Searched: ${searched.length ? searched.join(", ") : "(empty PATH)"}`,
  );
}

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

function assertRoot(root: unknown): string {
  if (typeof root !== "string" || !root.trim()) throw new Error("root must be a non-empty string");
  if (root.includes("\u0000")) throw new Error("root must not contain NUL characters");
  return resolve(expandHomePath(root.trim()));
}

function assertPathList(paths: unknown, label: string): string[] {
  if (paths === undefined || paths === null) return [];
  if (!Array.isArray(paths)) throw new Error(`${label} must be an array of strings`);
  if (paths.length > AST_MAX_PATHS) {
    throw new Error(`${label} must hold at most ${AST_MAX_PATHS} paths`);
  }
  return paths.map((path) => {
    if (typeof path !== "string" || !path.trim()) {
      throw new Error(`${label} entries must be non-empty strings`);
    }
    if (path.includes("\u0000")) throw new Error(`${label} entries must not contain NUL characters`);
    return path.trim();
  });
}

/** Resolve each input path against the root, refusing escapes. */
function resolveInputs(root: string, paths: string[]): string[] {
  if (!paths.length) return [root];
  const resolved: string[] = [];
  for (const path of paths) {
    const absolute = isAbsolute(path) ? resolve(path) : resolve(root, path);
    if (absolute !== root && !absolute.startsWith(root + sep)) {
      throw new Error(`path escapes the root: ${path}`);
    }
    resolved.push(absolute);
  }
  return resolved;
}

function rootRelative(root: string, file: string): string {
  const absolute = isAbsolute(file) ? file : resolve(root, file);
  const rel = relative(root, absolute);
  return rel === "" ? "." : rel.split(sep).join("/");
}

function assertPattern(pattern: unknown): string {
  if (typeof pattern !== "string" || !pattern.trim()) {
    throw new Error("pattern must be a non-empty string");
  }
  const trimmed = pattern.trim();
  if (trimmed.includes("\u0000")) throw new Error("pattern must not contain NUL characters");
  if (trimmed.length > AST_MAX_PATTERN_CHARS) {
    throw new Error(`pattern must be at most ${AST_MAX_PATTERN_CHARS} characters`);
  }
  return trimmed;
}

function assertLimit(limit: unknown): number {
  if (limit === undefined) return AST_DEFAULT_QUERY_LIMIT;
  if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > AST_MAX_QUERY_LIMIT) {
    throw new Error(`limit must be an integer between 1 and ${AST_MAX_QUERY_LIMIT}`);
  }
  return limit as number;
}

/** Read the `*.yaml`/`*.yml` rule files in a directory, sorted by name. */
async function readUserRules(rulesDir: string): Promise<string[]> {
  const entries = await readdir(rulesDir, { withFileTypes: true });
  const rules: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile()) continue;
    if (!/\.(yaml|yml)$/.test(entry.name)) continue;
    const text = await readFile(join(rulesDir, entry.name), "utf8");
    if (text.trim()) rules.push(text.trim());
  }
  return rules;
}

// ---------------------------------------------------------------------------
// ast-grep invocation and output normalisation
// ---------------------------------------------------------------------------

interface RawFinding {
  text?: unknown;
  range?: unknown;
  file?: unknown;
  lines?: unknown;
  language?: unknown;
  ruleId?: unknown;
  severity?: unknown;
  message?: unknown;
}

interface RawRangePoint {
  line?: unknown;
  column?: unknown;
}

function pointLines(value: RawRangePoint | undefined): { start: number; end: number } | null {
  if (!value || typeof value !== "object") return null;
  const line = (value as { line?: unknown }).line;
  if (typeof line !== "number") return null;
  return { start: line + 1, end: line + 1 };
}

function normaliseSeverity(value: unknown): AstSeverity {
  return value === "error" || value === "warning" || value === "info" || value === "hint"
    ? value
    : "info";
}

function normalisePreview(text: unknown): string {
  const value = typeof text === "string" ? text : "";
  const firstLine = value.split("\n")[0] ?? "";
  return firstLine.length > PREVIEW_CHARS ? `${firstLine.slice(0, PREVIEW_CHARS)}…` : firstLine;
}

function normaliseFinding(root: string, row: RawFinding): AstFinding | null {
  if (!row || typeof row !== "object") return null;
  const file = typeof row.file === "string" ? row.file : null;
  const rule = typeof row.ruleId === "string" ? row.ruleId : "";
  const range = row.range as
    | { start?: RawRangePoint; end?: RawRangePoint }
    | undefined;
  if (!file || !range) return null;
  const start = pointLines(range.start);
  const end = pointLines(range.end);
  if (!start || !end) return null;
  return {
    rule,
    severity: normaliseSeverity(row.severity),
    file: rootRelative(root, file),
    lineStart: start.start,
    lineEnd: end.end,
    message: typeof row.message === "string" ? row.message : "",
    preview: normalisePreview(row.lines ?? row.text),
  };
}

function parseFindings(stdout: string, label: string): RawFinding[] {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    if (!Array.isArray(parsed)) throw new Error("not an array");
    return parsed as RawFinding[];
  } catch (error) {
    throw new Error(
      `ast-grep ${label} returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function commandFailure(label: string, result: CommandResult): Error {
  const output = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n");
  return new Error(`ast-grep ${label} failed (exit ${result.code})${output ? `:\n${output}` : ""}`);
}

interface RunOptions {
  binary: string;
  root: string;
  args: string[];
  /** Exit code the CLI returns when error-severity findings exist. */
  findingsExitCode?: number;
  signal?: AbortSignal;
  label: string;
}

async function runAstGrep(runner: CommandRunner, options: RunOptions): Promise<RawFinding[]> {
  const result = await runner.exec(options.binary, options.args, {
    cwd: options.root,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const findingsExit = options.findingsExitCode ?? 1;
  if (result.code !== 0 && result.code !== findingsExit) {
    throw commandFailure(options.label, result);
  }
  return parseFindings(result.stdout, options.label);
}

// ---------------------------------------------------------------------------
// The Ast client
// ---------------------------------------------------------------------------

/**
 * A read-only ast-grep client.
 *
 * Construct it once with the `CommandRunner` that executes commands (the
 * caller owns the transport; tests supply a fake), then call `scan`,
 * `skeleton` or `query` per operation. The binary is resolved on first use
 * unless an explicit `astGrep` path is given, and cached thereafter.
 */
export class Ast {
  private readonly runner: CommandRunner;
  private readonly explicitBinary?: string;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly home?: string;
  private resolvedBinary?: string;

  constructor(options: AstOptions) {
    this.runner = options.runner;
    this.explicitBinary = options.astGrep;
    this.env = options.env;
    this.home = options.home;
  }

  /** The ast-grep binary this instance runs, resolving it once. */
  async binary(): Promise<string> {
    if (this.explicitBinary) return this.explicitBinary;
    this.resolvedBinary ??= await resolveAstGrepBinary({
      ...(this.env ? { env: this.env } : {}),
      ...(this.home ? { home: this.home } : {}),
    });
    return this.resolvedBinary;
  }

  /**
   * Deterministic pre-pass over given paths: pattern-rule findings plus
   * tree-sitter syntax errors. Read-only; the target tree is never written.
   */
  async scan(input: AstScanInput): Promise<AstScanResult> {
    const root = assertRoot(input.root);
    const resolved = resolveInputs(root, assertPathList(input.paths, "paths"));
    const binary = await this.binary();

    const builtin = input.builtinRules ?? true;
    const rules: string[] = [];
    if (builtin) {
      rules.push(...syntaxRulesForPaths(resolved), ...AST_STARTER_RULES);
    }
    if (input.rulesDir) {
      const rulesDir = resolve(expandHomePath(input.rulesDir.trim()));
      rules.push(...(await readUserRules(rulesDir)));
    }
    if (!rules.length) {
      throw new Error("scan needs at least one rule: enable builtinRules or pass rulesDir");
    }

    const rows = await runAstGrep(this.runner, {
      binary,
      root,
      args: ["scan", "--inline-rules", rules.join("\n---\n"), "--json", ...resolved],
      signal: input.signal,
      label: "scan",
    });

    const findings: AstFinding[] = [];
    const syntaxErrors: AstFinding[] = [];
    let truncated = false;
    for (const row of rows) {
      const finding = normaliseFinding(root, row);
      if (!finding) continue;
      if (finding.rule.startsWith(SYNTAX_ERROR_RULE_PREFIX + ".")) {
        if (syntaxErrors.length >= AST_MAX_FINDINGS) {
          truncated = true;
          break;
        }
        syntaxErrors.push(finding);
      } else {
        if (findings.length >= AST_MAX_FINDINGS) {
          truncated = true;
          break;
        }
        findings.push(finding);
      }
    }
    const byFileLine = (a: AstFinding, b: AstFinding) =>
      a.file === b.file ? a.lineStart - b.lineStart : a.file < b.file ? -1 : 1;
    findings.sort(byFileLine);
    syntaxErrors.sort(byFileLine);

    return {
      schema: "ast-scan-v1",
      root,
      paths: resolved.map((path) => rootRelative(root, path)),
      ruleCount: rules.length,
      findings,
      syntaxErrors,
      truncated,
    };
  }

  /**
   * Declaration index for given files: each top-level or nested declaration
   * with its first line (signature) and exact line range, so callers read
   * only the ranges they need instead of whole files.
   */
  async skeleton(input: AstSkeletonInput): Promise<AstSkeletonResult> {
    const root = assertRoot(input.root);
    const inputs = assertPathList(input.paths, "paths");
    if (!inputs.length) throw new Error("skeleton needs at least one path");
    const resolved = resolveInputs(root, inputs);
    const binary = await this.binary();

    const rules = skeletonRulesForPaths(resolved);
    if (!rules.length) {
      throw new Error(
        "skeleton has no built-in kinds for the given paths; supported: " +
          Object.keys(AST_SKELETON_KINDS).join(", "),
      );
    }

    const rows = await runAstGrep(this.runner, {
      binary,
      root,
      args: ["scan", "--inline-rules", rules.join("\n---\n"), "--json", ...resolved],
      signal: input.signal,
      label: "scan",
    });

    const files = new Map<string, AstSkeletonFile>();
    let truncated = false;
    for (const row of rows) {
      const finding = normaliseFinding(root, row);
      if (!finding || !finding.rule.startsWith(SKELETON_RULE_PREFIX + ".")) continue;
      const language = typeof row.language === "string" ? row.language : "unknown";
      let file = files.get(finding.file);
      if (!file) {
        file = { file: finding.file, language, entryCount: 0, entries: [] };
        files.set(finding.file, file);
      }
      if (file.entries.length >= AST_MAX_ENTRIES_PER_FILE) {
        truncated = true;
        continue;
      }
      const entry: AstSkeletonEntry = {
        rule: finding.rule,
        firstLine: finding.preview,
        lineStart: finding.lineStart,
        lineEnd: finding.lineEnd,
      };
      file.entries.push(entry);
      file.entryCount++;
    }

    const list = [...files.values()].sort((a, b) => (a.file < b.file ? -1 : 1));
    for (const file of list) {
      file.entries.sort((a, b) => a.lineStart - b.lineStart);
    }

    return { schema: "ast-skeleton-v1", root, files: list, truncated };
  }

  /**
   * Structural search for an ast-grep pattern over any tree, with exact
   * structural matching via `$$$` and `$NAME` metavariables.
   */
  async query(input: AstQueryInput): Promise<AstQueryResult> {
    const root = assertRoot(input.root);
    const pattern = assertPattern(input.pattern);
    const limit = assertLimit(input.limit);
    const language =
      input.language !== undefined &&
      typeof input.language === "string" &&
      input.language.trim()
        ? input.language.trim()
        : undefined;
    const resolved = resolveInputs(root, assertPathList(input.paths, "paths"));
    const binary = await this.binary();

    const args = ["run", "--pattern", pattern, "--json"];
    if (language) args.push("--lang", language);
    args.push(...resolved);

    const rows = await runAstGrep(this.runner, {
      binary,
      root,
      args,
      signal: input.signal,
      label: "run",
    });

    const matches: AstQueryMatch[] = [];
    let truncated = false;
    for (const row of rows) {
      if (matches.length >= limit) {
        truncated = true;
        break;
      }
      const finding = normaliseFinding(root, row);
      if (!finding) continue;
      matches.push({
        file: finding.file,
        lineStart: finding.lineStart,
        lineEnd: finding.lineEnd,
        preview: finding.preview,
      });
    }
    matches.sort((a, b) => (a.file === b.file ? a.lineStart - b.lineStart : a.file < b.file ? -1 : 1));

    return {
      schema: "ast-query-v1",
      root,
      pattern,
      ...(language ? { language } : {}),
      paths: resolved.map((path) => rootRelative(root, path)),
      matchCount: matches.length,
      matches,
      truncated,
    };
  }
}
