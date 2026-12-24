// A computer whose bots moved to My Cloud can end up working in a "This Mac" profile with those same bots: the person
// restored a backup of them there and went on. Its journal still says home is My Cloud (`done`), and the bring-home the
// keep switch starts would restore My Cloud over the frozen copy, not the profile the person uses.
//
// Nothing here acts by itself. When the person turns "Keep this computer's bots on this computer" on while such a profile
// is the one open (or else the one opened last), the bring-home (one-home.mjs `comeHome`) takes that profile as
// this computer's home: `back`, `kept`, with `profile` naming it. My Cloud's data is kept first as a backup file to import
// whenever wanted, and the frozen copy is left exactly as it is, frozen, as a safety copy. The frozen copy is never deleted
// by itself, whether or not a profile holds its bots.
import nodeFs from "node:fs";
import path from "node:path";

import { PROFILE_ID, profileDir, profilesDir } from "./clean-workspace.mjs";
import { parseJournal } from "./one-home.mjs";

/** The profile that is this computer's own copy now, by the journal; null for any other journal. */
export function stayedProfile(value) {
  const journal = parseJournal(value);
  return journal?.phase === "back" && journal.kept === true && typeof journal.profile === "string" && PROFILE_ID.test(journal.profile) ? journal.profile : null;
}

const readJson = (fs, file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return undefined; } };
const mtime = (fs, file) => { try { return fs.statSync(file).mtimeMs; } catch { return 0; } };
const botIds = (value) => new Set((Array.isArray(value) ? value : Array.isArray(value?.bots) ? value.bots : [])
  .filter((bot) => bot && typeof bot === "object" && typeof bot.id === "string").map((bot) => bot.id));

/** Whether profile `id` holds this computer's moved bots: the frozen copy (`dataDir`) is frozen, the profile holds at
 * least half of its bots by id (only a restore or an import shares ids; a fresh profile never does), and the profile
 * changed after the freeze. */
export function holdsMovedBots({ dataDir, id, fs = nodeFs }) {
  if (typeof id !== "string" || !PROFILE_ID.test(id) || typeof dataDir !== "string" || !dataDir) return false;
  const dir = profileDir(dataDir, id), marker = path.join(dataDir, "moved.json");
  if (!fs.existsSync(marker)) return false;
  const frozenBots = botIds(readJson(fs, path.join(dataDir, "bots.json"))), profileBots = botIds(readJson(fs, path.join(dir, "bots.json")));
  const shared = [...frozenBots].filter((bot) => profileBots.has(bot)).length;
  if (!shared || shared * 2 < frozenBots.size) return false;
  const changed = Math.max(...["bots.json", "registry.db", "messages.db", "messages.db-wal"].map((name) => mtime(fs, path.join(dir, name))));
  return changed > mtime(fs, marker);
}

/** The profile taken as home when keep is turned on: `running` when it holds this computer's moved bots
 * (holdsMovedBots), else `remembered`, the one opened last (home-place.json), when it does; null otherwise, even when
 * another profile holds them (heldInProfile): which one is home is then the person's to show by opening it. */
export function movedBotsProfile({ dataDir, running = null, remembered = null, fs = nodeFs }) {
  if (typeof dataDir !== "string" || !dataDir) return null;
  return [running, remembered].find((id) => id && holdsMovedBots({ dataDir, id, fs })) ?? null;
}

/** Whether any profile holds this computer's moved bots: its frozen copy is then their only other copy here, and My
 * Cloud never comes home over it by itself. */
export function heldInProfile({ dataDir, fs = nodeFs }) {
  if (typeof dataDir !== "string" || !dataDir) return false;
  let names = [];
  try { names = fs.readdirSync(profilesDir(dataDir)); } catch { return false; }
  return names.some((id) => holdsMovedBots({ dataDir, id, fs }));
}
