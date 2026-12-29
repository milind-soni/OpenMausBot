// SECURITY.md: "Spawning must never route user-influenced strings through a shell. Report any `shell: true` /
// `cmd.exe` string-building you find." Endpoints that must run a shell intentionally (shared-computer run_command, a
// .cmd shim, Windows PowerShell probes) pass the program and its args directly; the spawn OPTION `shell: true` is the
// one form that lets a spawn build a command line from strings, so it is what this guard forbids in product code.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "@typescript/typescript6";
import { describe, expect, it } from "vitest";
import { hostTimeout } from "../../server/testing/host-timeout.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const ROOTS = ["server", "electron", "src", "shared", "companion", "connector", "relay", "scripts", "enterprise"];
const SKIP_DIRS = new Set(["node_modules", "vendor", "dist", "dist-native", "dist-server", "target", "fixtures", "testing"]);
const TEST = /(?:\.test\.|\.node-test\.|\.e2e\.test\.|\/testing\/)/;
const SOURCE = /\.(?:ts|tsx|mts|mjs|cjs|js|jsx)$/;

/** `shell` as a property name: bare, quoted (an escape like `"shell"` decodes to `shell`), or a computed
 * string. */
function namesShell(name: ts.Node): boolean {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text === "shell";
  return ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression) && name.expression.text === "shell";
}

/** A `process.env` / `process.platform` access anywhere in the subtree: `process.env`, `process.env.X` and
 * `process.platform === "win32"` all hold one. Walked, not matched as text, so `process .env` with a space around
 * the dot is the same property. */
function readsProcess(node: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(node) && (node.name.text === "env" || node.name.text === "platform")
    && ts.isIdentifier(node.expression) && node.expression.text === "process") return true;
  let found = false;
  ts.forEachChild(node, (child) => { if (!found && readsProcess(child)) found = true; });
  return found;
}

/** Whether an expression can make Node build a command line: `true`, a conditional whose condition is a process read
 * or whose branches yield it, or a process read itself. The `true` token in `!true` does not count (it evaluates to
 * false), and a condition that is only the literal `true` does not count either, so `true ? false : false` stays
 * accepted. */
function enablesShell(node: ts.Node): boolean {
  if (ts.isParenthesizedExpression(node)) return enablesShell(node.expression);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (ts.isConditionalExpression(node)) {
    return readsProcess(node.condition) || enablesShell(node.whenTrue) || enablesShell(node.whenFalse);
  }
  return readsProcess(node);
}

const kindOf = (file: string) => file.endsWith(".tsx") ? ts.ScriptKind.TSX
  : file.endsWith(".jsx") ? ts.ScriptKind.JSX
    : /\.(?:mjs|cjs|js)$/.test(file) ? ts.ScriptKind.JS
      : ts.ScriptKind.TS;

/** Each spawn option as `path:line: <the line trimmed>`. The file is parsed, not scanned: a `shell: true` in a
 * comment, in a message the code would only print, or in a string a regex or template happened to open is not a
 * property, and reading the text cannot tell those apart from the option. */
function offenders(file: string, source: string): string[] {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, kindOf(file));
  const lines = source.split("\n");
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isPropertyAssignment(node) && namesShell(node.name) && enablesShell(node.initializer)) {
      const line = parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line;
      found.push(`${relative(ROOT, file).replaceAll("\\", "/")}:${line + 1}: ${(lines[line] ?? "").trim()}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  return found;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(join(dir, entry.name), out);
    } else if (SOURCE.test(entry.name) && !TEST.test(`/${relative(ROOT, join(dir, entry.name)).replaceAll("\\", "/")}`)) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

describe("the guard reads code, not prose or strings", () => {
  const found = (source: string) => offenders("sample.ts", source);
  it("catches the option written on one line, or split across lines", () => {
    expect(found(`run("npm", ["pack"], { shell: true });`)).toEqual(["sample.ts:1: run(\"npm\", [\"pack\"], { shell: true });"]);
    expect(found(`run("npm", ["pack"], {\n  shell:\n    true,\n});`)).toEqual(["sample.ts:2: shell:"]);
  });
  it("catches a platform- or environment-derived option", () => {
    expect(found(`spawn(cmd, args, { shell: process.platform === "win32" });`).length).toBe(1);
    expect(found(`spawn(cmd, args, { shell: process.env.OMB_SHELL });`).length).toBe(1);
  });
  it("catches the name written as a quoted or computed string", () => {
    expect(found(`spawn(cmd, [], { "shell": true });`).length).toBe(1);
    expect(found(`spawn(cmd, [], { 'shell': true });`).length).toBe(1);
    expect(found("spawn(cmd, [], { [\"shell\"]: true });").length).toBe(1);
  });
  it("ignores the words in a comment, including one whose last character is outside the basic plane", () => {
    expect(found(`// a shell: true spawn here was removed\nconst a = 1;`)).toEqual([]);
    expect(found(`/* shell: true */\nconst a = 1;`)).toEqual([]);
    expect(found("spawn(cmd, [], {\n  // \u{1F600}\n  shell: true,\n});").length).toBe(1);
    // The inline form that failed the old scanner: an emoji in a string, then a `/**/` comment glued to `shell`.
    expect(found(`const e = "\u{1F600}"; spawn(c, {/**/shell: true});`).length).toBe(1);
  });
  it("ignores the words in a string, a regex or a template's literal text", () => {
    expect(found(`const help = "Do not use shell: true";`)).toEqual([]);
    expect(found("const help = 'Do not use shell: true';")).toEqual([]);
    expect(found(`const quote = /"/;\nconst a = 1;`)).toEqual([]);
    expect(found("const t = `shell: true is not used here`;")).toEqual([]);
  });
  it("still reads the code inside a template interpolation or a nested expression", () => {
    expect(found("const t = `Started: ${spawn(c, [], { shell: true })}`;").length).toBe(1);
    expect(found(`const t = \`\${flag ? spawn(c, [], { shell: true }) : null}\`;`).length).toBe(1);
  });
  it("reads the property name whatever its escapes", () => {
    // The parser decodes each of these to `shell`, and the prefilter must let each file through: an escape in the
    // first character, one later in a quoted key, and one in a bare key.
    for (const source of [
      `spawn(c, [], { "\\u0073hell": true });`,
      `spawn(c, [], { "s\\u0068ell": true });`,
      `spawn(c, [], { s\\u0068ell: true });`,
    ]) {
      expect(worthParsing(source), source).toBe(true);
      expect(found(source).length, source).toBe(1);
    }
    // A Windows path is not an escape.
    expect(worthParsing(`const p = "C:\\\\users\\\\ada";`)).toBe(false);
  });

  it("reads a process read in a conditional's condition", () => {
    expect(found(`spawn(c, [], { shell: process.platform === "win32" ? "cmd.exe" : false });`).length).toBe(1);
    expect(found(`spawn(c, [], { shell: process .env.OMB_SHELL ? "bash" : false });`).length).toBe(1);
    // A condition that is only the literal true yields false in both branches, so it stays accepted.
    expect(found(`spawn(c, [], { shell: true ? false : false });`)).toEqual([]);
  });
  it("reads process.env and process.platform however the dots are spaced", () => {
    expect(found(`spawn(c, [], { shell: process .env.OMB_SHELL });`).length).toBe(1);
    expect(found(`spawn(c, [], { shell: process . platform === "win32" });`).length).toBe(1);
    expect(found(`spawn(c, [], { shell: (process.env.OMB_SHELL) });`).length).toBe(1);
  });
  it("does not refuse an option that evaluates to false", () => {
    expect(found(`spawn(c, [], { shell: false });`)).toEqual([]);
    expect(found(`spawn(c, [], { shell: !true });`)).toEqual([]);
    expect(found(`spawn(c, [], { shell: cond ? false : false });`)).toEqual([]);
    // A branch that yields it is still refused.
    expect(found(`spawn(c, [], { shell: cond ? true : false });`).length).toBe(1);
  });
});

/** A file is worth parsing if its text names `shell`, or holds a character escape that could spell part of it:
 * `"\\u0073hell"`, `"s\\u0068ell"`, or a bare `s\\u0068ell`. Cheaper than parsing all ~4500 files, and sound: a key
 * spelled any other way still contains the word, and the only way to hide part of it is an escaped character, which
 * always begins with a backslash. The escape pattern ignores the backslashes in Windows paths (`C:\users`). */
const worthParsing = (source: string) => source.includes("shell") || /\\u\{?[0-9A-Fa-f]|\\x[0-9A-Fa-f]{2}/.test(source);

describe("no spawn builds a command line through a shell", () => {
  // It parses ~350 files of the ~4500-product tree, which takes seconds on a Windows CI runner.
  it("product code has no `shell: true` spawn option (SECURITY.md)", () => {
    const offenders_ = ROOTS.flatMap((root) => {
      const dir = join(ROOT, root);
      // A root this checkout does not carry (the open-source edition drops enterprise/); anything else — a permission
      // error, a symlink to an unreadable target — is a real failure and must not read as a clean scan. `stat`, not
      // `existsSync`: Node answers `false` for a path it cannot stat, which would hide exactly those failures.
      try { statSync(dir); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
      return walk(dir).flatMap((file) => {
        const source = readFileSync(file, "utf8");
        return worthParsing(source) ? offenders(file, source) : [];
      });
    });
    expect(offenders_, "Route the string through argv, or document why this shell is safe beside the call").toEqual([]);
  }, hostTimeout(20_000));
});
