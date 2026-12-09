import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { filesHolding, filesText, scanFiles } from "./file-scan.ts";

const roots: string[] = [];
const root = () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-file-scan-"));
  roots.push(dir);
  return dir;
};
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it("finds a needle in nested files, skips named folders, and reads a missing root as empty", () => {
  const dir = root();
  mkdirSync(join(dir, "a", "b"), { recursive: true });
  mkdirSync(join(dir, "node_modules"));
  writeFileSync(join(dir, "a", "b", "c.json"), "token-123");
  writeFileSync(join(dir, "top.txt"), "nothing");
  writeFileSync(join(dir, "node_modules", "x.js"), "token-123");
  expect(filesHolding(dir, "token-123", { skipDirs: ["node_modules"] })).toEqual([join("a", "b", "c.json")]);
  expect(filesHolding(dir, "token-123")).toEqual([join("a", "b", "c.json"), join("node_modules", "x.js")]);
  expect(filesText(join(dir, "gone"))).toEqual([]);
});

it.skipIf(process.platform === "win32")("skips links unless asked to follow them", () => {
  const dir = root(), outside = root();
  writeFileSync(join(outside, "secret"), "token-123");
  symlinkSync(join(outside, "secret"), join(dir, "link"));
  expect(filesHolding(dir, "token-123")).toEqual([]);
  expect(filesHolding(dir, "token-123", { followLinks: true })).toEqual(["link"]);
});

it("looks again when a file vanishes mid-scan, so a file renamed meanwhile is still read", () => {
  const dir = root();
  writeFileSync(join(dir, "a.tmp"), "token-123");
  writeFileSync(join(dir, "b"), "other");
  let renamed = false;
  const found = filesHolding(dir, "token-123", { include: (path) => {
    if (!renamed && path.endsWith("a.tmp")) { renamed = true; renameSync(join(dir, "a.tmp"), join(dir, "a.json")); }
    return true;
  } });
  expect(found).toEqual(["a.json"]);
});

it("skips what vanishes on its last look, and throws any other error", () => {
  const dir = root();
  writeFileSync(join(dir, "churn"), "x");
  writeFileSync(join(dir, "kept"), "y");
  const seen = scanFiles(dir, (path) => path.slice(dir.length + 1), { tries: 0, include: (path) => {
    if (path.endsWith("churn")) unlinkSync(path);
    return true;
  } });
  expect(seen).toEqual(["kept"]);
  expect(() => scanFiles(dir, () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); })).toThrow("denied");
});
