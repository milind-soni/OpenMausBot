// How much of a bot a move would carry, counted without reading any of it: its files as a move lists them
// (cloud-send-files.ts listBotFiles, here by size alone and never hashed), and its conversations and their stored rows.
// A move asks before it copies anything, to refuse a bot too large to carry. Past the most files a listing holds the
// count stops and says so: what it then gives is a floor, never the whole.
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

import { MAX_BOT_FILES, movedFilePath, walksInto } from "./cloud-send-files.ts";
import { threadHeads } from "./message-db.ts";
import type { BotRecord } from "./store.ts";

export interface BotMoveSize {
  /** The bytes of its files. */
  bytes: number;
  files: number;
  /** Its conversations with at least one stored row, and their rows. */
  conversations: number;
  rows: number;
  /** The most files a listing holds. */
  cap: number;
  /** It has more files than `cap`: `files` is cap + 1 and `bytes` is of those counted, both less than the whole. */
  overCap: boolean;
}

export async function botMoveSize(dataDir: string, bot: Pick<BotRecord, "id" | "threadId" | "tasks">,
  { cap = MAX_BOT_FILES, heads = threadHeads }: { cap?: number; heads?: () => ReadonlyMap<string, { rows: number }> } = {}): Promise<BotMoveSize> {
  let files = 0, bytes = 0;
  const walk = async (relative: string): Promise<void> => {
    let names: string[];
    try { names = await readdir(join(dataDir, relative)); } catch { return; }
    for (const name of names) {
      if (files > cap) return;
      const path = `${relative}/${name}`;
      const info = await lstat(join(dataDir, path)).catch(() => null);
      if (!info || name === "node_modules") continue;
      if (info.isDirectory()) { if (walksInto(path)) await walk(path); continue; }
      if (info.isFile() && movedFilePath(path)) { files++; bytes += info.size; }
    }
  };
  if (/^[\w-]{1,128}$/u.test(bot.id)) {
    await walk(`workspaces/${bot.id}`);
    await walk(`task-workspaces/${bot.id}`);
  }
  const stored = heads();
  const threads = [...new Set([bot.threadId, ...(bot.tasks ?? []).map((task) => task.threadId)])].map((threadId) => stored.get(threadId)?.rows ?? 0).filter((rows) => rows > 0);
  return { bytes, files, conversations: threads.length, rows: threads.reduce((sum, rows) => sum + rows, 0), cap, overCap: files > cap };
}
