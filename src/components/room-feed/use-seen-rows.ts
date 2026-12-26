import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react";

import type { Group } from "@/state/store";
import { api } from "@/state/store";
import type { FeedRowData } from "./RoomFeedRow";

/** How long a row's newest words stand on screen before they count as read. */
export const SEEN_MS = 1_000;

type Row = Pick<FeedRowData, "threadId" | "mark" | "held" | "at" | "lastReplyAt">;
type Patched = Partial<Group> & { id: string };

const newestAt = (row: Row) => row.lastReplyAt ?? row.at;

/** The threads whose newest words, at the foot of their row, are in the feed's sight with nothing over them. */
function inSight(scroller: HTMLElement, bottomInset: number): Set<string> {
  const box = scroller.getBoundingClientRect(), frame = scroller.closest<HTMLElement>("[data-glass-frame]");
  const top = box.top + (frame ? Number.parseFloat(getComputedStyle(frame).getPropertyValue("--glass-top")) || 0 : 0), bottom = box.bottom - bottomInset;
  const seen = new Set<string>();
  for (const row of scroller.querySelectorAll<HTMLElement>("li[data-feed-thread][data-feed-mark=unread]")) {
    const at = row.getBoundingClientRect(), foot = at.bottom - 4;
    if (at.height > 0 && foot > top && foot <= bottom && scroller.contains(document.elementFromPoint(at.left + at.width / 2, foot))) seen.add(row.dataset.feedThread!);
  }
  return seen;
}

/** What was seen is read: a row whose newest words stood on screen for a moment, in a window the person is in. A mark
 * they made themselves holds while they stay, and ends when they come back to the chat and see it. */
export function useSeenRows(scrollRef: RefObject<HTMLElement | null>, { groupId, rows, bottomInset, enabled, onGroup }: {
  groupId: string; rows: readonly Row[] | null; bottomInset: number; enabled: boolean; onGroup: (group: Patched) => void;
}): () => void {
  const returned = useRef<Set<string> | null>(null);
  const since = useRef(new Map<string, { newest: number; at: number }>());
  const asked = useRef(new Map<string, number>());
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const now = useRef({ rows, bottomInset });
  now.current = { rows, bottomInset };

  const read = useCallback((due: readonly Row[]) => {
    const post = (body: object, sent: readonly Row[]) => {
      for (const row of sent) { asked.current.set(row.threadId, newestAt(row)); since.current.delete(row.threadId); }
      api<{ group?: Patched }>(`/api/groups/${groupId}/read`, { method: "POST", body: JSON.stringify(body) })
        .then((answer) => { if (answer?.group) onGroup(answer.group); })
        .catch(() => { for (const row of sent) asked.current.delete(row.threadId); });
    };
    const fresh = due.filter((row) => !row.held), held = due.filter((row) => row.held);
    if (fresh.length) post({ threadIds: fresh.map((row) => row.threadId) }, fresh);
    for (const row of held) { returned.current?.delete(row.threadId); post({ threadId: row.threadId }, [row]); }
  }, [groupId, onGroup]);

  const look = useCallback(() => {
    clearTimeout(timer.current);
    const scroller = scrollRef.current, { rows, bottomInset } = now.current;
    if (!enabled || !rows || !scroller || typeof document.elementFromPoint !== "function") return;
    returned.current ??= new Set(rows.filter((row) => row.held).map((row) => row.threadId));
    const unread = rows.filter((row) => row.mark === "unread" && (!row.held || returned.current!.has(row.threadId)) && asked.current.get(row.threadId) !== newestAt(row));
    const sight = unread.length && document.hasFocus() && !document.hidden ? inSight(scroller, bottomInset) : new Set<string>();
    const seen = unread.filter((row) => sight.has(row.threadId)), at = Date.now();
    since.current = new Map(seen.map((row) => {
      const before = since.current.get(row.threadId);
      return [row.threadId, before?.newest === newestAt(row) ? before : { newest: newestAt(row), at }];
    }));
    if (!seen.length) return;
    const wait = Math.min(...[...since.current.values()].map((row) => row.at + SEEN_MS)) - at;
    if (wait <= 0) read(seen);
    else timer.current = setTimeout(look, wait);
  }, [scrollRef, enabled, read]);

  useLayoutEffect(look, [look, rows]);
  useEffect(() => {
    window.addEventListener("focus", look);
    window.addEventListener("blur", look);
    document.addEventListener("visibilitychange", look);
    return () => {
      clearTimeout(timer.current);
      window.removeEventListener("focus", look);
      window.removeEventListener("blur", look);
      document.removeEventListener("visibilitychange", look);
    };
  }, [look]);
  return look;
}
