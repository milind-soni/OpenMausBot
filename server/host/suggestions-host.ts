// What the suggestion engine (server/bot-suggestions/) may read, whose words count and which account answers it.
import { suggestionLevel } from "../../shared/suggestion-level.ts";
import { readRunReply } from "../automation-reports.ts";
import { isOthersLine, isOwnersLine } from "../bot-suggestions/material.ts";
import type { AppConfig } from "../config.ts";
import { upkeepEnabled } from "../memory-upkeep.ts";
import { buildNotification } from "../notify.ts";
import { isScheduledRun } from "../routine-occurrences.ts";
import type { Routine, RoutineManager, RoutineRun } from "../routines.ts";
import type { SideJobs } from "../side-jobs.ts";
import type { BotRecord, GroupRecord, Store } from "../store.ts";
import { loadedThreadNotes, readThreadNotes } from "../thread-notes.ts";
import { loadMemory } from "../workspace.ts";
import { createOwnerSent, type OwnerSentDeps } from "./owner-sent.ts";
import type { ProactiveDeps } from "./proactive.ts";

export interface SuggestionsHostDeps {
  store: Pick<Store, "bots" | "groups" | "groupByThread" | "taskByThread" | "message" | "messagesFor">;
  features(): AppConfig["features"];
  /** A personal Cloud. */
  personal: boolean;
  /** The bots whose memory is kept: neither paused nor held, with memory on. */
  memoryBots(): readonly BotRecord[];
  /** Work that began outside the person's own chats. */
  confinedWork(threadId: string): boolean;
  botApiThread(threadId: string): boolean;
  /** On a personal Cloud: nobody but the owner has a part in this chat. */
  ownerOnlyThread(threadId: string): boolean;
  provenOwner(person: string): boolean;
  ownServer: OwnerSentDeps["ownServer"];
  sessions: OwnerSentDeps["sessions"];
  routines(): Pick<RoutineManager, "listRuns" | "runForThread" | "routineHeld"> | null;
  /** Recorded as written by the owner, and changed by nobody else since. */
  ownersRoutine(routine: Readonly<Routine>): boolean;
  botWorking(botId: string): boolean;
  groupWorking(group: GroupRecord): boolean;
  sideJobs: Pick<SideJobs, "text">;
  notify: ProactiveDeps["notify"];
  wrote(bot: BotRecord, threadId: string): void;
}

function once(judge: (key: string) => boolean): (key: string) => boolean {
  const known = new Map<string, boolean>();
  return (key) => {
    if (!known.has(key)) known.set(key, judge(key));
    return known.get(key)!;
  };
}

export const ownerJudge = ({ personal, provenOwner, ownServer, sessions }: SuggestionsHostDeps) => createOwnerSent({ cloudOwner: personal ? provenOwner : null, ownServer, sessions });

/** Security invariant: a chat of the owner's own with a bot, never a room, an automation's run, work that began outside, or a chat someone else has a part in. */
export const ownersOwnChat = ({ store, ...deps }: SuggestionsHostDeps) => (botId: string, threadId: string): boolean =>
  !store.groupByThread(threadId) && !store.taskByThread(botId, threadId)?.routineRunId && !deps.routines()?.runForThread(threadId)
  && !deps.confinedWork(threadId) && !deps.botApiThread(threadId) && (!deps.personal || deps.ownerOnlyThread(threadId));

export function createSuggestionsHost(deps: SuggestionsHostDeps): NonNullable<ProactiveDeps["suggestions"]> {
  const { store, personal } = deps;
  const isOwner = ownerJudge(deps), ownChat = ownersOwnChat(deps);
  const othersWrote = (threadId: string) => store.messagesFor(threadId).some((message) => isOthersLine(message, isOwner));

  /** Whether only the owner wrote in a chat. Each chat and sender is judged once: a routine has hundreds of runs, and who a sender is takes a walk through every session. */
  function onlyOwnerWrote(): (threadId: string) => boolean {
    const sent = once((id) => isOwner({ id, name: "" }));
    const ownerSent: typeof isOwner = (sender) => (sender?.id ? sent(sender.id) : isOwner(sender));
    return once((threadId) => {
      const lines = store.messagesFor(threadId);
      return lines.some((message) => isOwnersLine(message, ownerSent)) && !lines.some((message) => isOthersLine(message, ownerSent));
    });
  }

  /** Security invariant: the result of a routine someone else made, or of words they gave a run, is their words. */
  function ownersRun(run: RoutineRun, ownersChat: (threadId: string) => boolean): boolean {
    const routine = deps.routines()?.routineHeld(run.routineId);
    // A run by hand may have given a script args of its own, and they are gone once it ended.
    if (!routine || run.webhookId || (run.manual && routine.script)) return false;
    const editedAt = routine.editedAt ?? routine.updatedAt;
    // Checks and scripts add what they found to a scheduled run's prompt, so its time tells which version it ran.
    if (run.prompt !== routine.prompt && !(isScheduledRun(run) && run.createdAt > editedAt)) return false;
    // Off a Cloud the record does not cover the script.
    if (deps.ownersRoutine(routine)) return personal || !routine.scriptFromChat;
    // Off a Cloud nobody records whose a routine made in a chat is, or who changed it.
    const { sourceThreadId } = routine;
    return !personal && sourceThreadId !== undefined && editedAt === routine.createdAt && ownersChat(sourceThreadId);
  }

  return {
    // The Admin asks when to wake a Cloud only on a plan that sleeps, so on any other this changes nothing.
    sleeps: personal,
    level: () => suggestionLevel(deps.features()),
    /** Security invariant: every filter memory uses, so nothing is read here that memory would not read. */
    mayRead: (botId, threadId) => upkeepEnabled(deps.memoryBots().find((bot) => bot.id === botId)) && ownChat(botId, threadId),
    isOwner,
    anyBusy: () => store.bots.some((bot) => deps.botWorking(bot.id)) || store.groups.some(deps.groupWorking),
    reports: (since) => {
      const ownersChat = onlyOwnerWrote();
      return (deps.routines()?.listRuns() ?? []).flatMap((run) => {
        if (run.target !== "bot" || run.status !== "completed" || run.deliver === "brief" || run.report?.state !== "posted") return [];
        if (readRunReply(run.output ?? "").quiet) return [];
        const { threadId, messageId } = run.report;
        // The line as it stands in the chat: `output` is cut short.
        const line = store.message(threadId, messageId);
        return line?.text && line.at > since && ownersRun(run, ownersChat) ? [{ botId: run.botId, threadId, messageId, text: line.text, at: line.at }] : [];
      });
    },
    writer: (botId) => deps.sideJobs.text("suggestion", botId),
    // Off a Cloud a guest's turn can have the bot keep their words here. Its memory is in every turn of the bot already.
    notes: (botId, threadId) => (othersWrote(threadId) ? "" : loadedThreadNotes(readThreadNotes(botId, threadId)).text),
    memory: (botId) => loadMemory(botId)?.text ?? "",
    notify: (bot, threadId, detail, urgent) => deps.notify(buildNotification("suggestion", bot, threadId, detail, { urgent, avatarUrl: bot.avatarUrl })),
    wrote: deps.wrote,
  };
}
