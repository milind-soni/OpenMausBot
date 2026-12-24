import type { HandoffView } from "../coordinator.ts";
import type { OpenItemSources } from "../meeting-open-items.ts";
import type { openCardRows } from "../message-db.ts";
import type { RoutineRun } from "../routines.ts";
import type { Store } from "../store.ts";
import type { WaitRecord } from "../waits.ts";
import type { CheckBackRecord } from "./check-backs.ts";
import type { OptionCardData } from "../../shared/wire.ts";

export interface MeetingItemSourceDeps {
  store: Pick<Store, "botByThread" | "taskByThread" | "groupByThread" | "groupTaskByThread">;
  openCards: typeof openCardRows;
  parked(botId: string): readonly HandoffView[];
  runs(): readonly RoutineRun[];
  waits(botId: string): readonly WaitRecord[];
  checkBacks(botId: string): readonly CheckBackRecord[];
  /** The rule the recent-work brief follows for the meeting thread. */
  reaches(meetingThreadId: string, threadId: string): boolean;
  redact(text: string): string;
}

export function meetingItemSources(deps: MeetingItemSourceDeps): OpenItemSources {
  const { store } = deps;
  const title = (threadId: string) => {
    const room = store.groupByThread(threadId);
    if (room) return store.groupTaskByThread(room.id, threadId)?.title ?? room.name;
    const owner = store.botByThread(threadId);
    return owner ? store.taskByThread(owner.id, threadId)?.title : undefined;
  };
  return {
    cards: () => deps.openCards().flatMap((row) => {
      let card: OptionCardData | null = null;
      try { card = row.card ? JSON.parse(row.card) as OptionCardData : null; } catch { return []; }
      const text = card?.subtitle || card?.title;
      if (!text) return [];
      return [{ threadId: row.threadId, messageId: row.id, botId: row.fromBotId ?? store.botByThread(row.threadId)?.id ?? null, title: text, at: row.at, copyOf: row.copyOf }];
    }),
    // `decide`: the bot that gave the work answers it, not the person.
    parked: (botId) => deps.parked(botId).filter((view) => !view.decide).map((view) => ({ threadId: view.threadId, text: view.text, at: view.createdAt })),
    routinesWaiting: (botId) => deps.runs().flatMap((run) => run.botId === botId && run.status === "waiting" && run.asked
      ? [{ threadId: run.threadId, text: `${run.routineName}: ${run.asked.subject}`, at: run.waitingSince ?? run.scheduledFor }]
      : []),
    pending: (botId) => [
      ...deps.waits(botId).map((wait) => ({ threadId: wait.threadId, text: wait.label, at: wait.createdAt })),
      ...deps.checkBacks(botId).map((record) => ({ threadId: record.threadId, text: record.note, at: record.createdAt })),
    ],
    reaches: (meetingThreadId, threadId) => Boolean(store.groupByThread(threadId) || store.botByThread(threadId)) && deps.reaches(meetingThreadId, threadId),
    title,
    redact: deps.redact,
  };
}
