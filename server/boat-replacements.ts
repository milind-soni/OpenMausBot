// What became of the cloud computers this installation set aside or deleted for their bots (boat-replacements.json): the
// record each automatic replacement's limits are counted from, and each set-aside computer's date is read from.
import { existsSync, readFileSync } from "node:fs";

import { writeFileAtomic } from "./atomic.ts";

const DAY_MS = 24 * 60 * 60_000;
const KEPT_MS = DAY_MS;
const RELAY_BACK_KEPT_MS = 7 * DAY_MS;

/** One replacement, written before it is acted on: a crash after it still counts against the limits and still owes the
 * bot and the person their line. `setAside`: the old computer was set aside under `name`, kept until `until`, and the bot
 * given `newBoxId`; without it the old one was deleted (the person's Replace computer, or a broken one that could not be
 * stopped). `undone`: a set-aside that did not happen or was put back; it still counts against the limits. */
export interface Replacement {
  owner: string;
  boxId: string;
  at: number;
  manual?: true;
  toldBot?: true;
  toldPerson?: true;
  setAside?: { name: string; until: number; newBoxId?: string };
  undone?: true;
  /** Set aside at the relay too (a take-back's, or an automatic one's): set aside there again once it is stopped after the
   * person opened it, or when the first try did not reach the relay. */
  relayAside?: true;
  /** It holds a place among the plan's computers at once all the same: the relay would not free it, or it woke since. */
  counts?: true;
  /** It has its bot's name back, and the relay did not confirm that it is no longer set aside there: told again hourly. */
  relayBack?: true;
  /** Set aside by the person's take-back of another computer: the bot is told once, on its next computer call. */
  swapped?: true;
  /** When the person last opened it (Settings → Desktops): never deleted within a day of that. */
  openedAt?: number;
  /** It was replaced because it never woke, which WAKE_REPLACEMENTS counts. */
  wake?: true;
  /** A set-aside that changed nothing (the provider would not stop or rename it): it counts toward no limit, and the same
   * computer is not tried again until WAKE_REPLACEMENTS.unchangedRetryMs after `refusedAt`. */
  unchanged?: true;
  refusedAt?: number;
  /** An earlier replacement of a computer that was taken back or replaced again since: it only counts against the limits. */
  past?: true;
}

export function createReplacements(deps: { file: string; now(): number; log(line: string): void }) {
  let unreadable = false;
  const load = (): Replacement[] => {
    if (!existsSync(deps.file)) return [];
    try {
      const parsed = JSON.parse(readFileSync(deps.file, "utf8"));
      if (!Array.isArray(parsed)) throw new Error("not a list");
      return parsed.filter((entry): entry is Replacement => typeof entry?.owner === "string" && typeof entry.boxId === "string" && typeof entry.at === "number");
    } catch {
      unreadable = true;
      return [];
    }
  };
  let entries = load();
  if (unreadable) deps.log(`cloud computers: ${deps.file} could not be read, so no computer is set aside or replaced by itself until it can be`);

  const keep = (entry: Replacement) => {
    const age = deps.now() - entry.at;
    return age < KEPT_MS || (entry.setAside !== undefined && !entry.undone) || (entry.relayBack === true && age < RELAY_BACK_KEPT_MS);
  };
  const write = (next: Replacement[]) => {
    entries = next.filter(keep);
    if (!unreadable) writeFileAtomic(deps.file, JSON.stringify(entries));
  };
  const asPast = (entry: Replacement): Replacement[] => {
    if (entry.past) return [entry];
    if (!entry.wake || entry.manual || entry.unchanged) return [];
    return [{ owner: entry.owner, boxId: entry.boxId, at: entry.at, wake: true, past: true, toldBot: true, toldPerson: true }];
  };
  const withoutCurrent = (boxId: string) => entries.flatMap((entry) => entry.boxId === boxId ? asPast(entry) : [entry]);

  return {
    /** The limits cannot be told, so nothing may be replaced by itself. */
    unreadable: (): boolean => unreadable,
    all: (): readonly Replacement[] => entries,
    current: (boxId: string): Replacement | undefined => entries.find((entry) => entry.boxId === boxId && !entry.past),
    /** Makes `record` its computer's current one; the function returned puts back what that computer had before. */
    put(record: Replacement): () => void {
      const before = entries.filter((entry) => entry.boxId === record.boxId);
      write([...withoutCurrent(record.boxId), record]);
      return () => write([...entries.filter((entry) => entry.boxId !== record.boxId), ...before]);
    },
    update(boxId: string, patch: Partial<Replacement>): void {
      write(entries.map((entry) => entry.boxId === boxId && !entry.past ? { ...entry, ...patch } : entry));
    },
    /** The computer is its bot's again, or gone. */
    drop(boxId: string): void { write(withoutCurrent(boxId)); },
  };
}
