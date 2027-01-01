import { createHash } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { inspectOutput } from "./task-file.ts";

let folder: string, root: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "task-output-"));
  root = join(folder, "private");
  mkdirSync(root);
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

it("counts CSV records, not physical lines, and verifies claims against bytes on disk", () => {
  const content = 'id,memo\r\nA,"one,\ntwo"\r\nB,三\r\n';
  const file = join(root, "out.csv");
  writeFileSync(file, content);
  const sha256 = createHash("sha256").update(content).digest("hex");
  expect(inspectOutput(root, file, { rows: 2, content, bytes: Buffer.byteLength(content), sha256 }))
    .toEqual({ file: { path: "out.csv", sha256 }, rows: 2 });
  for (const wrong of [{ rows: 3 }, { content: content.trim() }, { bytes: content.length }, { sha256: "x" }]) {
    expect(inspectOutput(root, "out.csv", wrong).issue).toMatch(/differ/);
  }
});

it("rejects invalid JSON, ragged CSV and truncated output", () => {
  for (const [name, text] of [["a.json", '{"x":'], ["b.csv", "a,b\n1"], ["c.csv", ""], ["d.csv", 'x\n"oops']] as const) {
    writeFileSync(join(root, name), text);
    expect(inspectOutput(root, name).issue).toBeTruthy();
  }
  writeFileSync(join(root, "ok.json"), "[1,2]");
  expect(inspectOutput(root, "ok.json")).toMatchObject({ rows: 2 });
});

it("refuses missing, large, linked, hidden and out-of-task files without exposing contents", () => {
  const outside = join(folder, "secret.json");
  writeFileSync(outside, '"sensitive"');
  writeFileSync(join(root, ".hidden.json"), "{}");
  writeFileSync(join(root, "big.json"), " ".repeat(131072) + "1");
  linkSync(outside, join(root, "alias.json"));
  for (const name of [outside, "../secret.json", "alias.json", ".hidden.json", "missing.json", "big.json"]) {
    expect(inspectOutput(root, name)).toEqual({ issue: expect.stringContaining("private folder") });
  }
});

it.skipIf(process.platform === "win32")("accepts the canonical path of a task beneath an aliased temp directory", () => {
  const physical = join(folder, "temp");
  const alias = join(folder, "alias");
  mkdirSync(join(physical, "task"), { recursive: true });
  symlinkSync(physical, alias);
  const workspace = join(alias, "task");
  const file = join(workspace, "result.json");
  writeFileSync(file, "[]");
  expect(inspectOutput(workspace, realpathSync(file))).toEqual(inspectOutput(workspace, file));
  expect(inspectOutput(workspace, realpathSync(file)).file?.path).toBe("result.json");
});

it.skipIf(process.platform === "win32")("refuses symlinks in the path", () => {
  writeFileSync(join(folder, "external.json"), "{}");
  symlinkSync(folder, join(root, "alias"));
  symlinkSync(join(folder, "external.json"), join(root, "link.json"));
  for (const path of ["link.json", "alias/external.json"]) expect(inspectOutput(root, path).file).toBeUndefined();
});
