import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { readRegistryFolder } from "./registry-folder.ts";

const ROOT = join(import.meta.dirname, "..");
const scratch: string[] = [];
const directory = () => { const path = mkdtempSync(join(tmpdir(), "omb-registry-folder-")); scratch.push(path); return path; };
afterEach(() => { for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }); });

const BOTS = [{ id: "bot", threadId: "t1", tasks: [{ threadId: "t1", title: "See attachments/plan.png" }] }];
const ROOMS = [{ id: "room", threadId: "r1", memberIds: ["bot"], tasks: [{ threadId: "r1" }] }];

/** Tests that intentionally inspect the raw JSON wire/layout/backup bytes rather than reading persisted threads. */
const RAW_LAYOUT_TEST_ALLOWLIST = new Set([
  "server/bots-text.test.ts",
  "server/owned-file.test.ts",
  "server/registry-bytes.test.ts",
  "server/registry-c1-backups.test.ts",
  "server/registry-c2-flipping.test.ts",
  "server/registry-c2-reader.test.ts",
  "server/registry-c2-recovery.test.ts",
  "server/registry-c2-start.e2e.test.ts",
  "server/registry-c2-store.test.ts",
  "server/registry-c2-writer.test.ts",
  "server/registry-folder.test.ts",
  "server/registry-rollback-matrix.test.ts",
  "server/registry-rows-faults.test.ts",
  "server/registry-rows-review.test.ts",
  "server/registry-rows.diff.test.ts",
  "server/registry-rows.test.ts",
  "server/registry-save.test.ts",
  "server/registry-shape.test.ts",
  "server/registry-store-narrow.test.ts",
  "server/registry-store.test.ts",
  "server/registry-threads.test.ts",
  "server/store.test.ts",
  "server/workspace-backup-team-private.test.ts",
  "server/workspace-backup-thread-rows.test.ts",
  "server/workspace-backup.test.ts",
]);

/** Matches direct `JSON.parse(readFileSync(...bots.json|groups.json...))` followed by `.tasks` on the same statement. */
const DIRECT_THREAD_READ = /JSON\.parse\(\s*readFileSync\([^)]*["'](?:bots|groups)\.json["'][^)]*\)[\s\S]{0,200}?\.tasks\b/;

describe("readRegistryFolder: a data folder's bots and rooms with their threads inline, for readers outside the Store", () => {
  it("returns each part as stored, its text included, read once", () => {
    const root = directory();
    writeFileSync(join(root, "bots.json"), JSON.stringify(BOTS));
    writeFileSync(join(root, "groups.json"), JSON.stringify(ROOMS));
    const reads: string[] = [];
    const folder = readRegistryFolder(root, { read: (file) => { reads.push(file); return readFileSync(file, "utf8"); } });
    expect(folder.records("bots")).toEqual(BOTS);
    expect(folder.records("rooms")).toEqual(ROOMS);
    expect(folder.text("bots")).toBe(JSON.stringify(BOTS));
    expect(folder.records("bots")).toBe(folder.records("bots"));
    expect(reads).toEqual([join(root, "bots.json"), join(root, "groups.json")]);
  });

  it("lets every reader keep its own rule for a part never saved or damaged: the errors come out as they are", () => {
    const root = directory();
    writeFileSync(join(root, "groups.json"), "{not json");
    const folder = readRegistryFolder(root);
    expect(() => folder.records("bots")).toThrow(expect.objectContaining({ code: "ENOENT" }));
    expect(() => folder.records("rooms")).toThrow(SyntaxError);
  });

  it("reads a part from where the caller found it, when that is not its own name in the folder", () => {
    const root = directory(), elsewhere = join(directory(), "moved.json");
    writeFileSync(elsewhere, JSON.stringify(BOTS));
    expect(readRegistryFolder(root, { at: { bots: elsewhere } }).records("bots")).toEqual(BOTS);
  });

  it("guards against tests reading bots.json or groups.json directly for threads (use server/testing/registry.ts)", () => {
    const files = execFileSync("git", ["ls-files", "server", "scripts"], { cwd: ROOT, encoding: "utf8" })
      .split("\n")
      .filter((file) => file.endsWith(".test.ts") && !RAW_LAYOUT_TEST_ALLOWLIST.has(file));
    const offenders: string[] = [];
    for (const file of files) {
      const full = join(ROOT, file);
      if (!existsSync(full)) continue;
      const content = readFileSync(full, "utf8");
      if (DIRECT_THREAD_READ.test(content)) offenders.push(file);
    }
    expect(offenders, "Read persisted threads via server/testing/registry.ts (`readRegistry` / `storedThread`) instead of parsing bots.json/groups.json directly").toEqual([]);
  });
});
