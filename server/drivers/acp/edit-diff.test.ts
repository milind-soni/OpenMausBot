import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HELD_SECRET_MASK, addHeldSecretScrubber, redactSecretsInText } from "../../redact.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import {
  captureAcpEditDiff,
  EDIT_DIFF_BUDGET,
  EDIT_PLACEMENT_WORK_BUDGET,
  EDIT_TEXT_BUDGET,
  myersDiffLines,
  PRE_EDIT_FILE_LIMIT,
  readPreEditWorkspaceFile,
  TOOL_DIFF_MAX_CHARS,
  TOOL_DIFF_MAX_FILES,
  TOOL_DIFF_MAX_LINES,
  uniqueStartLine,
} from "./edit-diff.ts";
import { redactDiffPatch, redactSingleLinePath, redactWireToolDiff, scrubSourceTextLines } from "./edit-diff-redact.ts";
import { AcpToolTracker } from "./tool-items.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix = "omb-edit-diff-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) await removeTempDir(tempDirs.pop()!);
});

describe("myersDiffLines", () => {
  it("computes minimal diffs with prefix/suffix trimming and aborts over budget", () => {
    const ops = myersDiffLines(["a\n", "b\n", "c\n", "d\n"], ["a\n", "b\n", "X\n", "d\n"], 10);
    expect(ops).toEqual([
      { type: "equal", text: "a\n" },
      { type: "equal", text: "b\n" },
      { type: "delete", text: "c\n" },
      { type: "insert", text: "X\n" },
      { type: "equal", text: "d\n" },
    ]);

    const oldMany = Array.from({ length: 600 }, (_, i) => `old-${i}\n`);
    const newMany = Array.from({ length: 600 }, (_, i) => `new-${i}\n`);
    expect(myersDiffLines(oldMany, newMany, EDIT_DIFF_BUDGET)).toBeUndefined();
  });
});

describe("uniqueStartLine", () => {
  it("matches strictly once on whole-line boundaries within [from, to]", () => {
    const file = ["alpha", "beta", "gamma", "beta", "delta"].join("\n");
    expect(uniqueStartLine(file, "gamma")).toBe(3);
    expect(uniqueStartLine(file, "beta")).toBeUndefined();
    expect(uniqueStartLine(file, "beta", 3, 5)).toBe(4);
    expect(uniqueStartLine(file, "gam")).toBeUndefined();
    expect(uniqueStartLine(file, "")).toBeUndefined();
  });
});

describe("readPreEditWorkspaceFile security invariants", () => {
  it("reads regular files inside cwd and rejects escaping paths, symlinks, NUL bytes, oversized and binary files", () => {
    const root = makeTempDir();
    const outside = makeTempDir("omb-outside-");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "app.ts"), "export const a = 1;\n");
    writeFileSync(join(outside, "secret.txt"), "top secret\n");

    const ok = readPreEditWorkspaceFile("src/app.ts", root);
    expect(ok).toEqual({ kind: "file", text: "export const a = 1;\n", displayPath: "src/app.ts" });

    expect(readPreEditWorkspaceFile("src/missing.ts", root)).toEqual({ kind: "missing", displayPath: "src/missing.ts" });
    expect(readPreEditWorkspaceFile("src/app.ts\0bad", root)).toEqual({ kind: "outside" });
    expect(readPreEditWorkspaceFile("../outside/secret.txt", root)).toEqual({ kind: "outside" });
    expect(readPreEditWorkspaceFile(join(outside, "secret.txt"), root)).toEqual({ kind: "outside" });

    // Reject symlink final target (even if target is inside workspace)
    symlinkSync(join(root, "src", "app.ts"), join(root, "src", "link.ts"));
    expect(readPreEditWorkspaceFile("src/link.ts", root)).toEqual({ kind: "outside" });

    // Reject dangling symlink and directory targets
    symlinkSync(join(root, "src", "does-not-exist.ts"), join(root, "src", "dangling.ts"));
    expect(readPreEditWorkspaceFile("src/dangling.ts", root)).toEqual({ kind: "outside" });
    expect(readPreEditWorkspaceFile("src", root)).toEqual({ kind: "outside" });

    // Reject symlinked directory escaping workspace (existing, nested, and missing files)
    symlinkSync(outside, join(root, "escape-dir"));
    mkdirSync(join(root, "nested"), { recursive: true });
    symlinkSync(outside, join(root, "nested", "escape"));
    expect(readPreEditWorkspaceFile("escape-dir/secret.txt", root)).toEqual({ kind: "outside" });
    expect(readPreEditWorkspaceFile("nested/escape/secret.txt", root)).toEqual({ kind: "outside" });
    expect(readPreEditWorkspaceFile("escape-dir/new-file.txt", root)).toEqual({ kind: "outside" });

    // Real files inside cwd succeed even when cwd itself traverses a symlinked ancestor (like macOS /var -> /private/var)
    const aliasParent = makeTempDir("omb-cwd-alias-");
    const cwdAlias = join(aliasParent, "workspace-link");
    symlinkSync(root, cwdAlias);
    expect(readPreEditWorkspaceFile("src/app.ts", cwdAlias)).toEqual({
      kind: "file",
      text: "export const a = 1;\n",
      displayPath: "src/app.ts",
    });
    expect(readPreEditWorkspaceFile(join(cwdAlias, "src", "app.ts"), cwdAlias)).toEqual({
      kind: "file",
      text: "export const a = 1;\n",
      displayPath: "src/app.ts",
    });

    // Reject binary file (NUL byte in first 8 KiB)
    writeFileSync(join(root, "src", "image.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a]));
    expect(readPreEditWorkspaceFile("src/image.bin", root)).toEqual({ kind: "binary" });

    // Reject file over PRE_EDIT_FILE_LIMIT
    writeFileSync(join(root, "src", "huge.txt"), "x".repeat(PRE_EDIT_FILE_LIMIT + 1));
    expect(readPreEditWorkspaceFile("src/huge.txt", root)).toEqual({ kind: "unreadable" });
  });

  it("rejects Windows pre-open to post-open identity swaps including two-swap ancestor races", () => {
    const root = makeTempDir();
    const outside = makeTempDir("omb-win-outside-");
    const realTarget = join(root, "src", "app.ts");
    // Distinct 64-bit NTFS-style file IDs that collapse to the same IEEE-754 Number.
    const expectedStat = {
      dev: 1n,
      ino: 9007199254740992n,
      size: 6n,
      isFile: () => true,
      isSymbolicLink: () => false,
    };
    const outsideStat = {
      dev: 1n,
      ino: 9007199254740993n,
      size: 6n,
      isFile: () => true,
      isSymbolicLink: () => false,
    };

    let lstatCalls = 0;
    let opened = false;
    let readCalled = false;
    let closed = false;
    const twoSwap = readPreEditWorkspaceFile("src/app.ts", root, {
      platform: "win32",
      realpathNative: (target) => target,
      lstatBigInt: () => {
        lstatCalls += 1;
        return lstatCalls <= 2 ? expectedStat : outsideStat;
      },
      openSync: () => {
        opened = true;
        return 42;
      },
      fstatBigInt: () => outsideStat,
      readSync: () => {
        readCalled = true;
        return 0;
      },
      closeSync: () => {
        closed = true;
      },
    });
    expect(twoSwap).toEqual({ kind: "outside" });
    expect(opened).toBe(true);
    expect(closed).toBe(true);
    expect(readCalled).toBe(false);

    let initialSwapCalls = 0;
    let initialSwapOpened = false;
    const initialSwap = readPreEditWorkspaceFile("src/app.ts", root, {
      platform: "win32",
      realpathNative: (target) => target,
      lstatBigInt: () => {
        initialSwapCalls += 1;
        return initialSwapCalls === 1 ? expectedStat : outsideStat;
      },
      openSync: () => {
        initialSwapOpened = true;
        return 43;
      },
    });
    expect(initialSwap).toEqual({ kind: "outside" });
    expect(initialSwapOpened).toBe(false);

    let preRealCalls = 0;
    let preRealOpened = false;
    const preRealEscape = readPreEditWorkspaceFile("src/app.ts", root, {
      platform: "win32",
      realpathNative: (target) => {
        preRealCalls += 1;
        return preRealCalls === 3 ? join(outside, "app.ts") : target;
      },
      lstatBigInt: () => expectedStat,
      openSync: () => {
        preRealOpened = true;
        return 44;
      },
    });
    expect(preRealEscape).toEqual({ kind: "outside" });
    expect(preRealOpened).toBe(false);

    let postMismatchCalls = 0;
    let postMismatchRead = false;
    let postMismatchClosed = false;
    const postMismatch = readPreEditWorkspaceFile("src/app.ts", root, {
      platform: "win32",
      realpathNative: (target) => target,
      lstatBigInt: () => {
        postMismatchCalls += 1;
        return postMismatchCalls <= 2 ? expectedStat : outsideStat;
      },
      openSync: () => 45,
      fstatBigInt: () => expectedStat,
      readSync: () => {
        postMismatchRead = true;
        return 0;
      },
      closeSync: () => {
        postMismatchClosed = true;
      },
    });
    expect(postMismatch).toEqual({ kind: "outside" });
    expect(postMismatchClosed).toBe(true);
    expect(postMismatchRead).toBe(false);

    let readDone = false;
    let okClosed = false;
    const ok = readPreEditWorkspaceFile(realTarget, root, {
      platform: "win32",
      realpathNative: (target) => target,
      lstatBigInt: () => outsideStat,
      openSync: () => 46,
      fstatBigInt: () => outsideStat,
      readSync: (_fd, buf) => {
        if (readDone) return 0;
        readDone = true;
        return buf.write("hello\n");
      },
      closeSync: () => {
        okClosed = true;
      },
    });
    expect(ok).toEqual({ kind: "file", text: "hello\n", displayPath: "src/app.ts" });
    expect(okClosed).toBe(true);
  });
});

describe("captureAcpEditDiff", () => {
  it("places multi-chunk edits out of order with cumulative line shift and PascalCase precedence", () => {
    const root = makeTempDir();
    const lines = Array.from({ length: 30 }, (_, i) => `const line${i + 1} = ${i + 1};`);
    writeFileSync(join(root, "demo.ts"), lines.join("\r\n") + "\r\n");

    const diff = captureAcpEditDiff(
      {
        title: "Run multi_replace_file_content?",
        kind: "edit",
        rawInput: {
          TargetFile: join(root, "demo.ts"),
          target_file: join(root, "wrong.ts"),
          ReplacementChunks: [
            {
              TargetContent: "const line25 = 25;",
              target_content: "const line1 = 1;",
              ReplacementContent: "const line25 = 250;",
              StartLine: 20,
              EndLine: 28,
            },
            {
              TargetContent: "const line5 = 5;",
              ReplacementContent: "const line5a = 5;\nconst line5b = 50;\nconst line5c = 500;",
              start_line: 3,
              end_line: 8,
            },
          ],
        },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );

    expect(diff).toBeDefined();
    expect(diff?.path).toBe("demo.ts");
    expect(diff?.located).toBeUndefined();
    expect(diff?.added).toBe(4);
    expect(diff?.removed).toBe(2);
    // First hunk at line 5 adds +2 net lines, so second hunk at old line 25 shifts to new line 27.
    expect(diff?.patch).toContain("@@ -5,1 +5,3 @@");
    expect(diff?.patch).toContain("@@ -25,1 +27,1 @@");
  });

  it("supports snake_case aliases, approval titles, and locations fallback", () => {
    const root = makeTempDir();
    writeFileSync(join(root, "notes.md"), "one\ntwo\nthree\ntwo\nfour\n");

    const diff = captureAcpEditDiff(
      {
        title: "Running edit_file",
        rawInput: {
          old_string: "two",
          new_string: "TWO",
        },
        locations: [{ path: join(root, "notes.md"), line: 3 }],
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );

    expect(diff).toBeDefined();
    expect(diff?.path).toBe("notes.md");
    expect(diff?.located).toBeUndefined();
    expect(diff?.patch).toContain("@@ -4,1 +4,1 @@");
  });

  it("emits unlocated snippet hunks when ambiguous or unreadable, and omits mixed placed/unplaced chunks", () => {
    const root = makeTempDir();
    writeFileSync(join(root, "dup.ts"), "dup\nunique\ndup\n");

    const unplaced = captureAcpEditDiff(
      {
        title: "replace_file_content",
        rawInput: {
          target_file: "dup.ts",
          target_content: "dup",
          replacement_content: "updated",
        },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );
    expect(unplaced?.located).toBe(false);
    expect(unplaced?.added).toBe(1);
    expect(unplaced?.removed).toBe(1);

    const mixed = captureAcpEditDiff(
      {
        title: "multi_replace_file_content",
        rawInput: {
          TargetFile: "dup.ts",
          ReplacementChunks: [
            { TargetContent: "unique", ReplacementContent: "changed" },
            { TargetContent: "dup", ReplacementContent: "ambiguous" },
          ],
        },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );
    expect(mixed).toBeUndefined();
  });

  it("applies final-newline, CRLF-only, truncated-input, and text-budget omission guards", () => {
    const root = makeTempDir();
    writeFileSync(join(root, "a.txt"), "hello\nworld\n");

    // Final-newline mismatch on non-empty replacement
    expect(
      captureAcpEditDiff(
        {
          title: "edit_file",
          rawInput: { path: "a.txt", old_string: "hello\n", new_string: "hello" },
        },
        { cwd: root, allowDiskRead: true, status: "pending" },
      ),
    ).toBeUndefined();

    // Clearing a target without trailing newline
    expect(
      captureAcpEditDiff(
        {
          title: "edit_file",
          rawInput: { path: "a.txt", old_string: "hello", new_string: "" },
        },
        { cwd: root, allowDiskRead: true, status: "pending" },
      ),
    ).toBeUndefined();

    // Whole-line delete WITH trailing newline is allowed
    const wholeLineDel = captureAcpEditDiff(
      {
        title: "edit_file",
        rawInput: { path: "a.txt", old_string: "hello\n", new_string: "" },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );
    expect(wholeLineDel?.removed).toBe(1);
    expect(wholeLineDel?.added).toBe(0);

    // CRLF-only change
    expect(
      captureAcpEditDiff(
        {
          title: "edit_file",
          rawInput: { path: "a.txt", old_string: "hello\r\n", new_string: "hello\n" },
        },
        { cwd: root, allowDiskRead: true, status: "pending" },
      ),
    ).toBeUndefined();

    // Truncated input guard
    expect(
      captureAcpEditDiff(
        {
          title: "edit_file",
          rawInput: {
            path: "a.txt",
            old_string: "[Earlier output truncated]\n\nhello",
            new_string: "world",
          },
        },
        { cwd: root, allowDiskRead: true, status: "pending" },
      ),
    ).toBeUndefined();

    // Over EDIT_TEXT_BUDGET
    expect(
      captureAcpEditDiff(
        {
          title: "edit_file",
          rawInput: { path: "a.txt", old_string: "a".repeat(EDIT_TEXT_BUDGET), new_string: "b" },
        },
        { cwd: root, allowDiskRead: true, status: "pending" },
      ),
    ).toBeUndefined();

    // Empty old_string in chunk edits is omitted instead of emitting a phantom blank deletion
    expect(
      captureAcpEditDiff(
        {
          title: "edit_file",
          rawInput: { path: "a.txt", old_string: "", new_string: "inserted" },
        },
        { cwd: root, allowDiskRead: true, status: "pending" },
      ),
    ).toBeUndefined();
  });

  it("counts and preserves hunk lines starting with '-- ' or '++ ' without confusing them for file headers", () => {
    const root = makeTempDir();
    const delSql = captureAcpEditDiff(
      {
        title: "edit_file",
        content: [{ type: "diff", path: join(root, "query.sql"), oldText: "-- old comment\nSELECT 1;\n", newText: "SELECT 1;\n" }],
      },
      { cwd: root, allowDiskRead: false, status: "completed" },
    );
    expect(delSql).toBeDefined();
    expect(delSql?.removed).toBe(1);
    expect(delSql?.added).toBe(0);
    expect(delSql?.patch).toContain("--- old comment");

    const addPlus = captureAcpEditDiff(
      {
        title: "edit_file",
        content: [{ type: "diff", path: join(root, "notes.txt"), oldText: "header\n", newText: "header\n++ added\n" }],
      },
      { cwd: root, allowDiskRead: false, status: "completed" },
    );
    expect(addPlus).toBeDefined();
    expect(addPlus?.added).toBe(1);
    expect(addPlus?.removed).toBe(0);
    expect(addPlus?.patch).toContain("+++ added");
  });

  it("handles whole-file writes for existing files, ENOENT new files, and already-written in_progress fallback", () => {
    const root = makeTempDir();
    writeFileSync(join(root, "existing.ts"), "export const v = 1;\n");

    const updated = captureAcpEditDiff(
      {
        title: "write_to_file",
        rawInput: { TargetFile: "existing.ts", CodeContent: "export const v = 2;\n" },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );
    expect(updated?.isNew).toBeUndefined();
    expect(updated?.added).toBe(1);
    expect(updated?.removed).toBe(1);
    expect(updated?.patch).toContain("@@ -1,1 +1,1 @@");

    const created = captureAcpEditDiff(
      {
        title: "write_file",
        rawInput: { path: "brand-new.ts", content: "export const fresh = true;\n" },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );
    expect(created?.isNew).toBe(true);
    expect(created?.path).toBe("brand-new.ts");
    expect(created?.added).toBe(1);
    expect(created?.removed).toBe(0);

    // Already written when arriving in_progress -> falls back to ACP diff content
    const fallback = captureAcpEditDiff(
      {
        title: "write_to_file",
        rawInput: { TargetFile: "existing.ts", CodeContent: "export const v = 1;\n" },
        content: [{ type: "diff", path: join(root, "existing.ts"), oldText: "export const v = 0;\n", newText: "export const v = 1;\n" }],
      },
      { cwd: root, allowDiskRead: true, status: "in_progress" },
    );
    expect(fallback?.added).toBe(1);
    expect(fallback?.removed).toBe(1);
    expect(fallback?.patch).toContain("-export const v = 0;");

    // Already written in_progress without ACP diff -> omitted
    expect(
      captureAcpEditDiff(
        {
          title: "write_to_file",
          rawInput: { TargetFile: "existing.ts", CodeContent: "export const v = 1;\n" },
        },
        { cwd: root, allowDiskRead: true, status: "in_progress" },
      ),
    ).toBeUndefined();
  });

  it("handles standard ACP v1 diff content including new files, multi-file cap, truncation, and redaction", () => {
    const root = makeTempDir();
    const acpNew = captureAcpEditDiff(
      {
        title: "Write",
        content: [{ type: "diff", path: join(root, "new.ts"), oldText: null, newText: "const k = 1;\nconst m = 2;\n" }],
      },
      { cwd: root, allowDiskRead: false, status: "completed" },
    );
    expect(acpNew?.isNew).toBe(true);
    expect(acpNew?.path).toBe("new.ts");
    expect(acpNew?.added).toBe(2);
    expect(acpNew?.removed).toBe(0);

    // Multi-file cap at TOOL_DIFF_MAX_FILES sets truncated: true
    const many = Array.from({ length: TOOL_DIFF_MAX_FILES + 3 }, (_, i) => ({
      type: "diff",
      path: join(root, `f${i}.ts`),
      oldText: null,
      newText: `export const n = ${i};\n`,
    }));
    const multi = captureAcpEditDiff({ title: "Edit", content: many }, { cwd: root, allowDiskRead: false });
    expect(multi?.added).toBe(TOOL_DIFF_MAX_FILES);
    expect(multi?.truncated).toBe(true);
    expect(multi?.patch).toContain("f4.ts");
    expect(multi?.patch).not.toContain("f5.ts");

    // Unchanged first entry does not steal firstPath or clear isNew
    const skippedUnchanged = captureAcpEditDiff(
      {
        title: "Edit",
        content: [
          { type: "diff", path: join(root, "same.ts"), oldText: "same\n", newText: "same\n" },
          { type: "diff", path: join(root, "brand-new.ts"), oldText: null, newText: "export const ok = 1;\n" },
        ],
      },
      { cwd: root, allowDiskRead: false },
    );
    expect(skippedUnchanged?.path).toBe("brand-new.ts");
    expect(skippedUnchanged?.isNew).toBe(true);

    // Whole-line truncation by line count
    const longNew = Array.from({ length: TOOL_DIFF_MAX_LINES + 50 }, (_, i) => `const line_${i} = ${i};`).join("\n") + "\n";
    const truncatedByLines = captureAcpEditDiff(
      { title: "Write", content: [{ type: "diff", path: "big.ts", oldText: null, newText: longNew }] },
      { cwd: root, allowDiskRead: false },
    );
    expect(truncatedByLines?.truncated).toBe(true);
    expect(truncatedByLines?.added).toBe(TOOL_DIFF_MAX_LINES + 50);
    expect(truncatedByLines?.patch.split("\n").length).toBeLessThanOrEqual(TOOL_DIFF_MAX_LINES);
    expect(truncatedByLines?.patch.length).toBeLessThanOrEqual(TOOL_DIFF_MAX_CHARS);

    // Whole-line truncation by char budget (fewer than TOOL_DIFF_MAX_LINES lines)
    const wideLines = Array.from({ length: 40 }, (_, i) => `export const wide_${i} = "${"x".repeat(260)}";`).join("\n") + "\n";
    const truncatedByChars = captureAcpEditDiff(
      { title: "Write", content: [{ type: "diff", path: "wide.ts", oldText: null, newText: wideLines }] },
      { cwd: root, allowDiskRead: false },
    );
    expect(truncatedByChars?.truncated).toBe(true);
    expect(truncatedByChars?.added).toBe(40);
    expect(truncatedByChars?.patch.split("\n").length).toBeLessThan(40);
    expect(truncatedByChars?.patch.length).toBeLessThanOrEqual(TOOL_DIFF_MAX_CHARS);

    // Secret redaction (pattern + held secrets) on path and patch
    const remove = addHeldSecretScrubber((text) => text.replaceAll("vault-inline-secret", HELD_SECRET_MASK));
    try {
      const secret = "ghp_" + "a".repeat(36);
      const redacted = captureAcpEditDiff(
        {
          title: "Write",
          content: [{ type: "diff", path: `dir/${secret}.txt`, oldText: null, newText: `TOKEN=${secret}\nVAULT=vault-inline-secret\n` }],
        },
        { cwd: root, allowDiskRead: false },
      );
      expect(redacted?.path).not.toContain(secret);
      expect(redacted?.patch).not.toContain(secret);
      expect(redacted?.patch).not.toContain("vault-inline-secret");
      expect(redacted?.patch).toContain(HELD_SECRET_MASK);
    } finally {
      remove();
    }
  });

  it("masks PEM private keys without prefix corruption across full writes, partial top/middle hunks, unclosed snippets, and repeated redaction", () => {
    const root = makeTempDir();
    const keyLines = Array.from({ length: 26 }, (_, i) => `MIIEowIBAAKCAQEASecretKeyPayloadLine${String(i).padStart(2, "0")}ABCDEFGHIJKLMNOP`);
    const pemFile = [
      "-----BEGIN RSA PRIVATE KEY-----",
      ...keyLines,
      "-----END RSA PRIVATE KEY-----",
      "",
    ].join("\n");

    // Full new PEM file write: zero phantom deletions, all + prefixes intact, byte-for-byte idempotent.
    const newPem = captureAcpEditDiff(
      {
        title: "write_to_file",
        rawInput: { TargetFile: join(root, "key.pem"), CodeContent: pemFile },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );
    expect(newPem?.isNew).toBe(true);
    expect(newPem?.added).toBe(28);
    expect(newPem?.removed).toBe(0);
    expect(newPem?.patch).toContain("+-----BEGIN RSA PRIVATE KEY-----");
    expect(newPem?.patch).toContain("+-----END RSA PRIVATE KEY-----");
    for (const secretLine of keyLines) expect(newPem?.patch).not.toContain(secretLine);
    const secondPass = redactWireToolDiff(newPem!, (s) => redactSecretsInText(s));
    expect(secondPass).toEqual(newPem);

    // Write the PEM file to disk, then edit near the top and in the middle (no BEGIN/END in middle chunk).
    writeFileSync(join(root, "key.pem"), pemFile);

    const topEdit = captureAcpEditDiff(
      {
        title: "replace_file_content",
        rawInput: {
          TargetFile: "key.pem",
          TargetContent: `-----BEGIN RSA PRIVATE KEY-----\n${keyLines[0]}\n${keyLines[1]}`,
          ReplacementContent: `-----BEGIN RSA PRIVATE KEY-----\n${keyLines[0]}\nMIIEowIBAAKCAQEANewTopKeyLine01ABCDEFGHIJKLMNOPQRSTUV`,
        },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );
    expect(topEdit).toBeDefined();
    expect(topEdit?.patch).not.toContain(keyLines[0]!);
    expect(topEdit?.patch).not.toContain(keyLines[1]!);
    expect(topEdit?.patch).not.toContain("NewTopKeyLine01");

    const middleEdit = captureAcpEditDiff(
      {
        title: "replace_file_content",
        rawInput: {
          TargetFile: "key.pem",
          TargetContent: keyLines[13]!,
          ReplacementContent: "MIIEowIBAAKCAQEANewMiddleKeyLine13ABCDEFGHIJKLMNOPQR",
        },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );
    expect(middleEdit).toBeDefined();
    expect(middleEdit?.patch).toContain("@@ -15,1 +15,1 @@");
    expect(middleEdit?.patch).not.toContain(keyLines[13]!);
    expect(middleEdit?.patch).not.toContain("NewMiddleKeyLine13");
    expect(middleEdit?.patch).toContain("-«redacted ");
    expect(middleEdit?.patch).toContain("+«redacted ");

    // Unplaced snippet with unclosed BEGIN ... PRIVATE KEY masks trailing body lines.
    const unclosedSnippet = captureAcpEditDiff(
      {
        title: "replace_file_content",
        rawInput: {
          TargetFile: "missing.pem",
          TargetContent: "-----BEGIN PRIVATE KEY-----\nOldUnclosedSecretBodyLine",
          ReplacementContent: "-----BEGIN PRIVATE KEY-----\nNewUnclosedSecretBodyLine",
        },
      },
      { cwd: root, allowDiskRead: false, status: "pending" },
    );
    expect(unclosedSnippet?.located).toBe(false);
    expect(unclosedSnippet?.patch).not.toContain("OldUnclosedSecretBodyLine");
    expect(unclosedSnippet?.patch).not.toContain("NewUnclosedSecretBodyLine");

    // Substring-in-PEM chunk edit (unplaced because it is not a whole line) still redacts using in-memory fileText.
    const pemSubstring = keyLines[13]!.slice(6, 28);
    const substringEdit = captureAcpEditDiff(
      {
        title: "edit_file",
        rawInput: {
          path: "key.pem",
          old_string: pemSubstring,
          new_string: "NewSubstringSecretBytes99",
        },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );
    expect(substringEdit).toBeDefined();
    expect(substringEdit?.located).toBe(false);
    expect(substringEdit?.patch).not.toContain(pemSubstring);
    expect(substringEdit?.patch).not.toContain("NewSubstringSecretBytes99");
    expect(substringEdit?.patch).toContain("-«redacted ");
    expect(substringEdit?.patch).toContain("+«redacted ");

    // Duplicate-line-in-PEM chunk edit (unplaced because it matches more than once) still redacts both sides.
    const dupLine = "MIIEowIBAAKCAQEADuplicatePemLineXXXXXXXXXXXXXXXXXXXX";
    writeFileSync(
      join(root, "dup-key.pem"),
      [
        "label = safe-value",
        "-----BEGIN RSA PRIVATE KEY-----",
        dupLine,
        dupLine,
        "-----END RSA PRIVATE KEY-----",
        "",
      ].join("\n"),
    );
    const duplicatePemEdit = captureAcpEditDiff(
      {
        title: "edit_file",
        rawInput: {
          path: "dup-key.pem",
          old_string: dupLine,
          new_string: "MIIEowIBAAKCAQEAReplacedDuplicatePemLineYYYYYYYYYYYY",
        },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );
    expect(duplicatePemEdit).toBeDefined();
    expect(duplicatePemEdit?.located).toBe(false);
    expect(duplicatePemEdit?.patch).not.toContain(dupLine);
    expect(duplicatePemEdit?.patch).not.toContain("ReplacedDuplicatePemLine");
    expect(duplicatePemEdit?.patch).toContain("-«redacted ");
    expect(duplicatePemEdit?.patch).toContain("+«redacted ");

    // Non-PEM substring edit in a file that also contains a PEM key stays readable.
    const safeSubstringEdit = captureAcpEditDiff(
      {
        title: "edit_file",
        rawInput: {
          path: "dup-key.pem",
          old_string: "safe-value",
          new_string: "other-value",
        },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );
    expect(safeSubstringEdit?.located).toBe(false);
    expect(safeSubstringEdit?.patch).toContain("-safe-value");
    expect(safeSubstringEdit?.patch).toContain("+other-value");

    // Substring edit inside a single-line PEM block also redacts both sides.
    writeFileSync(
      join(root, "inline-key.txt"),
      'const k = "-----BEGIN PRIVATE KEY-----InlineSecretBodySegment12345-----END PRIVATE KEY-----";\n',
    );
    const inlineSubstringEdit = captureAcpEditDiff(
      {
        title: "edit_file",
        rawInput: {
          path: "inline-key.txt",
          old_string: "InlineSecretBodySegment12345",
          new_string: "NewInlineSecretBodySegment678",
        },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );
    expect(inlineSubstringEdit?.located).toBe(false);
    expect(inlineSubstringEdit?.patch).not.toContain("InlineSecretBodySegment12345");
    expect(inlineSubstringEdit?.patch).not.toContain("NewInlineSecretBodySegment678");
    expect(inlineSubstringEdit?.patch).toContain("-«redacted ");
    expect(inlineSubstringEdit?.patch).toContain("+«redacted ");

    // Single-line PEM substring anchored on BEGIN masks trailing secret bytes and stays idempotent.
    const beginAnchoredEdit = captureAcpEditDiff(
      {
        title: "edit_file",
        rawInput: {
          path: "inline-key.txt",
          old_string: "-----BEGIN PRIVATE KEY-----InlineSecretBodySegment12345",
          new_string: "-----BEGIN PRIVATE KEY-----NewBeginAnchoredSecret67890",
        },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );
    expect(beginAnchoredEdit?.located).toBe(false);
    expect(beginAnchoredEdit?.patch).toContain("------BEGIN PRIVATE KEY----- «redacted ");
    expect(beginAnchoredEdit?.patch).toContain("+-----BEGIN PRIVATE KEY----- «redacted ");
    expect(beginAnchoredEdit?.patch).not.toContain("InlineSecretBodySegment12345");
    expect(beginAnchoredEdit?.patch).not.toContain("NewBeginAnchoredSecret67890");
    expect(redactWireToolDiff(beginAnchoredEdit!, (s) => redactSecretsInText(s))).toEqual(beginAnchoredEdit);

    // Single-line PEM substring anchored on END masks leading secret bytes and stays idempotent.
    const endAnchoredEdit = captureAcpEditDiff(
      {
        title: "edit_file",
        rawInput: {
          path: "inline-key.txt",
          old_string: "InlineSecretBodySegment12345-----END PRIVATE KEY-----",
          new_string: "NewEndAnchoredSecret67890-----END PRIVATE KEY-----",
        },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );
    expect(endAnchoredEdit?.located).toBe(false);
    expect(endAnchoredEdit?.patch).toContain("-----END PRIVATE KEY-----");
    expect(endAnchoredEdit?.patch).toContain("-«redacted ");
    expect(endAnchoredEdit?.patch).toContain("+«redacted ");
    expect(endAnchoredEdit?.patch).not.toContain("InlineSecretBodySegment12345");
    expect(endAnchoredEdit?.patch).not.toContain("NewEndAnchoredSecret67890");
    expect(redactWireToolDiff(endAnchoredEdit!, (s) => redactSecretsInText(s))).toEqual(endAnchoredEdit);

    // Duplicate END marker prepending a new secret body line redacts the inserted secret without over-redacting after END.
    writeFileSync(
      join(root, "two-keys.pem"),
      [
        "-----BEGIN RSA PRIVATE KEY-----",
        "MIIEowIBAAKCAQEAFirstKeyBodyLine01XXXXXXXXXXXXXXXXXX",
        "-----END RSA PRIVATE KEY-----",
        "-----BEGIN RSA PRIVATE KEY-----",
        "MIIEowIBAAKCAQEASecondKeyBodyLine02YYYYYYYYYYYYYYYYY",
        "-----END RSA PRIVATE KEY-----",
        "const trailingSafe = true;",
        "",
      ].join("\n"),
    );
    const dupEndPrepend = captureAcpEditDiff(
      {
        title: "edit_file",
        rawInput: {
          path: "two-keys.pem",
          old_string: "-----END RSA PRIVATE KEY-----",
          new_string: "MIIEowIBAAKCAQEAInsertedAboveEndSecretZZZZZZZZZZZZZZ\n-----END RSA PRIVATE KEY-----\nconst afterEndSafe = 1;",
        },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );
    expect(dupEndPrepend?.located).toBe(false);
    expect(dupEndPrepend?.patch).not.toContain("InsertedAboveEndSecret");
    expect(dupEndPrepend?.patch).toContain("+«redacted ");
    expect(dupEndPrepend?.patch).toContain(" -----END RSA PRIVATE KEY-----");
    expect(dupEndPrepend?.patch).toContain("+const afterEndSafe = 1;");
    expect(redactWireToolDiff(dupEndPrepend!, (s) => redactSecretsInText(s))).toEqual(dupEndPrepend);

    // Consecutive BEGIN markers redact secret payloads before the repeated BEGIN (multi-line, single-line, and unplaced substring) and stay idempotent.
    const multiConsecutiveBegin = captureAcpEditDiff(
      {
        title: "write_to_file",
        rawInput: {
          TargetFile: "consecutive-multi.pem",
          CodeContent: [
            "-----BEGIN PRIVATE KEY-----",
            "SecretPayload1BeforeRepeatBegin-----BEGIN PRIVATE KEY-----",
            "SecretPayload2AfterRepeatBegin",
            "-----END PRIVATE KEY-----",
            "",
          ].join("\n"),
        },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );
    expect(multiConsecutiveBegin?.isNew).toBe(true);
    expect(multiConsecutiveBegin?.patch).not.toContain("SecretPayload1BeforeRepeatBegin");
    expect(multiConsecutiveBegin?.patch).not.toContain("SecretPayload2AfterRepeatBegin");
    expect(multiConsecutiveBegin?.patch).toContain("+«redacted 31 chars» -----BEGIN PRIVATE KEY-----");
    expect(redactWireToolDiff(multiConsecutiveBegin!, (s) => redactSecretsInText(s))).toEqual(multiConsecutiveBegin);

    const singleLineConsecutive =
      "-----BEGIN PRIVATE KEY-----SingleSecretPayload1-----BEGIN PRIVATE KEY-----SingleSecretPayload2\n";
    const singleConsecutiveBegin = captureAcpEditDiff(
      {
        title: "write_to_file",
        rawInput: {
          TargetFile: "consecutive-single.pem",
          CodeContent: singleLineConsecutive,
        },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );
    expect(singleConsecutiveBegin?.isNew).toBe(true);
    expect(singleConsecutiveBegin?.patch).not.toContain("SingleSecretPayload1");
    expect(singleConsecutiveBegin?.patch).not.toContain("SingleSecretPayload2");
    expect(singleConsecutiveBegin?.patch).toContain(
      "+-----BEGIN PRIVATE KEY----- «redacted 20 chars» -----BEGIN PRIVATE KEY----- «redacted 20 chars»",
    );
    expect(redactWireToolDiff(singleConsecutiveBegin!, (s) => redactSecretsInText(s))).toEqual(singleConsecutiveBegin);

    writeFileSync(join(root, "consecutive-single.pem"), singleLineConsecutive);
    const unplacedBeforeRepeatBegin = captureAcpEditDiff(
      {
        title: "edit_file",
        rawInput: {
          path: "consecutive-single.pem",
          old_string: "SingleSecretPayload1",
          new_string: "NewSingleSecretPayload1",
        },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );
    expect(unplacedBeforeRepeatBegin?.located).toBe(false);
    expect(unplacedBeforeRepeatBegin?.patch).not.toContain("SingleSecretPayload1");
    expect(unplacedBeforeRepeatBegin?.patch).not.toContain("NewSingleSecretPayload1");
    expect(unplacedBeforeRepeatBegin?.patch).toContain("-«redacted 20 chars»");
    expect(unplacedBeforeRepeatBegin?.patch).toContain("+«redacted 23 chars»");
    expect(redactWireToolDiff(unplacedBeforeRepeatBegin!, (s) => redactSecretsInText(s))).toEqual(
      unplacedBeforeRepeatBegin,
    );
  });

  it("omits overlapping and duplicate placed chunks instead of emitting negative hunk headers", () => {
    const root = makeTempDir();
    writeFileSync(join(root, "overlap.ts"), "line1\nline2\nline3\nline4\nline5\n");

    const overlapping = captureAcpEditDiff(
      {
        title: "multi_replace_file_content",
        rawInput: {
          TargetFile: "overlap.ts",
          ReplacementChunks: [
            { TargetContent: "line1\nline2\nline3\nline4", ReplacementContent: "collapsed" },
            { TargetContent: "line2", ReplacementContent: "changed2" },
          ],
        },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );
    expect(overlapping).toBeUndefined();

    const duplicate = captureAcpEditDiff(
      {
        title: "multi_replace_file_content",
        rawInput: {
          TargetFile: "overlap.ts",
          ReplacementChunks: [
            { TargetContent: "line3", ReplacementContent: "a" },
            { TargetContent: "line3", ReplacementContent: "b" },
          ],
        },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );
    expect(duplicate).toBeUndefined();
  });

  it("scans long same-line PEM files in linear time while still redacting PEM body hits", () => {
    const root = makeTempDir();
    const longPrefix = "a".repeat(262_144);
    writeFileSync(
      join(root, "long-pem.txt"),
      `${longPrefix} -----BEGIN PRIVATE KEY-----InlineSecretKey98765-----END PRIVATE KEY-----\n`,
    );

    const startMs = performance.now();
    const unrelatedEdit = captureAcpEditDiff(
      {
        title: "edit_file",
        rawInput: { path: "long-pem.txt", old_string: "a", new_string: "b" },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );
    const elapsedMs = performance.now() - startMs;
    expect(elapsedMs).toBeLessThan(200);
    expect(unrelatedEdit?.located).toBe(false);
    expect(unrelatedEdit?.patch).toContain("-a");
    expect(unrelatedEdit?.patch).toContain("+b");

    const pemHitEdit = captureAcpEditDiff(
      {
        title: "edit_file",
        rawInput: {
          path: "long-pem.txt",
          old_string: "InlineSecretKey98765",
          new_string: "NewInlineSecretKey12",
        },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );
    expect(pemHitEdit?.located).toBe(false);
    expect(pemHitEdit?.patch).not.toContain("InlineSecretKey98765");
    expect(pemHitEdit?.patch).not.toContain("NewInlineSecretKey12");
    expect(pemHitEdit?.patch).toContain("-«redacted ");
    expect(pemHitEdit?.patch).toContain("+«redacted ");

    writeFileSync(
      join(root, "long-pem-overlap.txt"),
      `${longPrefix} -----BEGIN PRIVATE KEY-----aSecretTail-----END PRIVATE KEY-----\n`,
    );
    const singleCharPemHit = captureAcpEditDiff(
      {
        title: "edit_file",
        rawInput: { path: "long-pem-overlap.txt", old_string: "a", new_string: "b" },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );
    expect(singleCharPemHit?.located).toBe(false);
    expect(singleCharPemHit?.patch).toContain("-«redacted 1 chars»");
    expect(singleCharPemHit?.patch).toContain("+«redacted 1 chars»");
  });

  it("skips no-op chunks without disk scans and bounds aggregate placement work across distinct chunks", () => {
    const root = makeTempDir();
    const largeFiller = "x\n".repeat(450_000);
    const uniqueLines = Array.from({ length: 20 }, (_, i) => `unique-target-line-${i}`);
    writeFileSync(join(root, "huge-lines.txt"), `${largeFiller}${uniqueLines.join("\n")}\n`);

    let diskReads = 0;
    const noopChunks = Array.from({ length: 80 }, () => ({
      TargetContent: "unique-target-line-0",
      ReplacementContent: "unique-target-line-0",
    }));
    const noopStart = performance.now();
    const noopDiff = captureAcpEditDiff(
      {
        title: "multi_replace_file_content",
        rawInput: { TargetFile: "huge-lines.txt", ReplacementChunks: noopChunks },
      },
      { cwd: root, allowDiskRead: true, status: "pending", onDiskRead: () => { diskReads++; } },
    );
    const noopElapsed = performance.now() - noopStart;
    expect(noopDiff).toBeUndefined();
    expect(diskReads).toBe(0);
    expect(noopElapsed).toBeLessThan(200);

    // Many distinct unwindowed chunks exceed EDIT_PLACEMENT_WORK_BUDGET (~900 KiB * 20 > 8 MiB) -> omitted quickly.
    const distinctChunks = uniqueLines.map((line, i) => ({
      TargetContent: line,
      ReplacementContent: `updated-target-line-${i}`,
    }));
    expect(largeFiller.length * distinctChunks.length).toBeGreaterThan(EDIT_PLACEMENT_WORK_BUDGET);
    const overBudgetDiff = captureAcpEditDiff(
      {
        title: "multi_replace_file_content",
        rawInput: { TargetFile: "huge-lines.txt", ReplacementChunks: distinctChunks },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );
    expect(overBudgetDiff).toBeUndefined();

    // Windowed chunks on the same large file stay well inside EDIT_PLACEMENT_WORK_BUDGET and place cleanly.
    const windowedChunks = uniqueLines.slice(0, 12).map((line, i) => ({
      TargetContent: line,
      ReplacementContent: `windowed-target-line-${i}`,
      StartLine: 450_001 + i,
      EndLine: 450_001 + i,
    }));
    const windowedDiff = captureAcpEditDiff(
      {
        title: "multi_replace_file_content",
        rawInput: { TargetFile: "huge-lines.txt", ReplacementChunks: windowedChunks },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );
    expect(windowedDiff?.located).toBeUndefined();
    expect(windowedDiff?.added).toBe(12);
    expect(windowedDiff?.removed).toBe(12);
    expect(windowedDiff?.patch).toContain("@@ -450001,1 +450001,1 @@");
  });

  it("keeps multi-file diff headers on one line and prevents backslash-line redaction bypasses", () => {
    const root = makeTempDir();
    const injectedPath = join(root, "dir/file\n\\token=SUPERSECRET123456.ts");
    const crlfPath = join(root, "dir/other\r\ntoken=ANOTHERSECRET9876.ts");
    const diff = captureAcpEditDiff(
      {
        title: "Edit",
        content: [
          { type: "diff", path: injectedPath, oldText: "old1\n", newText: "new1\n" },
          { type: "diff", path: crlfPath, oldText: "old2\n", newText: "new2\n" },
        ],
      },
      { cwd: root, allowDiskRead: false, status: "completed" },
    );
    expect(diff).toBeDefined();
    expect(diff?.path).not.toContain("\n");
    expect(diff?.path).not.toContain("\r");
    expect(diff?.path).not.toContain("SUPERSECRET123456");
    expect(diff?.patch).not.toContain("SUPERSECRET123456");
    expect(diff?.patch).not.toContain("ANOTHERSECRET9876");
    const patchLines = diff!.patch.split("\n");
    expect(patchLines.filter((line) => line.startsWith("--- "))).toHaveLength(2);
    expect(patchLines.filter((line) => line.startsWith("+++ "))).toHaveLength(2);
    expect(patchLines.some((line) => line.startsWith("\\"))).toBe(false);
    expect(redactWireToolDiff(diff!, (s) => redactSecretsInText(s))).toEqual(diff);

    // Direct redactDiffPatch preserves genuine no-newline markers while scrubbing non-standard backslash lines.
    const rawPatch = [
      "@@ -1,1 +1,1 @@",
      "-old",
      "\\ No newline at end of file",
      "+new",
      "\\token=DIRECTSECRET54321",
    ].join("\n");
    const scrubbed = redactDiffPatch(rawPatch, (s) => redactSecretsInText(s));
    expect(scrubbed).toContain("\\ No newline at end of file");
    expect(scrubbed).not.toContain("DIRECTSECRET54321");
    expect(scrubbed).toContain("\\token=«redacted ");
    expect(redactDiffPatch(scrubbed, (s) => redactSecretsInText(s))).toBe(scrubbed);
  });

  it("redacts multiline held credentials in paths before normalizing line breaks", () => {
    const root = makeTempDir();
    const remove = addHeldSecretScrubber((text) => text.replaceAll("fixture\nvalue", HELD_SECRET_MASK));
    try {
      const secretRelPath = "dir/fixture\nvalue.txt";
      const secretWithExtraBreak = "dir/fixture\nvalue\nextra.txt";

      const multiFile = captureAcpEditDiff(
        {
          title: "Edit",
          content: [
            { type: "diff", path: join(root, secretRelPath), oldText: "old1\n", newText: "new1\n" },
            { type: "diff", path: join(root, secretWithExtraBreak), oldText: "old2\n", newText: "new2\n" },
          ],
        },
        { cwd: root, allowDiskRead: false, status: "completed" },
      );
      expect(multiFile).toBeDefined();
      expect(multiFile?.path).toBe(`dir/${HELD_SECRET_MASK}.txt`);
      expect(multiFile?.path).not.toContain("fixture");
      expect(multiFile?.path).not.toContain("value");
      expect(multiFile?.path).not.toContain("\n");
      expect(multiFile?.path).not.toContain("\r");
      expect(multiFile?.patch).not.toContain("fixture");
      expect(multiFile?.patch).not.toContain("value");
      expect(multiFile?.patch).toContain(`--- a/dir/${HELD_SECRET_MASK}.txt`);
      expect(multiFile?.patch).toContain(`+++ b/dir/${HELD_SECRET_MASK}.txt`);
      expect(multiFile?.patch).toContain(`--- a/dir/${HELD_SECRET_MASK} extra.txt`);
      expect(multiFile?.patch).toContain(`+++ b/dir/${HELD_SECRET_MASK} extra.txt`);
      const patchLines = multiFile!.patch.split("\n");
      expect(patchLines.filter((line) => line.startsWith("--- "))).toHaveLength(2);
      expect(patchLines.filter((line) => line.startsWith("+++ "))).toHaveLength(2);
      expect(redactWireToolDiff(multiFile!, (s) => redactSecretsInText(s))).toEqual(multiFile);

      const fallbackDiff = captureAcpEditDiff(
        {
          title: "Edit",
          content: [{ type: "diff", path: secretRelPath, oldText: "a\n", newText: "b\n" }],
        },
        { allowDiskRead: false, status: "completed" },
      );
      expect(fallbackDiff?.path).toBe(`dir/${HELD_SECRET_MASK}.txt`);
      expect(fallbackDiff?.path).not.toContain("fixture");
      expect(fallbackDiff?.path).not.toContain("value");

      const reRedacted = redactWireToolDiff(
        {
          path: secretWithExtraBreak,
          patch: "@@ -1,1 +1,1 @@\n-old\n+new",
          added: 1,
          removed: 1,
        },
        (s) => redactSecretsInText(s),
      );
      expect(reRedacted.path).toBe(`dir/${HELD_SECRET_MASK} extra.txt`);
      expect(reRedacted.path).not.toContain("fixture");
      expect(reRedacted.path).not.toContain("value");

      expect(readPreEditWorkspaceFile(secretRelPath, root)).toEqual({
        kind: "missing",
        displayPath: `dir/${HELD_SECRET_MASK}.txt`,
      });

      if (process.platform !== "win32") {
        mkdirSync(join(root, "dir"), { recursive: true });
        writeFileSync(join(root, secretRelPath), "alpha\nbeta\n");
        const disk = readPreEditWorkspaceFile(secretRelPath, root);
        expect(disk).toEqual({
          kind: "file",
          text: "alpha\nbeta\n",
          displayPath: `dir/${HELD_SECRET_MASK}.txt`,
        });
        const onDiskEdit = captureAcpEditDiff(
          {
            title: "edit_file",
            kind: "edit",
            rawInput: { path: secretRelPath, old_string: "beta", new_string: "BETA" },
          },
          { cwd: root, allowDiskRead: true, status: "pending" },
        );
        expect(onDiskEdit?.path).toBe(`dir/${HELD_SECRET_MASK}.txt`);
        expect(onDiskEdit?.path).not.toContain("fixture");
        expect(onDiskEdit?.path).not.toContain("value");
        expect(onDiskEdit?.patch).not.toContain("fixture");
        expect(onDiskEdit?.patch).not.toContain("value");
      }
    } finally {
      remove();
    }
  });

  it("masks multiline held credentials spanning patch deletions, additions, and context lines while keeping hunk counts valid", () => {
    const assertValidHunkLineCounts = (patch: string): void => {
      const headerRe = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
      const lines = patch.split("\n");
      let idx = 0;
      let hunksSeen = 0;
      while (idx < lines.length) {
        const match = headerRe.exec(lines[idx]!);
        if (!match) {
          idx++;
          continue;
        }
        hunksSeen++;
        const expectedOld = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
        const expectedNew = match[4] !== undefined ? Number.parseInt(match[4], 10) : 1;
        let actualOld = 0;
        let actualNew = 0;
        idx++;
        while (idx < lines.length) {
          const line = lines[idx]!;
          if (headerRe.test(line) || line.startsWith("diff --git ")) {
            break;
          }
          if (line === "\\ No newline at end of file") {
            idx++;
            continue;
          }
          if (line.startsWith("-")) actualOld++;
          else if (line.startsWith("+")) actualNew++;
          else if (line.startsWith(" ") || line === "") {
            actualOld++;
            actualNew++;
          } else {
            throw new Error(`Unexpected hunk body line: ${JSON.stringify(line)}`);
          }
          idx++;
        }
        expect(actualOld).toBe(expectedOld);
        expect(actualNew).toBe(expectedNew);
      }
      expect(hunksSeen).toBeGreaterThan(0);
    };

    expect(() =>
      assertValidHunkLineCounts(`@@ -1,2 +1,2 @@\n ${HELD_SECRET_MASK}\n-${HELD_SECRET_MASK}\n+${HELD_SECRET_MASK}\n+extra`),
    ).toThrow(/expected 3 to be 2/i);
    expect(() =>
      assertValidHunkLineCounts(`@@ -1,2 +1,2 @@\n ${HELD_SECRET_MASK}\n-${HELD_SECRET_MASK}\n+${HELD_SECRET_MASK}\n+++ extra`),
    ).toThrow(/expected 3 to be 2/i);

    const root = makeTempDir();
    const remove = addHeldSecretScrubber((text) =>
      text
        .replaceAll("fixture\nvalue", HELD_SECRET_MASK)
        .replaceAll("foo\n-----BEGIN", HELD_SECRET_MASK),
    );
    try {
      const delDiff = captureAcpEditDiff(
        {
          title: "Edit",
          content: [
            {
              type: "diff",
              path: join(root, "del.ts"),
              oldText: "keep-top\nfixture\nvalue\nkeep-bottom\n",
              newText: "keep-top\nreplaced1\nreplaced2\nkeep-bottom\n",
            },
          ],
        },
        { cwd: root, allowDiskRead: false, status: "completed" },
      );
      expect(delDiff).toBeDefined();
      expect(delDiff!.patch).not.toContain("fixture");
      expect(delDiff!.patch).not.toContain("value");
      expect(delDiff!.patch).toContain(" keep-top");
      expect(delDiff!.patch).toContain(" keep-bottom");
      expect(delDiff!.patch).toContain("+replaced1");
      expect(delDiff!.patch).toContain("+replaced2");
      assertValidHunkLineCounts(delDiff!.patch);
      expect(redactWireToolDiff(delDiff!, (s) => redactSecretsInText(s))).toEqual(delDiff);

      const addDiff = captureAcpEditDiff(
        {
          title: "Edit",
          content: [
            {
              type: "diff",
              path: join(root, "add.ts"),
              oldText: "keep-top\nold1\nold2\nkeep-bottom\n",
              newText: "keep-top\nfixture\nvalue\nkeep-bottom\n",
            },
          ],
        },
        { cwd: root, allowDiskRead: false, status: "completed" },
      );
      expect(addDiff).toBeDefined();
      expect(addDiff!.patch).not.toContain("fixture");
      expect(addDiff!.patch).not.toContain("value");
      expect(addDiff!.patch).toContain(" keep-top");
      expect(addDiff!.patch).toContain(" keep-bottom");
      assertValidHunkLineCounts(addDiff!.patch);
      expect(redactWireToolDiff(addDiff!, (s) => redactSecretsInText(s))).toEqual(addDiff);

      const ctxDelDiff = captureAcpEditDiff(
        {
          title: "Edit",
          content: [
            {
              type: "diff",
              path: join(root, "ctx-del.ts"),
              oldText: "top\nfixture\nvalue\nbottom\n",
              newText: "top\nfixture\nsafe\nbottom\n",
            },
          ],
        },
        { cwd: root, allowDiskRead: false, status: "completed" },
      );
      expect(ctxDelDiff).toBeDefined();
      expect(ctxDelDiff!.patch).not.toContain("fixture");
      expect(ctxDelDiff!.patch).not.toContain("value");
      expect(ctxDelDiff!.patch).toContain(" top");
      expect(ctxDelDiff!.patch).toContain("+safe");
      expect(ctxDelDiff!.patch).toContain(" bottom");
      assertValidHunkLineCounts(ctxDelDiff!.patch);
      expect(redactWireToolDiff(ctxDelDiff!, (s) => redactSecretsInText(s))).toEqual(ctxDelDiff);

      const ctxAddDiff = captureAcpEditDiff(
        {
          title: "Edit",
          content: [
            {
              type: "diff",
              path: join(root, "ctx-add.ts"),
              oldText: "top\nfixture\nsafe\nbottom\n",
              newText: "top\nfixture\nvalue\nbottom\n",
            },
          ],
        },
        { cwd: root, allowDiskRead: false, status: "completed" },
      );
      expect(ctxAddDiff).toBeDefined();
      expect(ctxAddDiff!.patch).not.toContain("fixture");
      expect(ctxAddDiff!.patch).not.toContain("value");
      expect(ctxAddDiff!.patch).toContain(" top");
      expect(ctxAddDiff!.patch).toContain("-safe");
      expect(ctxAddDiff!.patch).toContain(" bottom");
      assertValidHunkLineCounts(ctxAddDiff!.patch);
      expect(redactWireToolDiff(ctxAddDiff!, (s) => redactSecretsInText(s))).toEqual(ctxAddDiff);

      const bothSidesCtxPatch = [
        "@@ -1,2 +1,2 @@",
        " head fixture",
        "-value oldTail",
        "+value newTail",
      ].join("\n");
      const scrubbedBothSides = redactDiffPatch(bothSidesCtxPatch, (s) => redactSecretsInText(s));
      expect(scrubbedBothSides).not.toContain("fixture");
      expect(scrubbedBothSides).not.toContain("value");
      assertValidHunkLineCounts(scrubbedBothSides);
      expect(redactDiffPatch(scrubbedBothSides, (s) => redactSecretsInText(s))).toBe(scrubbedBothSides);

      const pemOverlapPatch = [
        "@@ -0,0 +1,4 @@",
        "+foo",
        "+-----BEGIN PRIVATE KEY-----",
        "+SUPER_SECRET_PEM_BODY_LINE",
        "+-----END PRIVATE KEY-----",
      ].join("\n");
      const scrubbedPemOverlap = redactDiffPatch(pemOverlapPatch, (s) => redactSecretsInText(s));
      expect(scrubbedPemOverlap).not.toContain("SUPER_SECRET_PEM_BODY_LINE");
      expect(scrubbedPemOverlap).not.toContain("foo");
      expect(scrubbedPemOverlap).not.toContain("-----BEGIN");
      assertValidHunkLineCounts(scrubbedPemOverlap);
      expect(redactDiffPatch(scrubbedPemOverlap, (s) => redactSecretsInText(s))).toBe(scrubbedPemOverlap);

      const repeatedAnchorPatch = [
        "@@ -1,3 +1,1 @@",
        "-fixture",
        "-value",
        " fixture",
      ].join("\n");
      const scrubbedRepeated = redactDiffPatch(repeatedAnchorPatch, (s) => redactSecretsInText(s));
      expect(scrubbedRepeated).toBe([
        "@@ -1,3 +1,1 @@",
        `-${HELD_SECRET_MASK}`,
        `-${HELD_SECRET_MASK}`,
        " fixture",
      ].join("\n"));
      assertValidHunkLineCounts(scrubbedRepeated);

      const pemInlinePlusMultiline = [
        "@@ -0,0 +1,3 @@",
        '+const k = "-----BEGIN PRIVATE KEY-----InlineSecretBody-----END PRIVATE KEY-----";',
        "+fixture",
        "+value",
      ].join("\n");
      const scrubbedInlinePlus = redactDiffPatch(pemInlinePlusMultiline, (s) => redactSecretsInText(s));
      expect(scrubbedInlinePlus).not.toContain("InlineSecretBody");
      expect(scrubbedInlinePlus).not.toContain("fixture");
      expect(scrubbedInlinePlus).not.toContain("value");
      expect(scrubbedInlinePlus).toContain('+const k = "-----BEGIN PRIVATE KEY----- «redacted 16 chars» -----END PRIVATE KEY-----";');
      assertValidHunkLineCounts(scrubbedInlinePlus);
      expect(redactDiffPatch(scrubbedInlinePlus, (s) => redactSecretsInText(s))).toBe(scrubbedInlinePlus);

      const token = "ghp_" + "q".repeat(36);
      const tokenAndMultilineCtx = [
        "@@ -1,2 +1,2 @@",
        ` ${token} fixture`,
        "-value",
        "+safe",
      ].join("\n");
      const scrubbedTokenCtx = redactDiffPatch(tokenAndMultilineCtx, (s) => redactSecretsInText(s));
      expect(scrubbedTokenCtx).not.toContain(token);
      expect(scrubbedTokenCtx).not.toContain("fixture");
      expect(scrubbedTokenCtx).not.toContain("value");
      expect(scrubbedTokenCtx).toContain("+safe");
      assertValidHunkLineCounts(scrubbedTokenCtx);
      expect(redactDiffPatch(scrubbedTokenCtx, (s) => redactSecretsInText(s))).toBe(scrubbedTokenCtx);

      const expandingPatch = [
        "@@ -1,2 +1,2 @@",
        "-expand-me",
        "-keep-old",
        "+keep-new1",
        "+keep-new2",
      ].join("\n");
      const scrubbedExpanding = redactDiffPatch(expandingPatch, (s) =>
        s.replaceAll("expand-me", "lineA\nlineB\nlineC"),
      );
      expect(scrubbedExpanding).toBe([
        "@@ -1,2 +1,2 @@",
        "-lineA lineB lineC",
        "-keep-old",
        "+keep-new1",
        "+keep-new2",
      ].join("\n"));
      assertValidHunkLineCounts(scrubbedExpanding);
    } finally {
      remove();
    }
  });

  it("masks PEM bodies before held-value scrubbing in paths even when a held value overlaps the PEM marker", () => {
    const root = makeTempDir();
    const removeBegin = addHeldSecretScrubber((text) =>
      text
        .replaceAll("BEGIN PRIVATE", HELD_SECRET_MASK)
        .replaceAll("fixture\nvalue", HELD_SECRET_MASK),
    );
    try {
      const pemMultiline = "dir/-----BEGIN PRIVATE KEY-----\nSECRET_KEY_BODY_LINE\n-----END PRIVATE KEY-----";
      const scrubbedPem = redactSingleLinePath(pemMultiline, redactSecretsInText);
      expect(scrubbedPem).not.toContain("SECRET_KEY_BODY_LINE");
      expect(scrubbedPem).not.toContain("BEGIN PRIVATE");
      expect(scrubbedPem).not.toContain("\n");
      expect(scrubbedPem).not.toContain("\r");
      expect(redactSingleLinePath(scrubbedPem, redactSecretsInText)).toBe(scrubbedPem);

      const pemCrlf = "dir/-----BEGIN PRIVATE KEY-----\r\nCRLF_SECRET_BODY\r\n-----END PRIVATE KEY-----";
      const scrubbedCrlf = redactSingleLinePath(pemCrlf, redactSecretsInText);
      expect(scrubbedCrlf).not.toContain("CRLF_SECRET_BODY");
      expect(scrubbedCrlf).not.toContain("BEGIN PRIVATE");
      expect(scrubbedCrlf).not.toContain("\n");
      expect(scrubbedCrlf).not.toContain("\r");
      expect(redactSingleLinePath(scrubbedCrlf, redactSecretsInText)).toBe(scrubbedCrlf);

      const pemUnclosed = "dir/-----BEGIN PRIVATE KEY-----\nUNCLOSED_SECRET_TAIL\nMORE_SECRET";
      const scrubbedUnclosed = redactSingleLinePath(pemUnclosed, redactSecretsInText);
      expect(scrubbedUnclosed).not.toContain("UNCLOSED_SECRET_TAIL");
      expect(scrubbedUnclosed).not.toContain("MORE_SECRET");
      expect(scrubbedUnclosed).not.toContain("BEGIN PRIVATE");
      expect(scrubbedUnclosed).not.toContain("\n");
      expect(redactSingleLinePath(scrubbedUnclosed, redactSecretsInText)).toBe(scrubbedUnclosed);

      const pemInline = "dir/-----BEGIN PRIVATE KEY-----INLINE_SECRET_BODY-----END PRIVATE KEY-----";
      const scrubbedInline = redactSingleLinePath(pemInline, redactSecretsInText);
      expect(scrubbedInline).not.toContain("INLINE_SECRET_BODY");
      expect(scrubbedInline).not.toContain("BEGIN PRIVATE");
      expect(scrubbedInline).not.toContain("\n");
      expect(redactSingleLinePath(scrubbedInline, redactSecretsInText)).toBe(scrubbedInline);

      const fallbackDiff = captureAcpEditDiff(
        {
          title: "Edit",
          content: [
            {
              type: "diff",
              path: "dir\\-----BEGIN PRIVATE KEY-----\nWIN_SECRET_BODY\n-----END PRIVATE KEY-----",
              oldText: "old\n",
              newText: "new\n",
            },
          ],
        },
        { allowDiskRead: false, status: "completed" },
      );
      expect(fallbackDiff?.path).not.toContain("WIN_SECRET_BODY");
      expect(fallbackDiff?.path).not.toContain("BEGIN PRIVATE");
      expect(fallbackDiff?.path).not.toContain("\n");
      expect(fallbackDiff?.patch).not.toContain("WIN_SECRET_BODY");

      const workspaceDiff = captureAcpEditDiff(
        {
          title: "Edit",
          content: [
            {
              type: "diff",
              path: join(root, pemMultiline),
              oldText: "old\n",
              newText: "new\n",
            },
          ],
        },
        { cwd: root, allowDiskRead: false, status: "completed" },
      );
      expect(workspaceDiff?.path).not.toContain("SECRET_KEY_BODY_LINE");
      expect(workspaceDiff?.path).not.toContain("BEGIN PRIVATE");
      expect(workspaceDiff?.path).not.toContain("\n");

      const plainMultiline = redactSingleLinePath("dir/fixture\nvalue.txt", redactSecretsInText);
      expect(plainMultiline).toBe(`dir/${HELD_SECRET_MASK}.txt`);
      expect(plainMultiline).not.toContain("\n");
    } finally {
      removeBegin();
    }

    const removeMultilineOverlap = addHeldSecretScrubber((text) =>
      text.replaceAll("foo\n-----BEGIN", HELD_SECRET_MASK),
    );
    try {
      const pemPrefixOverlap = "dir/foo\n-----BEGIN PRIVATE KEY-----\nSECRET_KEY_BODY_LINE\n-----END PRIVATE KEY-----";
      const scrubbedPrefix = redactSingleLinePath(pemPrefixOverlap, redactSecretsInText);
      expect(scrubbedPrefix).not.toContain("SECRET_KEY_BODY_LINE");
      expect(scrubbedPrefix).not.toContain("foo");
      expect(scrubbedPrefix).not.toContain("-----BEGIN");
      expect(scrubbedPrefix).not.toContain("\n");
      expect(scrubbedPrefix).not.toContain("\r");
      expect(redactSingleLinePath(scrubbedPrefix, redactSecretsInText)).toBe(scrubbedPrefix);
    } finally {
      removeMultilineOverlap();
    }

    const removeSpanningPrefixAndBody = addHeldSecretScrubber((text) =>
      text
        .replaceAll("token-prefix\n-----BEGIN PRIVATE KEY-----\nbody", HELD_SECRET_MASK)
        .replaceAll("token-prefix\n-----BEGIN PRIVATE KEY-----\nSECRET_KEY", HELD_SECRET_MASK)
        .replaceAll("fixture\nvalue", HELD_SECRET_MASK),
    );
    try {
      const fullSpan = redactSingleLinePath(
        "token-prefix\n-----BEGIN PRIVATE KEY-----\nbody",
        redactSecretsInText,
      );
      expect(fullSpan).not.toContain("token-prefix");
      expect(fullSpan).not.toContain("body");
      expect(fullSpan).not.toContain("\n");
      expect(redactSingleLinePath(fullSpan, redactSecretsInText)).toBe(fullSpan);

      const partialBodySpan = redactSingleLinePath(
        "dir/token-prefix\n-----BEGIN PRIVATE KEY-----\nSECRET_KEY_BODY_LINE",
        redactSecretsInText,
      );
      expect(partialBodySpan).not.toContain("token-prefix");
      expect(partialBodySpan).not.toContain("SECRET_KEY");
      expect(partialBodySpan).not.toContain("_BODY_LINE");
      expect(partialBodySpan).toContain("dir/");
      expect(redactSingleLinePath(partialBodySpan, redactSecretsInText)).toBe(partialBodySpan);

      expect(redactSingleLinePath("dir/fixture\nvalue.txt", redactSecretsInText)).toBe(`dir/${HELD_SECRET_MASK}.txt`);
    } finally {
      removeSpanningPrefixAndBody();
    }
  });

  it("masks multiline credentials spanning outside visible hunk context and preserves idempotence when a held value removes a PEM END marker", () => {
    const root = makeTempDir();
    const fiveLineSecret = ["cred-line-1", "cred-line-2", "cred-line-3", "cred-line-4", "cred-line-5"].join("\n");
    const endTailSecret = "-----END PRIVATE KEY-----\nsecret-tail";
    const remove = addHeldSecretScrubber((text) =>
      text
        .replaceAll(fiveLineSecret, HELD_SECRET_MASK)
        .replaceAll(endTailSecret, HELD_SECRET_MASK),
    );
    try {
      const acpDiff = captureAcpEditDiff(
        {
          title: "Edit",
          content: [
            {
              type: "diff",
              path: join(root, "outside-context.ts"),
              oldText: `${fiveLineSecret}\nold-after\nkeep-end\n`,
              newText: `${fiveLineSecret}\nnew-after\nkeep-end\n`,
            },
          ],
        },
        { cwd: root, allowDiskRead: false, status: "completed" },
      );
      expect(acpDiff).toBeDefined();
      for (const fragment of ["cred-line-1", "cred-line-2", "cred-line-3", "cred-line-4", "cred-line-5"]) {
        expect(acpDiff!.patch).not.toContain(fragment);
      }
      expect(acpDiff!.patch).toContain("-old-after");
      expect(acpDiff!.patch).toContain("+new-after");
      expect(redactWireToolDiff(acpDiff!, redactSecretsInText)).toEqual(acpDiff);

      // Placed chunk edit against a disk file where the 5-line credential starts above the replaced chunk.
      const diskPath = join(root, "disk-secret.ts");
      writeFileSync(diskPath, `${fiveLineSecret}\nold-after\nkeep-end\n`);
      const chunkDiff = captureAcpEditDiff(
        {
          title: "Edit",
          kind: "edit",
          rawInput: {
            file_path: diskPath,
            old_string: "cred-line-4\ncred-line-5\nold-after\n",
            new_string: "cred-line-4\ncred-line-5\nnew-after\n",
          },
        },
        { cwd: root, allowDiskRead: true, status: "pending" },
      );
      expect(chunkDiff).toBeDefined();
      for (const fragment of ["cred-line-1", "cred-line-2", "cred-line-3", "cred-line-4", "cred-line-5"]) {
        expect(chunkDiff!.patch).not.toContain(fragment);
      }
      expect(chunkDiff!.patch).toContain("-old-after");
      expect(chunkDiff!.patch).toContain("+new-after");
      expect(redactWireToolDiff(chunkDiff!, redactSecretsInText)).toEqual(chunkDiff);

      // Held value spanning PEM END marker + trailing line must also mask BEGIN so host re-redaction stays idempotent.
      const pemEndDiff = captureAcpEditDiff(
        {
          title: "Edit",
          content: [
            {
              type: "diff",
              path: join(root, "pem-end-overlap.ts"),
              oldText: "-----BEGIN PRIVATE KEY-----\n-----END PRIVATE KEY-----\nsecret-tail\npublic-before\n",
              newText: "-----BEGIN PRIVATE KEY-----\n-----END PRIVATE KEY-----\nsecret-tail\npublic-change\n",
            },
          ],
        },
        { cwd: root, allowDiskRead: false, status: "completed" },
      );
      expect(pemEndDiff).toBeDefined();
      expect(pemEndDiff!.patch).not.toContain("secret-tail");
      expect(pemEndDiff!.patch).not.toContain("-----BEGIN PRIVATE KEY-----");
      expect(pemEndDiff!.patch).toContain("+public-change");
      const secondPass = redactWireToolDiff(pemEndDiff!, redactSecretsInText);
      expect(secondPass).toEqual(pemEndDiff);
      expect(secondPass.patch).toContain("+public-change");

      // Direct redactDiffPatch pass with BEGIN, body, END, secret-tail, and +public-change all inside one hunk.
      const rawPemEndPatch = [
        "@@ -1,5 +1,5 @@",
        " -----BEGIN PRIVATE KEY-----",
        " PEM_BODY_SECRET",
        " -----END PRIVATE KEY-----",
        " secret-tail",
        "-public-before",
        "+public-change",
      ].join("\n");
      const once = redactDiffPatch(rawPemEndPatch, redactSecretsInText);
      expect(once).not.toContain("PEM_BODY_SECRET");
      expect(once).not.toContain("secret-tail");
      expect(once).not.toContain("-----BEGIN PRIVATE KEY-----");
      expect(once).toContain("+public-change");
      const twice = redactDiffPatch(once, redactSecretsInText);
      expect(twice).toBe(once);
      expect(twice).toContain("+public-change");
    } finally {
      remove();
    }

    // Held value spanning public prefix + PEM BEGIN + body must redact both prefix and body,
    // while held value matching BEGIN PRIVATE must still leave PEM body lines masked.
    const removePemOverlap = addHeldSecretScrubber((text) =>
      text
        .replaceAll("tokenprefix\n-----BEGIN PRIVATE KEY-----\nKEYBODY", HELD_SECRET_MASK)
        .replaceAll("BEGIN PRIVATE", HELD_SECRET_MASK),
    );
    try {
      const scrubbedLines = scrubSourceTextLines(
        "old-public\ntokenprefix\n-----BEGIN PRIVATE KEY-----\nKEYBODY\n-----END PRIVATE KEY-----\n",
        redactSecretsInText,
      );
      expect(scrubbedLines.join("\n")).not.toContain("tokenprefix");
      expect(scrubbedLines.join("\n")).not.toContain("KEYBODY");

      const prefixBodyDiff = captureAcpEditDiff(
        {
          title: "Edit",
          content: [
            {
              type: "diff",
              path: join(root, "prefix-body-overlap.ts"),
              oldText: "old-public\ntokenprefix\n-----BEGIN PRIVATE KEY-----\nKEYBODY\n-----END PRIVATE KEY-----\n",
              newText: "new-public\ntokenprefix\n-----BEGIN PRIVATE KEY-----\nKEYBODY\n-----END PRIVATE KEY-----\n",
            },
          ],
        },
        { cwd: root, allowDiskRead: false, status: "completed" },
      );
      expect(prefixBodyDiff).toBeDefined();
      expect(prefixBodyDiff!.patch).not.toContain("tokenprefix");
      expect(prefixBodyDiff!.patch).not.toContain("KEYBODY");
      expect(prefixBodyDiff!.patch).toContain("+new-public");
      expect(redactWireToolDiff(prefixBodyDiff!, redactSecretsInText)).toEqual(prefixBodyDiff);

      const beginOnlyDiff = captureAcpEditDiff(
        {
          title: "Edit",
          content: [
            {
              type: "diff",
              path: join(root, "begin-only-overlap.ts"),
              oldText: "public-before\n-----BEGIN PRIVATE KEY-----\nSECRET_KEY_BODY\n-----END PRIVATE KEY-----\n",
              newText: "public-after\n-----BEGIN PRIVATE KEY-----\nSECRET_KEY_BODY\n-----END PRIVATE KEY-----\n",
            },
          ],
        },
        { cwd: root, allowDiskRead: false, status: "completed" },
      );
      expect(beginOnlyDiff).toBeDefined();
      expect(beginOnlyDiff!.patch).not.toContain("BEGIN PRIVATE");
      expect(beginOnlyDiff!.patch).not.toContain("SECRET_KEY_BODY");
      expect(beginOnlyDiff!.patch).toContain("+public-after");
      expect(redactWireToolDiff(beginOnlyDiff!, redactSecretsInText)).toEqual(beginOnlyDiff);
    } finally {
      removePemOverlap();
    }

    // Two hunks inside one placed disk chunk: hunk 1 inserts lines, hunk 2 edits a later PEM body line.
    const multiHunkPath = join(root, "multi-hunk-pem.ts");
    const multiOldLines = [
      "header-1",
      "header-2",
      "target-top",
      "mid-1",
      "mid-2",
      "mid-3",
      "mid-4",
      "mid-5",
      "mid-6",
      "mid-7",
      "mid-8",
      "-----BEGIN PRIVATE KEY-----",
      "OLD_PEM_SECRET_LINE",
      "-----END PRIVATE KEY-----",
      "footer-1",
    ];
    const multiNewLines = [
      "header-1",
      "header-2",
      "target-top",
      "ins-1",
      "ins-2",
      "ins-3",
      "ins-4",
      "mid-1",
      "mid-2",
      "mid-3",
      "mid-4",
      "mid-5",
      "mid-6",
      "mid-7",
      "mid-8",
      "-----BEGIN PRIVATE KEY-----",
      "NEW_PEM_SECRET_LINE",
      "-----END PRIVATE KEY-----",
      "footer-1",
    ];
    writeFileSync(multiHunkPath, `${multiOldLines.join("\n")}\n`);
    const multiHunkDiff = captureAcpEditDiff(
      {
        title: "Edit",
        kind: "edit",
        rawInput: {
          file_path: multiHunkPath,
          old_string: `${multiOldLines.slice(1).join("\n")}\n`,
          new_string: `${multiNewLines.slice(1).join("\n")}\n`,
        },
      },
      { cwd: root, allowDiskRead: true, status: "pending" },
    );
    expect(multiHunkDiff).toBeDefined();
    expect(multiHunkDiff!.patch).toContain("@@ -10,6 +14,6 @@");
    expect(multiHunkDiff!.patch).not.toContain("OLD_PEM_SECRET_LINE");
    expect(multiHunkDiff!.patch).not.toContain("NEW_PEM_SECRET_LINE");
    expect(redactWireToolDiff(multiHunkDiff!, redactSecretsInText)).toEqual(multiHunkDiff);
  });
});

describe("AcpToolTracker diff lifecycle and sticky capture", () => {
  it("limits a tracker without workspace reads to the supplied snippet", () => {
    const root = makeTempDir();
    const path = join(root, "notes.txt");
    writeFileSync(path, "private line\nold text\n");
    const tracker = new AcpToolTracker(false);
    const started = tracker.start("e", {
      title: "edit_file", kind: "edit", rawInput: { path, old_string: "old text", new_string: "new text" },
    }, root);
    expect(started.diff?.located).toBe(false);
    expect(started.diff?.patch).toContain("+new text");
    expect(started.diff?.patch).not.toContain("private line");
    expect(tracker.start("w", { title: "write_file", kind: "edit", rawInput: { path, content: "new text" } }, root).diff).toBeUndefined();
  });

  it("preserves pre-edit diff across post-edit updates and synthesizes delayed ACP diff without disk reads", () => {
    const root = makeTempDir();
    const target = join(root, "calc.ts");
    writeFileSync(target, "line1\nline2\nline3\nline4\n");

    const tracker = new AcpToolTracker();
    const ended = new Set<string>();

    const started = tracker.start(
      "edit-1",
      {
        title: "edit_file",
        kind: "edit",
        rawInput: { path: target, old_string: "line3", new_string: "LINE_THREE" },
      },
      root,
    );
    expect(started.diff?.patch).toContain("@@ -3,1 +3,1 @@");

    // Mutate file on disk; subsequent update drops rawInput -> sticky diff preserved.
    writeFileSync(target, "line1\nline2\nLINE_THREE\nline4\n");
    const afterUpdate = tracker.update("edit-1", { title: "edit_file" }, ended, root, "completed");
    expect(afterUpdate).toBeNull();

    // Delayed ACP diff on a tool_call that started with no diff
    const delayedStart = tracker.start("edit-2", { title: "edit_file", kind: "edit" }, root);
    expect(delayedStart.diff).toBeUndefined();
    const delayedUpdate = tracker.update(
      "edit-2",
      {
        title: "edit_file",
        kind: "edit",
        content: [{ type: "diff", path: target, oldText: "a\n", newText: "b\n" }],
      },
      ended,
      root,
      "completed",
    );
    expect(delayedUpdate?.diff?.path).toBe("calc.ts");
    expect(delayedUpdate?.diff?.added).toBe(1);
    expect(delayedUpdate?.diff?.removed).toBe(1);

    // Failed edit never fabricates a diff
    const failedStart = tracker.start(
      "edit-3",
      {
        title: "edit_file",
        kind: "edit",
        status: "failed",
        rawInput: { path: target, old_string: "a", new_string: "b" },
      } as Record<string, unknown>,
      root,
    );
    expect(failedStart.diff).toBeUndefined();
  });

  it("keeps pre-edit disk reads enabled on status-less tool_call_update and deduplicates disk reads per item", () => {
    const root = makeTempDir();
    const target = join(root, "delayed.ts");
    writeFileSync(target, "one\ntwo\nthree\nfour\n");

    const tracker = new AcpToolTracker();
    const ended = new Set<string>();

    // Start with omitted status (ACP default: pending) and no rawInput yet.
    const started = tracker.start("d-1", { title: "edit_file", kind: "edit" }, root);
    expect(started.diff).toBeUndefined();

    // Follow-up delta provides rawInput with status === undefined (unchanged -> still pending).
    const placed = tracker.update(
      "d-1",
      {
        title: "edit_file",
        kind: "edit",
        rawInput: { path: target, old_string: "three", new_string: "THREE" },
      },
      ended,
      root,
      undefined,
    );
    expect(placed?.diff?.located).toBeUndefined();
    expect(placed?.diff?.patch).toContain("@@ -3,1 +3,1 @@");

    // Failed/omitted disk attempt marks diskReadAttempted so later pending updates never re-read post-edit disk.
    const tracker2 = new AcpToolTracker();
    const target2 = join(root, "once.ts");
    writeFileSync(target2, "same\n");
    tracker2.start(
      "d-2",
      {
        title: "write_to_file",
        kind: "edit",
        rawInput: { TargetFile: target2, CodeContent: "same\n" },
      },
      root,
    );
    // Even if disk changes later and another status-less update arrives, diskReadAttempted stops a second disk read.
    writeFileSync(target2, "mutated-later\n");
    const second = tracker2.update(
      "d-2",
      {
        title: "write_to_file",
        kind: "edit",
        rawInput: { TargetFile: target2, CodeContent: "same\n" },
      },
      ended,
      root,
      undefined,
    );
    expect(second).toBeNull();
  });

  it("cleans up tracked state on terminal status, ended items, and restarted itemIds", () => {
    const root = makeTempDir();
    const target = join(root, "cleanup.ts");
    writeFileSync(target, "one\ntwo\nthree\n");

    const tracker = new AcpToolTracker();
    const internal = tracker as unknown as {
      shown: Map<string, { details: unknown; status: string; kind?: string }>;
      diskReadAttempted: Set<string>;
    };
    const ended = new Set<string>();

    // Terminal start (completed / failed) returns details without retaining entries.
    const terminalCompleted = tracker.start(
      "term-start-ok",
      {
        title: "edit_file",
        kind: "edit",
        status: "completed",
        content: [{ type: "diff", path: target, oldText: "one\n", newText: "ONE\n" }],
      } as Record<string, unknown>,
      root,
    );
    expect(terminalCompleted.diff?.path).toBe("cleanup.ts");
    expect(internal.shown.has("term-start-ok")).toBe(false);
    expect(internal.diskReadAttempted.has("term-start-ok")).toBe(false);

    tracker.start(
      "term-start-fail",
      {
        title: "edit_file",
        kind: "edit",
        status: "failed",
        rawInput: { path: target, old_string: "one", new_string: "ONE" },
      } as Record<string, unknown>,
      root,
    );
    expect(internal.shown.has("term-start-fail")).toBe(false);
    expect(internal.diskReadAttempted.has("term-start-fail")).toBe(false);

    // Terminal update when unchanged (returns null) still clears all tracked state.
    const s1 = tracker.start(
      "term-upd-unchanged",
      {
        title: "edit_file",
        kind: "edit",
        rawInput: { path: target, old_string: "two", new_string: "TWO" },
      },
      root,
    );
    expect(s1.diff?.patch).toContain("@@ -2,1 +2,1 @@");
    expect(internal.shown.get("term-upd-unchanged")?.status).toBe("pending");
    expect(internal.diskReadAttempted.has("term-upd-unchanged")).toBe(true);
    expect(tracker.update("term-upd-unchanged", { title: "edit_file" }, ended, root, "in_progress")).toBeNull();
    expect(internal.shown.get("term-upd-unchanged")?.status).toBe("in_progress");
    expect(tracker.update("term-upd-unchanged", { title: "edit_file" }, ended, root, "completed")).toBeNull();
    expect(internal.shown.has("term-upd-unchanged")).toBe(false);
    expect(internal.diskReadAttempted.has("term-upd-unchanged")).toBe(false);

    // Terminal update when returning an item.updated event computes it first, then clears all tracked state.
    tracker.start("term-upd-changed", { title: "edit_file", kind: "edit" }, root);
    expect(internal.shown.get("term-upd-changed")?.status).toBe("pending");
    const updated = tracker.update(
      "term-upd-changed",
      {
        title: "edit_file",
        kind: "edit",
        content: [{ type: "diff", path: target, oldText: "three\n", newText: "THREE\n" }],
      },
      ended,
      root,
      "completed",
    );
    expect(updated?.diff?.patch).toContain("+THREE");
    expect(internal.shown.has("term-upd-changed")).toBe(false);
    expect(internal.diskReadAttempted.has("term-upd-changed")).toBe(false);

    // Terminal failed update also clears all tracked state.
    tracker.start(
      "term-upd-failed",
      {
        title: "edit_file",
        kind: "edit",
        rawInput: { path: target, old_string: "one", new_string: "ONE" },
      },
      root,
    );
    expect(internal.shown.get("term-upd-failed")?.status).toBe("pending");
    expect(tracker.update("term-upd-failed", { title: "edit_file" }, ended, root, "failed")).toBeNull();
    expect(internal.shown.has("term-upd-failed")).toBe(false);
    expect(internal.diskReadAttempted.has("term-upd-failed")).toBe(false);

    // ended.has(itemId) cleans up retained state.
    tracker.start(
      "ended-item",
      {
        title: "edit_file",
        kind: "edit",
        rawInput: { path: target, old_string: "one", new_string: "ONE" },
      },
      root,
    );
    expect(internal.shown.get("ended-item")?.status).toBe("pending");
    ended.add("ended-item");
    expect(tracker.update("ended-item", { title: "edit_file" }, ended, root, "pending")).toBeNull();
    expect(internal.shown.has("ended-item")).toBe(false);
    expect(internal.diskReadAttempted.has("ended-item")).toBe(false);

    // Re-calling start() clears stale diskReadAttempted so a fresh pre-edit disk read succeeds.
    writeFileSync(target, "same\n");
    tracker.start(
      "reused-id",
      {
        title: "write_to_file",
        kind: "edit",
        rawInput: { TargetFile: target, CodeContent: "same\n" },
      },
      root,
    );
    expect(internal.diskReadAttempted.has("reused-id")).toBe(true);
    tracker.start("reused-id", { title: "edit_file", kind: "edit" }, root);
    expect(internal.diskReadAttempted.has("reused-id")).toBe(false);
    const freshPlaced = tracker.update(
      "reused-id",
      {
        title: "edit_file",
        kind: "edit",
        rawInput: { path: target, old_string: "same", new_string: "UPDATED" },
      },
      ended,
      root,
      undefined,
    );
    expect(freshPlaced?.diff?.located).toBeUndefined();
    expect(freshPlaced?.diff?.patch).toContain("@@ -1,1 +1,1 @@");
  });
});
