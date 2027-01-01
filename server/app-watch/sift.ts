import { watchedApp } from "./apps/index.ts";
import type { WatchData } from "./state.ts";
import { FOLLOW_MS, type Followed, type Happening, type Listener } from "./types.ts";

/** The one bot that hears about this: a followed conversation before a watch, and of two bots in one conversation the
 *  one that wrote last. */
export function listenerFor(state: Pick<WatchData, "watches" | "followed">, happening: Happening): Listener | null {
  const same = (row: { app: string; accountId: string }) => row.app === happening.app && row.accountId === happening.accountId;
  const open = state.followed.filter((one) => same(one) && !one.closed && happening.at - one.startedAt <= FOLLOW_MS);
  const newest = (rows: Followed[]) => rows.sort((a, b) => b.startedAt - a.startedAt)[0];
  const followed = newest(open.filter((one) => one.subjectId === happening.subjectId))
    // Known risk: without an id this trusts the sender's address, which can be forged.
    ?? newest(open.filter((one) => one.subjectId === undefined && happening.at >= one.startedAt && watchedApp(happening.app)?.answers?.(happening, one)));
  if (followed) return { followed };
  const watch = state.watches.find((one) => same(one) && one.state === "on");
  return watch ? { watch } : null;
}
