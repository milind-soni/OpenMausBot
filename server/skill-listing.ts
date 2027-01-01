// A GitHub repository's recursive tree listing, read piece by piece: a big repository's is tens of megabytes of JSON.
import { z } from "zod";

import type { FolderEntry } from "./skill-folder.ts";

export type TreeEntry = FolderEntry & { sha: string };

export const TREE = z.object({
  truncated: z.boolean().optional(),
  tree: z.array(z.object({ path: z.string().min(1), mode: z.string(), type: z.string(), sha: z.string(), size: z.number().optional() })),
});

export const treeEntries = (listing: z.infer<typeof TREE>): TreeEntry[] => listing.tree.map((entry) => ({
  path: entry.path,
  sha: entry.sha,
  size: entry.size ?? 0,
  kind: entry.type === "tree" ? "folder" : entry.type === "commit" ? "submodule" : entry.mode === "120000" ? "link" : "file",
  executable: entry.mode === "100755",
}));

export interface WholeListing {
  /** What each folder holds, in GitHub's own order; the repository itself is "". */
  folders: Map<string, TreeEntry[]>;
  entries: number;
  /** All its files together, unpacked. */
  bytes: number;
}

const PIECE_CHARACTERS = 262_144;
/** Only ever between two entries: a quote inside a JSON string has a backslash before it, and one that ends a string is never
 * followed by a letter. GitHub names the path first; with another order the listing is read in one piece. */
const BETWEEN_ENTRIES = '"},{"path":"';

/** Null when GitHub cut the listing off. */
export async function readWholeListing(chunks: AsyncIterable<Uint8Array>): Promise<WholeListing | null> {
  const listing: WholeListing = { folders: new Map(), entries: 0, bytes: 0 };
  let cutOff = false;
  const add = (json: string) => {
    const piece = TREE.parse(JSON.parse(json));
    cutOff ||= piece.truncated === true;
    for (const entry of treeEntries(piece)) {
      const folder = entry.path.slice(0, Math.max(0, entry.path.lastIndexOf("/")));
      const beside = listing.folders.get(folder);
      if (beside) beside.push(entry);
      else listing.folders.set(folder, [entry]);
      listing.entries++;
      listing.bytes += entry.size;
    }
  };
  const decoder = new TextDecoder();
  let text = "", enough = PIECE_CHARACTERS;
  for await (const chunk of chunks) {
    text += decoder.decode(chunk, { stream: true });
    if (text.length < enough) continue;
    const cut = text.lastIndexOf(BETWEEN_ENTRIES);
    enough = cut < 0 ? text.length * 2 : PIECE_CHARACTERS;
    if (cut < 0) continue;
    add(`${text.slice(0, cut + 2)}]}`);
    text = `{"tree":[${text.slice(cut + 3)}`;
  }
  add(text + decoder.decode());
  return cutOff ? null : listing;
}

/** Everything below `dir`, in the order of a recursive listing of it. */
export function entriesBelow(listing: WholeListing, dir: string): TreeEntry[] {
  const below: TreeEntry[] = [], start = dir ? dir.length + 1 : 0;
  // Security: a listing that repeats nested folders would otherwise double at every level.
  const walked = new Set<string>();
  const walk = (folder: string) => {
    if (walked.has(folder)) return;
    walked.add(folder);
    for (const entry of listing.folders.get(folder) ?? []) {
      below.push({ ...entry, path: entry.path.slice(start) });
      if (entry.kind === "folder") walk(entry.path);
    }
  };
  walk(dir);
  return below;
}
