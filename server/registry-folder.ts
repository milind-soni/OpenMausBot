// The one way to read the bots, rooms and threads of a data folder the Store does not have open: another folder staged
// for a merge, a backup snapshot, the sentinel's scan, tests. Each part comes back as stored today: the records with
// their threads inline under `tasks`. Today that is bots.json and groups.json as they are; once threads are kept as rows
// (docs/design/threads-in-sqlite.md, stage c) a record saved without `tasks` gets them from the rows here, so no reader
// below this function has to know where threads are kept. Nothing is checked or repaired here, and every reader keeps
// its own rule for a part that is missing or damaged: the errors of reading and parsing come out as they are.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type RegistryPart = "bots" | "rooms";

export const REGISTRY_PART_FILES: Readonly<Record<RegistryPart, string>> = { bots: "bots.json", rooms: "groups.json" };

export interface RegistryFolder {
  /** The file that holds the part's records. */
  file(part: RegistryPart): string;
  /** The part's text with its threads inline: what JSON.parse reads for `records`, and what a search of the registry's
   * own words looks through. Throws as reading throws (ENOENT when the part was never saved). */
  text(part: RegistryPart): string;
  /** The part's records as parsed, threads inline; not validated. Throws as reading or parsing throws. */
  records(part: RegistryPart): unknown;
}

export interface RegistryFolderOptions {
  /** Reads one file as text: a reader with rules of its own (no symbolic links, a size cap) passes it. */
  read?: (file: string) => string;
  /** Where a part is when it is not under its own name in `dataDir`: a link the caller has already followed. */
  at?: Partial<Record<RegistryPart, string>>;
}

/** `dataDir`'s registry, each part read when first asked for and then kept. */
export function readRegistryFolder(dataDir: string, { read = (file) => readFileSync(file, "utf8"), at = {} }: RegistryFolderOptions = {}): RegistryFolder {
  const texts = new Map<RegistryPart, string>(), parsed = new Map<RegistryPart, unknown>();
  const file = (part: RegistryPart) => at[part] ?? join(dataDir, REGISTRY_PART_FILES[part]);
  const text = (part: RegistryPart) => {
    let value = texts.get(part);
    if (value === undefined) texts.set(part, value = read(file(part)));
    return value;
  };
  return {
    file,
    text,
    records(part) {
      if (!parsed.has(part)) parsed.set(part, JSON.parse(text(part)));
      return parsed.get(part);
    },
  };
}
