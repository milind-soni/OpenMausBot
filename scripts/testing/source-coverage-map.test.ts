// Which source files no test reaches. A module can change its behaviour with nothing to notice when no test loads
// it, and the repo is large enough for that to happen by accident: a helper's rule is changed and the rule no
// longer holds, because the only thing that exercised it was a test that was deleted or never written.
//
// This map is the answer to "what does the suite not cover?", read from the repository's own import graph: a source
// file is covered when some test file loads it, directly or through what that test loads. The list is a snapshot,
// so a file that loses its last test shows up here; a file that gains one is offered to the next tightening.
//
// The map is not a coverage percentage. A file may be loaded by a test and still hold an untested branch, and a file
// with no test may still be a one-line constant. What this answers is the blunt question: is anything here at all
// nobody ever loads?
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/** `ci-import-graph.mjs` is an untyped JavaScript helper; Vitest runs it as it is, and the test needs only this. */
type ImportGraphModule = {
  CODE: RegExp;
  importGraph(root: string, options?: { types?: boolean; runtime?: boolean }): { closure(entries: readonly string[]): string[] };
};

const { CODE, importGraph } = (await import("../ci-import-graph.mjs")) as ImportGraphModule;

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
  const graph = importGraph(root, { runtime: true });
  const tests = testFiles(root);
  // What the tests load, directly or through what they load.
  const loaded = new Set<string>();
  for (const file of tests) {
    for (const reached of graph.closure([file])) loaded.add(reached);
  }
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
      expect(importGraph(root, { runtime: true }).closure(["suite.test.ts"])).toEqual(["suite.test.ts"]);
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

describe("the source coverage map", () => {
  // The map is read once: building the import graph and walking the tests' closure is the whole cost, and both
  // tests ask the same question.
  const map = uncovered(ROOT);

  it("names the source files no test loads", () => {
    // The map itself is the answer, so it is printed: a run that finds nothing new still says what it looked at.
    console.info(`No test loads ${map.length} source file(s):\n${map.join("\n")}`);
    expect(Array.isArray(map)).toBe(true);
  });

  it("holds every source file no test loads, so a file that loses its last test shows up", () => {
    // The snapshot the map is compared against. A file that leaves it needs the map to be tightened, so the list
    // only shrinks and never quietly loses a file.
    const snapshot = new URL("./source-coverage-map.json", import.meta.url);
    expect(existsSync(snapshot), "The source coverage snapshot is required.").toBe(true);
    const written = new Set(JSON.parse(readFileSync(snapshot, "utf8")) as string[]);
    const lost = map.filter((file) => !written.has(file));
    expect(lost, "These files lost their last test. Update scripts/testing/source-coverage-map.json.").toEqual([]);
    const gone = [...written].filter((file) => !map.includes(file));
    if (gone.length) console.info(`These files gained a test; drop them from scripts/testing/source-coverage-map.json:\n${gone.join("\n")}`);
  });
});
