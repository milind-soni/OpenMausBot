import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { BOT_LIBRARY_MAX } from "../shared/bot-library.ts";
import { listFolderFiles } from "./bot-folder-files.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function file(path: string, at: number): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "x");
  utimesSync(path, at, at);
}

describe("listFolderFiles", () => {
  it("lists each conversation folder's files, newest first, without hidden names, links, node_modules or deep folders", async () => {
    const root = mkdtempSync(join(tmpdir(), "omb-folder-files-"));
    roots.push(root);
    const one = join(root, "t1"), two = join(root, "t2");
    file(join(one, "report.pdf"), 100);
    file(join(one, "charts", "sales.png"), 300);
    file(join(two, "notes.md"), 200);
    file(join(one, ".claude", "settings.json"), 400);
    file(join(one, "node_modules", "x", "index.js"), 500);
    file(join(one, "a", "b", "c", "d", "e", "deep.txt"), 600);
    file(join(root, "outside.txt"), 700);
    if (process.platform !== "win32") symlinkSync(join(root, "outside.txt"), join(one, "link.txt"));
    const files = await listFolderFiles([{ threadId: "t1", dir: one }, { threadId: "t2", dir: two }, { threadId: "gone", dir: join(root, "gone") }]);
    expect(files.map((each) => [each.threadId, each.path.slice(root.length + 1).replaceAll("\\", "/"), each.at])).toEqual([
      ["t1", "t1/charts/sales.png", 300_000],
      ["t2", "t2/notes.md", 200_000],
      ["t1", "t1/report.pdf", 100_000],
    ]);
  });

  it("sends at most the library's limit", async () => {
    const root = mkdtempSync(join(tmpdir(), "omb-folder-files-"));
    roots.push(root);
    for (let index = 0; index < BOT_LIBRARY_MAX + 5; index += 1) file(join(root, `f${index}.txt`), index + 1);
    const files = await listFolderFiles([{ threadId: "t1", dir: root }]);
    expect(files).toHaveLength(BOT_LIBRARY_MAX);
    expect(files[0]!.path).toBe(join(root, `f${BOT_LIBRARY_MAX + 4}.txt`));
  });
});
