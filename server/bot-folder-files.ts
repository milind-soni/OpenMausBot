// The files in a bot's conversation folders (task-workspaces/<bot>/<conversation>), for its Library tab: names only,
// newest first. A name is not permission to read the file; the panel shows these as not shared.
import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

import { BOT_LIBRARY_MAX, type BotLibraryFolderFile } from "../shared/bot-library.ts";

/** Folders below a conversation's own folder that are walked; deeper files are not listed. */
const FOLDER_DEPTH = 4;
/** Entries looked at across all of a bot's folders, so a folder holding a huge tree answers quickly. */
const ENTRIES_READ = 5_000;
const SKIPPED_FOLDERS = new Set(["node_modules"]);

async function entries(dir: string): Promise<Dirent[]> {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

/** Regular files only: links are never followed, and hidden names (.git, .claude) are left out. */
export async function listFolderFiles(folders: ReadonlyArray<{ threadId: string; dir: string }>): Promise<BotLibraryFolderFile[]> {
  const files: BotLibraryFolderFile[] = [];
  let read = 0;
  for (const { threadId, dir: root } of folders) {
    const pending: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
    while (pending.length && read < ENTRIES_READ) {
      const { dir, depth } = pending.pop()!;
      for (const entry of await entries(dir)) {
        if (++read > ENTRIES_READ) break;
        if (entry.name.startsWith(".")) continue;
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (depth < FOLDER_DEPTH && !SKIPPED_FOLDERS.has(entry.name)) pending.push({ dir: path, depth: depth + 1 });
        } else if (entry.isFile()) {
          try {
            const stat = await lstat(path);
            if (stat.isFile()) files.push({ threadId, path, at: stat.mtimeMs });
          } catch {
            // Removed since the folder was read.
          }
        }
      }
    }
  }
  return files.sort((a, b) => b.at - a.at).slice(0, BOT_LIBRARY_MAX);
}
