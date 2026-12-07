import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { botMoveSize } from "./bot-move-size.ts";
import { listBotFiles, MAX_BOT_FILES } from "./cloud-send-files.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function home(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "omb-move-size-"));
  dirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}
const SCOUT = { id: "scout", threadId: "t-main", tasks: [{ threadId: "t-task" }, { threadId: "t-empty" }] } as never;
const heads = () => new Map([["t-main", { rows: 12 }], ["t-task", { rows: 3 }], ["t-other", { rows: 99 }]]);

it("counts what a move lists of the bot's files, by size alone, and its conversations and rows", async () => {
  const dir = home({
    "workspaces/scout/notes.md": "12345", "workspaces/scout/src/a.ts": "123",
    "task-workspaces/scout/t-task/out.csv": "1234567",
    "workspaces/scout/node_modules/pkg/index.js": "never carried", "workspaces/scout/MEMORY.md": "carried otherwise",
    "workspaces/scout/memory/topic.md": "carried otherwise", "workspaces/scout/skills/one/SKILL.md": "carried otherwise",
    "workspaces/scout/.claude/skills/x.md": "an engine's link", "workspaces/pip/other.md": "another bot's",
  });
  // Links are never followed; where making one needs a privilege, the rest still holds.
  try { symlinkSync(join(dir, "workspaces/pip"), join(dir, "workspaces/scout/linked")); } catch {}
  const size = await botMoveSize(dir, SCOUT, { heads });
  expect(size).toEqual({ bytes: 15, files: 3, conversations: 2, rows: 15, cap: MAX_BOT_FILES, overCap: false });
  const listed = await listBotFiles(dir, ["scout"]);
  expect([listed.length, listed.reduce((sum, file) => sum + file.size, 0)], "the same files a move's own listing holds").toEqual([size.files, size.bytes]);
});

it("says a bot is over the most files a listing holds, and is not at exactly that many; nothing is cut short unsaid", async () => {
  const files = Object.fromEntries(Array.from({ length: 6 }, (_, index) => [`workspaces/scout/dir${index % 2}/f${index}.txt`, "ab"]));
  const dir = home(files);
  expect(await botMoveSize(dir, SCOUT, { heads, cap: 6 }), "at the cap").toMatchObject({ files: 6, bytes: 12, cap: 6, overCap: false });
  expect(await botMoveSize(dir, SCOUT, { heads, cap: 7 })).toMatchObject({ files: 6, overCap: false });
  const over = await botMoveSize(dir, SCOUT, { heads, cap: 5 });
  expect(over, "one past the cap: counting stops there and says so").toMatchObject({ files: 6, cap: 5, overCap: true });
  expect(await botMoveSize(dir, SCOUT, { heads, cap: 2 })).toMatchObject({ files: 3, bytes: 6, cap: 2, overCap: true });
});

it("a bot with no folder and no stored row is nothing to carry", async () => {
  expect(await botMoveSize(home({}), { id: "new", threadId: "t-new" } as never, { heads })).toEqual({ bytes: 0, files: 0, conversations: 0, rows: 0, cap: MAX_BOT_FILES, overCap: false });
});
