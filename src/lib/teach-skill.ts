import { useEffect, useRef, useState } from "react";
import { t } from "@/lib/i18n";
import { isPlaceId } from "@/lib/place-chat";
import type { Bot } from "@/state/store";

/** One kept moment of a recording: the screen, when, where the pointer was in its pixels, and whether the person marked it. */
export type RecordedStep = { jpeg: Uint8Array; seconds: number; pointer: { x: number; y: number }; marked: boolean };
export type Recorded = { steps: RecordedStep[]; narration: string };
type Taught = Recorded & { botId: string };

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

/** What the notch shows while the app is in the background (electron/teach-main.mjs parses it again). */
export type NotchStatus = { kind: "working" | "needs-you" | "done"; botId: string; threadId: string; more: number; preview?: string };
type Conversation = { botId: string; threadId: string; state: "working" | "needs-you" };

const DONE_MS = 6000;
const key = (conversation: Pick<Conversation, "botId" | "threadId">) => `${conversation.botId}\n${conversation.threadId}`;

/** Every bot conversation at work or waiting on the person, the waiting ones first. */
export function activeConversations(bots: readonly Bot[]): Conversation[] {
  const found: Conversation[] = [];
  for (const bot of bots) {
    if (bot.hidden || isPlaceId(bot.id)) continue;
    for (const task of bot.tasks ?? [{ threadId: bot.threadId, busy: bot.busy, activity: bot.activity }]) {
      if (task.activity === "waiting-on-you") found.push({ botId: bot.id, threadId: task.threadId, state: "needs-you" });
      else if (task.busy === true || task.activity === "working") found.push({ botId: bot.id, threadId: task.threadId, state: "working" });
    }
  }
  return [...found.filter((c) => c.state === "needs-you"), ...found.filter((c) => c.state === "working")];
}

/** The first line of the bot's last reply in `threadId`, when that conversation is the one loaded. */
export function replyPreview(bot: Bot, threadId: string): string {
  if (bot.threadId !== threadId) return "";
  const reply = bot.messages.findLast((message) => message.role === "bot" && message.kind === "text" && typeof message.text === "string");
  const line = reply?.text?.split("\n").map((part) => part.trim()).find(Boolean) ?? "";
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

/** A conversation waiting on the person comes first, then one that just finished, then one at work. */
export function notchStatus(active: readonly Conversation[], done: NotchStatus | null): NotchStatus | null {
  const first = active[0];
  if (first?.state === "needs-you") return { kind: "needs-you", botId: first.botId, threadId: first.threadId, more: active.length - 1 };
  if (done) return { ...done, more: active.length };
  return first ? { kind: "working", botId: first.botId, threadId: first.threadId, more: active.length - 1 } : null;
}

/** Keeps the notch told what to show, and answers ⌃⌥T (teach) and ⌃⌥R (run a skill) for the bot on screen. */
export function useTeachNotch(bots: readonly Bot[], selectedId: string | null | undefined): void {
  const latest = useRef(bots);
  useEffect(() => { latest.current = bots; });
  const active = activeConversations(bots);
  const activeKey = active.map((c) => `${c.state}\n${key(c)}`).join("\n");
  const before = useRef<Conversation[]>([]);
  const [done, setDone] = useState<NotchStatus | null>(null);
  useEffect(() => {
    const now = activeConversations(latest.current);
    const still = new Set(now.map(key));
    const finished = before.current.find((c) => c.state === "working" && !still.has(key(c)));
    before.current = now;
    const bot = finished && latest.current.find((candidate) => candidate.id === finished.botId);
    if (finished) setDone({ kind: "done", botId: finished.botId, threadId: finished.threadId, more: 0, preview: bot ? replyPreview(bot, finished.threadId) : "" });
  }, [activeKey]);
  useEffect(() => {
    if (!done) return;
    const timer = setTimeout(() => setDone(null), DONE_MS);
    return () => clearTimeout(timer);
  }, [done]);
  const status = notchStatus(active, done);
  const statusKey = status ? JSON.stringify(status) : "";
  useEffect(() => { void window.ogb?.teach?.status(statusKey ? JSON.parse(statusKey) as NotchStatus : null).catch(() => {}); }, [statusKey]);

  const shown = useRef<{ id: string; threadId: string } | null>(null);
  const bot = selectedId ? bots.find((candidate) => candidate.id === selectedId && !isPlaceId(candidate.id)) : undefined;
  const shownKey = bot ? `${bot.id}\n${bot.threadId}` : "";
  useEffect(() => {
    const [id, threadId] = shownKey.split("\n");
    shown.current = id && threadId ? { id, threadId } : null;
  }, [shownKey]);
  useEffect(() => {
    const offTeach = window.ogb?.teach?.onShortcut(() => { if (shown.current) startTeaching(shown.current.id); });
    const offRun = window.ogb?.teach?.onRunShortcut(() => { if (shown.current) void window.ogb?.teach?.pick(shown.current.id, shown.current.threadId).catch(() => {}); });
    return () => { offTeach?.(); offRun?.(); };
  }, []);
}
