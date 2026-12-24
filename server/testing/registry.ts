// The one place tests learn where a data folder keeps its bots, rooms and their threads. Reads go through
// server/registry-folder.ts, as every reader outside the Store does.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { readRegistryFolder, REGISTRY_PART_FILES, type RegistryFolder, type RegistryPart } from "../registry-folder.ts";

/** A bot as persisted, with its threads under `tasks`. */
export type StoredBot = any;
/** A room as persisted, with its threads under `tasks`. */
export type StoredRoom = any;

export interface StoredRegistry {
  bots: StoredBot[];
  rooms: StoredRoom[];
}

export const REGISTRY_FILES = REGISTRY_PART_FILES;

function readRecords(folder: RegistryFolder, part: RegistryPart): any[] {
  try {
    return folder.records(part) as any[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** Every bot and room in `dataDir`, each with its threads, read when first looked at; a part never saved reads as
 * empty, a damaged one throws. */
export function readRegistry(dataDir: string): StoredRegistry {
  const folder = readRegistryFolder(dataDir);
  let bots: StoredBot[] | undefined;
  let rooms: StoredRoom[] | undefined;
  return {
    get bots() { return bots ??= readRecords(folder, "bots"); },
    get rooms() { return rooms ??= readRecords(folder, "rooms"); },
  };
}

export function storedThread(dataDir: string, ownerId: string, threadId: string): any {
  const registry = readRegistry(dataDir);
  const owner = registry.bots.find((bot) => bot.id === ownerId) ?? registry.rooms.find((room) => room.id === ownerId);
  return owner?.tasks?.find((task: any) => task.threadId === threadId);
}

/** Replaces the parts given, for a server that is not running; a part left out stays as it is. */
export function writeRegistry(dataDir: string, registry: Partial<StoredRegistry>): void {
  if (registry.bots !== undefined) writeFileSync(join(dataDir, REGISTRY_FILES.bots), JSON.stringify(registry.bots), { mode: 0o600 });
  if (registry.rooms !== undefined) writeFileSync(join(dataDir, REGISTRY_FILES.rooms), JSON.stringify(registry.rooms), { mode: 0o600 });
}
