// What the person pointed at, marked or drew in the bot's browser, waiting in the composer beside the page's own picks.
import { useSyncExternalStore } from "react";
import { POINT_LIMITS, type PointedElement } from "../../shared/app-frame/point";
import type { BrowserPick } from "../../shared/browser-pick";
import { takePointedChips } from "./pointed-chips";
import { randomUuid } from "./random-uuid";

export interface BrowserPickChip extends BrowserPick {
  id: string;
}

let picks: Readonly<Record<string, readonly BrowserPickChip[]>> = {};
const listeners = new Set<() => void>();
const EMPTY: readonly BrowserPickChip[] = [];

function set(next: Readonly<Record<string, readonly BrowserPickChip[]>>) {
  picks = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function browserPicksFor(threadId: string): readonly BrowserPickChip[] {
  return picks[threadId] ?? EMPTY;
}

export function useBrowserPicks(threadId: string): readonly BrowserPickChip[] {
  return useSyncExternalStore(subscribe, () => browserPicksFor(threadId), () => EMPTY);
}

/** Past the per-message limit a new pick is refused (null), so earlier ones are never dropped. */
export function addBrowserPick(threadId: string, pick: BrowserPick): BrowserPickChip | null {
  const list = browserPicksFor(threadId);
  if (list.length >= POINT_LIMITS.perMessage) return null;
  const chip = { ...pick, id: randomUuid() };
  set({ ...picks, [threadId]: [...list, chip] });
  return chip;
}

/** The person's note on one pick; an empty note removes it. */
export function setBrowserPickNote(threadId: string, id: string, note: string): void {
  const list = picks[threadId];
  if (!list?.some((pick) => pick.id === id)) return;
  const clipped = Array.from(note).slice(0, POINT_LIMITS.note).join("");
  set({ ...picks, [threadId]: list.map((pick) => {
    if (pick.id !== id) return pick;
    const { note: _old, ...rest } = pick;
    return clipped.trim() ? { ...rest, note: clipped } : rest;
  }) });
}

/** Takes one pick out; the caller takes its picture out of the message too. */
export function removeBrowserPick(threadId: string, id: string): BrowserPickChip | null {
  const list = picks[threadId];
  const removed = list?.find((pick) => pick.id === id) ?? null;
  if (removed) set({ ...picks, [threadId]: list!.filter((pick) => pick.id !== id) });
  return removed;
}

/** The file names of a message's attachments, which a pick's picture is named by. */
export function attachedNames(attachments: ReadonlyArray<{ kind: string; name?: string }>): ReadonlySet<string> {
  return new Set(attachments.flatMap((attachment) => (attachment.name ? [attachment.name] : [])));
}

/** The picks a send carries, at most `room` of them, taken out of the composer; a picture the person took off the
 * message is no longer named. `restore` puts them back when the send fails. */
export function takeBrowserPicks(threadId: string, attached: ReadonlySet<string>, room: number): { picks: BrowserPick[]; restore(): void } | null {
  const list = browserPicksFor(threadId);
  const sent = list.slice(0, Math.max(0, room));
  if (!sent.length) return null;
  set({ ...picks, [threadId]: list.slice(sent.length) });
  return {
    picks: sent.map(({ id: _id, picture, note, ...pick }) => ({
      ...pick,
      ...(picture && attached.has(picture) ? { picture } : {}),
      ...(note?.trim() ? { note: note.trim() } : {}),
    })),
    restore: () => set({ ...picks, [threadId]: [...sent, ...browserPicksFor(threadId)].slice(0, POINT_LIMITS.perMessage) }),
  };
}

/** Everything one send points at, the page's picks first, within the per-message limit. `restore` puts all of it back. */
export function takeAllPointed(threadId: string, attachments: ReadonlyArray<{ kind: string; name?: string }>): { pointed: Array<PointedElement | BrowserPick>; restore(): void } | null {
  const points = takePointedChips(threadId);
  const browser = takeBrowserPicks(threadId, attachedNames(attachments), POINT_LIMITS.perMessage - (points?.pointed.length ?? 0));
  if (!points && !browser) return null;
  return {
    pointed: [...(points?.pointed ?? []), ...(browser?.picks ?? [])],
    restore: () => { points?.restore(); browser?.restore(); },
  };
}
