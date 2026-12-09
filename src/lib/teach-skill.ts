import { useEffect, useRef } from "react";
import { t } from "@/lib/i18n";
import { isPlaceId } from "@/lib/place-chat";
import type { Bot } from "@/state/store";

/** One kept moment of a recording: the screen, when, where the pointer was in its pixels, and whether the person marked it. */
export type RecordedStep = { jpeg: Uint8Array; seconds: number; pointer: { x: number; y: number }; marked: boolean };
export type Recorded = { steps: RecordedStep[]; narration: string };
type Taught = Recorded & { botId: string };
type Work = { botId: string; threadId: string };

let pending: Taught | null = null;
const takers = new Set<(taught: Taught) => boolean>();

/** Records from the notch until Stop. The composer showing `botId` takes the result, now or once it opens. */
export function startTeaching(botId: string): void {
  void window.ogb?.teach?.start(botId).then((recorded) => {
    if (!recorded?.steps.length) return;
    const taught = { ...recorded, botId };
    if (![...takers].some((take) => take(taught))) pending = taught;
  });
}

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

/** The /learn message: the ask, what the person said while doing it, then one line per attached screenshot. */
export function taughtDraft({ steps, narration }: Recorded): string {
  const lines = steps.map((step, i) =>
    t(step.marked ? "teach.draft.markedStep" : "teach.draft.step", { n: i + 1, time: clock(step.seconds), x: step.pointer.x, y: step.pointer.y }));
  return [`/learn ${t("composer.teachSkillDraft")}`, narration && t("teach.draft.said", { text: narration }), lines.join("\n")].filter(Boolean).join("\n\n");
}

export function taughtFiles({ steps }: Recorded): File[] {
  return steps.map((step, i) => new File([step.jpeg as Uint8Array<ArrayBuffer>], `step-${i + 1}.jpg`, { type: "image/jpeg" }));
}

/** The composer for `botId` (none in a group) takes a finished recording as its draft and attachments. */
export function useTaught(botId: string | undefined, take: (draft: string, files: File[]) => void): void {
  const latest = useRef(take);
  useEffect(() => { latest.current = take; });
  useEffect(() => {
    if (!botId) return;
    const taker = (taught: Taught) => {
      if (taught.botId !== botId) return false;
      latest.current(taughtDraft(taught), taughtFiles(taught));
      return true;
    };
    if (pending && taker(pending)) pending = null;
    takers.add(taker);
    return () => { takers.delete(taker); };
  }, [botId]);
}

/** The first bot conversation at work, the one the notch shows while the app is in the background. */
export function firstWork(bots: readonly Bot[]): Work | null {
  for (const bot of bots) {
    if (bot.hidden || isPlaceId(bot.id)) continue;
    const task = (bot.tasks ?? [{ threadId: bot.threadId, busy: bot.busy, activity: bot.activity }])
      .find((candidate) => candidate.busy === true || candidate.activity === "working");
    if (task) return { botId: bot.id, threadId: task.threadId };
  }
  return null;
}

/** Keeps the notch told which bot is at work, and answers ⌃⌥T by teaching the bot on screen. */
export function useTeachNotch(bots: readonly Bot[], selectedId: string | null | undefined): void {
  const work = firstWork(bots);
  const workKey = work ? `${work.botId}\n${work.threadId}` : "";
  useEffect(() => {
    const [botId, threadId] = workKey.split("\n");
    void window.ogb?.teach?.working(botId && threadId ? { botId, threadId } : null).catch(() => {});
  }, [workKey]);
  const shown = useRef<string | null>(null);
  const teachable = selectedId && bots.some((bot) => bot.id === selectedId && !isPlaceId(bot.id)) ? selectedId : null;
  useEffect(() => { shown.current = teachable; }, [teachable]);
  useEffect(() => window.ogb?.teach?.onShortcut(() => { if (shown.current) startTeaching(shown.current); }), []);
}
