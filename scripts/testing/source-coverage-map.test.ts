import ts from "@typescript/typescript6";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/** `ci-import-graph.mjs` is an untyped JavaScript helper; Vitest runs it as it is, and the test needs only this. */
type ImportGraphModule = {
  CODE: RegExp;
  importGraph(root: string, options?: { types?: boolean; specifiers?: typeof runtimeImports }): { closure(entries: readonly string[]): string[] };
};

const { CODE, importGraph } = (await import("../ci-import-graph.mjs")) as ImportGraphModule;

// Taken off `ts` once: Vitest hands the module over behind a proxy, and these are asked for at every node.
const { createSourceFile, forEachChild, isCallExpression, isExportDeclaration, isIdentifier, isImportDeclaration, isNamedExports, isNamedImports, isStringLiteral, isStringLiteralLike, isTypeNode, ScriptTarget, SyntaxKind } = ts;

function runtimeImports(file: string, text: string): string[] {
  if (!text || !/import|export|require/.test(text)) return [];
  const imports: string[] = [];
  function visit(node: ts.Node) {
    if (isTypeNode(node)) return;
    if (isImportDeclaration(node)) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      if (clause?.isTypeOnly || (!clause?.name && bindings && isNamedImports(bindings) && bindings.elements.length && bindings.elements.every(e => e.isTypeOnly))) return;
      if (isStringLiteral(node.moduleSpecifier)) imports.push(node.moduleSpecifier.text);
    } else if (isExportDeclaration(node)) {
      const list = node.exportClause;
      if (node.isTypeOnly || (list && isNamedExports(list) && list.elements.length && list.elements.every(e => e.isTypeOnly))) return;
      if (node.moduleSpecifier && isStringLiteral(node.moduleSpecifier)) imports.push(node.moduleSpecifier.text);
    } else if (isCallExpression(node) && (node.expression.kind === SyntaxKind.ImportKeyword || (isIdentifier(node.expression) && node.expression.text === "require"))) {
      const first = node.arguments[0];
      if (first && isStringLiteralLike(first)) imports.push(first.text);
    }
    forEachChild(node, visit);
  }
  visit(createSourceFile(file, text, ScriptTarget.Latest));
  return imports;
}

it("ignores type queries, quoted imports, comments and type-only names", () => {
  const text = [
    'type S = typeof import("./type");', 'const s = \'import "./literal";\';',
    '// import "./comment";', 'import { type T } from "./types";', 'export type { T } from "./types";',
    'import "./side";', 'export { value } from "./reexport";', 'void import("./dynamic");', 'require("./common");',
  ].join("\n");
  expect(runtimeImports("suite.ts", text)).toEqual(["./side", "./reexport", "./dynamic", "./common"]);
});

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** The source files the map is about: the app's own code, not its tests, fixtures, vendored parts or the
 * declaration files that only describe another module's types (they load nothing of their own). */
const AREAS = ["server", "src", "electron", "shared"];

/** A file that only declares another module's types is not code of its own. */
const DECLARATION = /\.d\.[cm]?ts$/;

function tracked(root: string, area: string): string[] {
  const out = execFileSync("git", ["ls-files", area], { cwd: root, encoding: "utf8" });
  return out.split("\n").filter((file) => file && CODE.test(file) && !DECLARATION.test(file)
    && !file.includes(".test.") && !file.includes(".node-test.")
    && !file.includes("/testing/") && !file.includes("/fixtures/") && !file.startsWith("electron/vendor/"));
}

function testFiles(root: string): string[] {
  const out = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" });
  return out.split("\n").filter((file) => file && (file.includes(".test.") || file.includes(".node-test.")) && CODE.test(file));
}

/** The source files no test loads. */
export function uncovered(root: string): string[] {
  const graph = importGraph(root, { specifiers: runtimeImports });
  const tests = testFiles(root);
  // What the tests load, directly or through what they load.
  const loaded = new Set(graph.closure(tests));
  const out: string[] = [];
  for (const area of AREAS) {
    for (const file of tracked(root, area)) if (!loaded.has(file)) out.push(file);
  }
  return out.sort();
}

describe("runtime import graph coverage", () => {
  it("does not follow file reads or new URL references as runtime imports", () => {
    const root = mkdtempSync(join(tmpdir(), "omb-source-coverage-"));
    try {
      writeFileSync(join(root, "suite.test.ts"), 'readFileSync(new URL("./source.ts", import.meta.url), "utf8");');
      writeFileSync(join(root, "source.ts"), 'import "./dependency.ts";');
      writeFileSync(join(root, "dependency.ts"), "export const value = 1;");
      expect(importGraph(root, { specifiers: runtimeImports }).closure(["suite.test.ts"])).toEqual(["suite.test.ts"]);
      expect(importGraph(root).closure(["suite.test.ts"]).sort()).toEqual(["dependency.ts", "source.ts", "suite.test.ts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails when the required snapshot is missing", () => {
    const snapshot = new URL("./source-coverage-map.json", import.meta.url);
    expect(existsSync(snapshot), "The source coverage snapshot is required.").toBe(true);
  });
});

it("tracks the exact set of source files outside the runtime import graph of tests", () => {
  const snapshot = new URL("./source-coverage-map.json", import.meta.url);
  const actual = uncovered(ROOT);
  expect(actual).toEqual(JSON.parse(readFileSync(snapshot, "utf8")));
}, 90_000);
