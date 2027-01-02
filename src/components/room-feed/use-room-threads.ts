import { useEffect, useMemo, useRef, useState } from "react";
import type { RoomThreadSummariesResponse, RoomThreadSummary } from "../../../shared/room-threads";
import { useOnline } from "@/lib/use-online";
import { api, type Group, type GroupTask } from "@/state/store";

/** A live line in a thread that is not on screen only moves its task's stamps, so the feed asks again once they settle. */
const SETTLE_MS = 400;

export interface FeedThread {
  /** It has no first line yet: a bot is at work in it, waits for an answer or could not start, or it is unread or pinned. */
  unsaid?: true;
  task: GroupTask;
  summary: RoomThreadSummary & { first: NonNullable<RoomThreadSummary["first"]> };
}

/** The room's threads that have a first line, oldest first, so the newest sits at the foot of the feed and a thread
 * stays in its place when a reply comes in. Archived ones only when asked for. Without a first line, list unread
 * and pinned threads. In `spoken` mode, list those where a bot is at work before anybody said a word. */
export function feedThreads(tasks: readonly GroupTask[], summaries: readonly RoomThreadSummary[], archived = false, spoken = false): FeedThread[] {
  const byThread = new Map(tasks.filter((task) => archived || task.archivedAt === undefined).map((task) => [task.threadId, task]));
  return summaries.flatMap((summary) => {
    const task = byThread.get(summary.threadId);
    if (!task) return [];
    if (summary.first) return [{ task, summary: summary as FeedThread["summary"] }];
    const listed = spoken ? task.working || task.busyBotId || task.activity === "waiting-on-you" || summary.excuse : task.unread || task.pinned;
    return listed ? [{ task, unsaid: true, summary: { ...summary, first: { text: "", at: task.createdAt, speaker: summary.excuse?.speaker ?? { botId: task.busyBotId ?? "" } } } }] : [];
  }).sort((a, b) => a.summary.first.at - b.summary.first.at || a.task.createdAt - b.task.createdAt);
}

const stamps = (tasks: readonly GroupTask[] | undefined) =>
  (tasks ?? []).map((task) => `${task.threadId}:${task.updatedAt ?? ""}:${task.lastThreadOrderAt ?? ""}:${task.archivedAt ?? ""}`).join("|");

/** The room's thread summaries, asked again whenever one of its threads moves; the last answer stays on screen while
 * the next is on its way, and an answer for an older ask is dropped. `spoken`: only what people and bots said, asked
 * again once the browser is back online. */
export function useRoomThreads(group: Pick<Group, "id" | "tasks">, archived = false, spoken = false) {
  const [answer, setAnswer] = useState<{ groupId: string; archived: boolean; threads: RoomThreadSummary[] } | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const online = useOnline(), reachable = !spoken || online;
  const signature = stamps(group.tasks);
  const loaded = answer?.groupId === group.id;
  const settled = useRef(loaded);
  settled.current = loaded;
  useEffect(() => {
    let current = true;
    const timer = setTimeout(() => {
      api<RoomThreadSummariesResponse>(`/api/groups/${group.id}/threads/summary${spoken ? "?spoken=1" : archived ? "?archived=1" : ""}`)
        .then((response) => { if (current) { setAnswer({ groupId: group.id, archived, threads: response.threads }); setFailed(false); } })
        .catch(() => { if (current) setFailed(true); });
    }, settled.current ? SETTLE_MS : 0);
    return () => { current = false; clearTimeout(timer); };
  }, [group.id, signature, attempt, archived, spoken, reachable]);
  const threads = useMemo(() => (loaded ? feedThreads(group.tasks ?? [], answer.threads, archived && answer.archived, spoken) : null), [loaded, group.tasks, answer, archived, spoken]);
  return { threads, failed: failed && !loaded, retry: () => setAttempt((count) => count + 1) };
}
