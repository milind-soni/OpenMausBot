import { describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "./unified-diff";

describe("parseUnifiedDiff", () => {
  it("parses hunks with exact old/new line numbers and omitted line counts", () => {
    const patch = [
      "@@ -10,4 +10,5 @@ function greet()",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 20;",
      "+const c = 30;",
      " const d = 4;",
      "@@ -30 +31 @@",
      "-old",
      "+new",
    ].join("\n");

    const files = parseUnifiedDiff(patch);
    expect(files).toHaveLength(1);
    expect(files[0]!.hunks).toHaveLength(2);

    const first = files[0]!.hunks[0]!;
    expect(first.context).toBe("function greet()");
    expect(first.lines).toEqual([
      { kind: "context", text: "const a = 1;", oldLine: 10, newLine: 10 },
      { kind: "del", text: "const b = 2;", oldLine: 11, newLine: null },
      { kind: "add", text: "const b = 20;", oldLine: null, newLine: 11 },
      { kind: "add", text: "const c = 30;", oldLine: null, newLine: 12 },
      { kind: "context", text: "const d = 4;", oldLine: 12, newLine: 13 },
    ]);

    const second = files[0]!.hunks[1]!;
    expect(second.oldLines).toBe(1);
    expect(second.newLines).toBe(1);
    expect(second.lines).toEqual([
      { kind: "del", text: "old", oldLine: 30, newLine: null },
      { kind: "add", text: "new", oldLine: null, newLine: 31 },
    ]);
  });

  it("parses multi-file patches, new files, and no-newline meta lines without throwing on truncated input", () => {
    const patch = [
      "--- /dev/null",
      "+++ b/src/new.ts",
      "@@ -0,0 +1,2 @@",
      "+export const x = 1;",
      "+export const y = 2;",
      "\\ No newline at end of file",
      "--- a/src/old.ts",
      "+++ b/src/old.ts",
      "@@ -1,2 +1,1 @@",
      "-drop",
      " keep",
    ].join("\n");

    const files = parseUnifiedDiff(patch);
    expect(files).toHaveLength(2);
    expect(files[0]!.oldPath).toBe("/dev/null");
    expect(files[0]!.newPath).toBe("src/new.ts");
    expect(files[0]!.hunks[0]!.lines[2]).toEqual({
      kind: "meta",
      text: "\\ No newline at end of file",
      oldLine: null,
      newLine: null,
    });
    expect(files[1]!.newPath).toBe("src/old.ts");

    expect(parseUnifiedDiff("")).toEqual([]);
    expect(parseUnifiedDiff("not a unified diff")).toEqual([]);
  });

  it("keeps hunk lines starting with '-- ' or '++ ' inside hunks instead of treating them as file headers", () => {
    const patch = [
      "@@ -1,2 +1,2 @@",
      "--- old comment",
      "-SELECT 1;",
      "+++ added comment",
      "+SELECT 2;",
    ].join("\n");

    const files = parseUnifiedDiff(patch);
    expect(files).toHaveLength(1);
    expect(files[0]!.hunks).toHaveLength(1);
    expect(files[0]!.hunks[0]!.lines).toEqual([
      { kind: "del", text: "-- old comment", oldLine: 1, newLine: null },
      { kind: "del", text: "SELECT 1;", oldLine: 2, newLine: null },
      { kind: "add", text: "++ added comment", oldLine: null, newLine: 1 },
      { kind: "add", text: "SELECT 2;", oldLine: null, newLine: 2 },
    ]);
  });

  it("does not append phantom context rows for trailing newlines or blank lines between files", () => {
    const patch = [
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -0,0 +1,2 @@",
      "+const a = 1;",
      "+const b = 2;",
      "",
      "--- a/src/b.ts",
      "+++ b/src/b.ts",
      "@@ -1,1 +1,1 @@",
      "-x",
      "+y",
      "",
    ].join("\n");

    const files = parseUnifiedDiff(patch);
    expect(files).toHaveLength(2);
    expect(files[0]!.hunks[0]!.lines).toHaveLength(2);
    expect(files[1]!.hunks[0]!.lines).toHaveLength(2);
  });
});
