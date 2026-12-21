import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  Ast,
  languageForPath,
  skeletonRule,
  syntaxErrorRule,
} from "../dist/ast/ast.js";

function recordingRunner(handler) {
  const calls = [];
  return {
    calls,
    async exec(command, args = [], options = {}) {
      const call = { command, args, options };
      calls.push(call);
      if (typeof handler === "function") return handler(call);
      return handler ?? { code: 0, stdout: "", stderr: "" };
    },
  };
}

function client(handler) {
  const runner = recordingRunner(handler);
  return { runner, ast: new Ast({ runner, astGrep: "ast-grep" }) };
}

async function withTempDir(run) {
  const directory = await mkdtemp(join(tmpdir(), "ubik-ast-"));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function finding(row) {
  return {
    text: row.text ?? "match",
    range: {
      byteOffset: { start: 0, end: 1 },
      start: { line: row.line ?? 0, column: 0 },
      end: { line: row.endLine ?? (row.line ?? 0), column: 1 },
    },
    file: row.file ?? "src/app.rs",
    lines: row.lines ?? row.text ?? "match",
    language: row.language ?? "Rust",
    ruleId: row.ruleId ?? "skeleton.function_item",
    severity: row.severity ?? "info",
    note: null,
    message: row.message ?? "",
  };
}

test("languageForPath maps extensions to ast-grep languages", () => {
  assert.equal(languageForPath("src/main.rs"), "Rust");
  assert.equal(languageForPath("cmd/server.go"), "Go");
  assert.equal(languageForPath("lib/app.py"), "Python");
  assert.equal(languageForPath("src/index.ts"), "TypeScript");
  assert.equal(languageForPath("src/component.tsx"), "TSX");
  assert.equal(languageForPath("README.md"), undefined);
  assert.equal(languageForPath("Makefile"), undefined);
});

test("syntaxErrorRule and skeletonRule render valid rule documents", async () => {
  const rule = syntaxErrorRule("Rust");
  assert.match(rule, /id: syntax-error\.Rust/);
  assert.match(rule, /kind: ERROR/);
  assert.match(skeletonRule("Go", "function_declaration"), /id: skeleton\.function_declaration/);
});

test("scan splits syntax errors from rule findings and runs from the root", async () => {
  await withTempDir(async (root) => {
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src", "app.py"), "try:\n    pass\nexcept:\n    pass\n");
    await writeFile(join(root, "src", "broken.rs"), "fn main() {\n    let x = ;\n}\n");

    const stdout = JSON.stringify([
      finding({
        file: "src/app.py",
        language: "Python",
        ruleId: "py-bare-except",
        severity: "warning",
        line: 2,
        message: "bare except",
        lines: "except:\n    pass",
      }),
      finding({
        file: "src/broken.rs",
        ruleId: "syntax-error.Rust",
        severity: "error",
        line: 1,
        endLine: 2,
        message: "tree-sitter could not parse this construct",
        lines: "fn main() {",
      }),
    ]);
    const { runner, ast } = client({ code: 1, stdout, stderr: "" });
    const result = await ast.scan({ root, paths: ["src"] });

    assert.equal(result.schema, "ast-scan-v1");
    assert.equal(result.syntaxErrors.length, 1);
    assert.equal(result.syntaxErrors[0].rule, "syntax-error.Rust");
    assert.equal(result.syntaxErrors[0].lineStart, 2);
    assert.equal(result.syntaxErrors[0].lineEnd, 3);
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0].rule, "py-bare-except");
    assert.equal(result.findings[0].file, "src/app.py");
    assert.equal(result.findings[0].lineStart, 3);
    assert.ok(result.ruleCount > 0);
    assert.equal(result.truncated, false);

    const call = runner.calls[0];
    assert.equal(call.command, "ast-grep");
    assert.equal(call.options.cwd, root);
    assert.ok(call.args.includes("scan"));
    const inline = call.args[call.args.indexOf("--inline-rules") + 1];
    assert.match(inline, /id: syntax-error\.Rust/);
    assert.match(inline, /id: py-bare-except/);
    assert.ok(call.args.includes(join(root, "src")));
  });
});

test("scan treats exit 0 and the findings exit code as data, others as failures", async () => {
  await withTempDir(async (root) => {
    await writeFile(join(root, "app.py"), "x = 1\n");
    const clean = await client({ code: 0, stdout: "[]", stderr: "" }).ast.scan({
      root,
      paths: ["app.py"],
    });
    assert.equal(clean.findings.length, 0);

    await assert.rejects(
      client({ code: 6, stdout: "", stderr: "Error: bad rule" }).ast.scan({
        root,
        paths: ["app.py"],
      }),
      /exit 6/,
    );
  });
});

test("scan refuses paths escaping the root and needs a rule", async () => {
  await withTempDir(async (root) => {
    await writeFile(join(root, "app.py"), "x = 1\n");
    await assert.rejects(
      client().ast.scan({ root, paths: ["../outside"] }),
      /escapes the root/,
    );
    await assert.rejects(
      client().ast.scan({ root, paths: ["app.py"], builtinRules: false }),
      /at least one rule/,
    );
  });
});

test("scan applies user rules from rulesDir alongside built-ins", async () => {
  await withTempDir(async (root) => {
    await writeFile(join(root, "app.py"), "x = 1\n");
    const rulesDir = join(root, "rules");
    await mkdir(rulesDir);
    await writeFile(
      join(rulesDir, "custom-rule.yaml"),
      "id: custom-rule\nlanguage: Python\nseverity: warning\nrule:\n  kind: function_definition\n",
    );

    const { runner, ast } = client({ code: 0, stdout: "[]", stderr: "" });
    await ast.scan({ root, paths: ["app.py"], rulesDir });
    const inline = runner.calls[0].args[runner.calls[0].args.indexOf("--inline-rules") + 1];
    assert.match(inline, /id: custom-rule/);
    assert.match(inline, /id: syntax-error\.Python/);
  });
});

test("skeleton groups entries per file and sorts by line", async () => {
  await withTempDir(async (root) => {
    await writeFile(join(root, "lib.rs"), "pub struct Config {}\n\npub fn main_fn() {}\n");
    const stdout = JSON.stringify([
      finding({
        file: "lib.rs",
        ruleId: "skeleton.function_item",
        line: 2,
        endLine: 2,
        lines: "pub fn main_fn() {}",
      }),
      finding({
        file: "lib.rs",
        ruleId: "skeleton.struct_item",
        line: 0,
        endLine: 0,
        lines: "pub struct Config {}",
      }),
    ]);
    const result = await client({ code: 1, stdout, stderr: "" }).ast.skeleton({
      root,
      paths: ["lib.rs"],
    });

    assert.equal(result.schema, "ast-skeleton-v1");
    assert.equal(result.files.length, 1);
    const file = result.files[0];
    assert.equal(file.language, "Rust");
    assert.equal(file.entryCount, 2);
    assert.equal(file.entries[0].lineStart, 1);
    assert.equal(file.entries[0].firstLine, "pub struct Config {}");
    assert.equal(file.entries[1].lineStart, 3);
    assert.equal(file.entries[1].lineEnd, 3);
  });
});

test("skeleton needs a supported language and at least one path", async () => {
  await withTempDir(async (root) => {
    await writeFile(join(root, "notes.txt"), "plain text\n");
    await assert.rejects(
      client().ast.skeleton({ root, paths: ["notes.txt"] }),
      /no built-in kinds/,
    );
    await assert.rejects(client().ast.skeleton({ root, paths: [] }), /at least one path/);
  });
});

test("query runs run --pattern with language and caps matches at limit", async () => {
  await withTempDir(async (root) => {
    await mkdir(join(root, "pkg"), { recursive: true });
    await writeFile(join(root, "pkg", "server.go"), "package pkg\n");
    const matches = Array.from({ length: 5 }, (_, i) =>
      finding({
        file: "pkg/server.go",
        language: "Go",
        ruleId: "",
        severity: "info",
        line: i,
        endLine: i,
        lines: `func f${i}() {}`,
      }),
    );
    const { runner, ast } = client({ code: 0, stdout: JSON.stringify(matches), stderr: "" });
    const result = await ast.query({
      root,
      pattern: "func $$$F($$$) { $$$ }",
      language: "Go",
      paths: ["pkg"],
      limit: 3,
    });

    assert.equal(result.schema, "ast-query-v1");
    assert.equal(result.matchCount, 3);
    assert.equal(result.truncated, true);
    assert.equal(result.language, "Go");

    const call = runner.calls[0];
    const pattern = call.args[call.args.indexOf("--pattern") + 1];
    assert.equal(pattern, "func $$$F($$$) { $$$ }");
    assert.equal(call.args[call.args.indexOf("--lang") + 1], "Go");
    assert.ok(call.args.includes(join(root, "pkg")));
  });
});

test("query validates the pattern and limit", async () => {
  await withTempDir(async (root) => {
    await writeFile(join(root, "app.go"), "package main\n");
    await assert.rejects(client().ast.query({ root, pattern: "" }), /non-empty/);
    await assert.rejects(
      client().ast.query({ root, pattern: "x", limit: 0 }),
      /between 1 and/,
    );
    await assert.rejects(
      client().ast.query({ root, pattern: "x", limit: 501 }),
      /between 1 and/,
    );
  });
});
