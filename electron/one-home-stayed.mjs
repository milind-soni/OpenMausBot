// A computer whose bots moved to My Cloud can end up working in its "This Mac" profile with those same bots: the person
// restored a backup of them there and went on. Its journal still says home is My Cloud (`done`), so every start re-lends
// the frozen copy's folders, may top My Cloud up from that frozen copy, and 30 days after the move deletes it; and the
// bring-home the keep switch offers would restore My Cloud over the frozen copy, not the profile the person uses.
//
// Such a computer is taken as home here, as a bring-home leaves it (`back`, `kept`, the keep switch on), with `profile`
// naming the folder that is now this computer's own: it stays the one that opens, and nothing is imported or rewritten.
// The frozen copy is left exactly as it is, frozen, as a safety copy: only `done` ever forgets it, and with it still
// frozen no new move can start from it. No automation is switched on or off, here or on My Cloud.
//
// It is recognised only from files, before anything runs: a `done` journal (or a `keeping` one not yet under way), the
// place opened last is a profile, the frozen copy is frozen, the profile holds at least half of the frozen copy's bots by
// id (a fresh profile with bots of its own never does), and the profile changed after the freeze.
import nodeFs from "node:fs";
import path from "node:path";

import { PROFILE_ID, profileDir } from "./clean-workspace.mjs";
import { parseJournal, underWay } from "./one-home.mjs";

/** What a bring-home that worked leaves out of the journal, and the failure notes it clears on its way in. */
const DROPPED = ["keptFrom", "keptAt", "offThere", "thawed", "updating", "retryAt", "hourly", "thaw", "switchBack", "webhooks", "lent",
  "error", "errorKey", "errorParams", "failingSince", "tries", "failure", "frozenTries"];

/** The profile that is this computer's own copy now, by the journal; null for any other journal. */
export function stayedProfile(value) {
  const journal = parseJournal(value);
  return journal?.phase === "back" && journal.kept === true && typeof journal.profile === "string" && PROFILE_ID.test(journal.profile) ? journal.profile : null;
}

const readJson = (fs, file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return undefined; } };
const mtime = (fs, file) => { try { return fs.statSync(file).mtimeMs; } catch { return 0; } };
const botIds = (value) => new Set((Array.isArray(value) ? value : Array.isArray(value?.bots) ? value.bots : [])
  .filter((bot) => bot && typeof bot === "object" && typeof bot.id === "string").map((bot) => bot.id));

/**
 * Takes the bots as home in the profile they live in, when this computer is in that state; true when it did.
 * @param {{ journal: { read(): unknown, write(value: unknown): void }, keep: { write(value: unknown): void },
 *   place: { read(): unknown }, dataDir(): string, fs?: typeof nodeFs, now?(): number, log?(line: string): void }} deps
 * `place`: home-place.json, the place opened last. `dataDir`: this computer's own data folder, the frozen copy's.
 */
export function repairStayed({ journal, keep, place, dataDir, fs = nodeFs, now = Date.now, log = () => {} }) {
  let read;
  try { read = journal.read(); } catch { return false; }
  const moved = parseJournal(read);
  if (!moved || moved.forgot || !(moved.phase === "done" || (moved.phase === "keeping" && !underWay(moved)))) return false;
  let last;
  try { last = place.read(); } catch { return false; }
  const id = last && typeof last === "object" ? last.profile : null;
  if (typeof id !== "string" || !PROFILE_ID.test(id)) return false;
  const own = dataDir(), dir = profileDir(own, id), marker = path.join(own, "moved.json");
  if (!fs.existsSync(marker)) return false;
  const frozenBots = botIds(readJson(fs, path.join(own, "bots.json"))), profileBots = botIds(readJson(fs, path.join(dir, "bots.json")));
  const shared = [...frozenBots].filter((bot) => profileBots.has(bot)).length;
  if (!shared || shared * 2 < frozenBots.size) return false;
  const changed = Math.max(...["bots.json", "registry.db", "messages.db", "messages.db-wal"].map((name) => mtime(fs, path.join(dir, name))));
  if (changed <= mtime(fs, marker)) return false;
  const at = now();
  const next = Object.fromEntries(Object.entries(moved).filter(([key]) => !DROPPED.includes(key)));
  // The journal first: back with the switch still off starts nothing while the copy is frozen; the switch on with the
  // journal still `done` would start a bring-home onto the frozen copy.
  journal.write({ ...next, phase: "back", kept: true, told: true, phaseAt: at, profile: id });
  keep.write({ v: 1, on: true, at });
  log(`one home: this computer's bots live in its profile ${id} (${shared} of the moved ones, changed since the move): home is this computer again, in that profile; the frozen copy stays as it is`);
  return true;
}
