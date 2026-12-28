import { createHash } from "node:crypto";

import type { MeetingItem, MeetingRecord, RoomMeetings } from "./room-meetings.ts";
import { conversationLanguage, serverLine } from "./server-lines.ts";
import type { Message } from "./store.ts";
import { formatQuestionAnswers } from "../shared/ask-question.ts";
import type { RequestAuth } from "./request-auth.ts";
import type { BlockerQuestion } from "./meeting-blocker-sources.ts";

export interface MeetingWorkDeps {
  meetings: Pick<RoomMeetings, "updateItem">;
  stillOpen?(meeting: MeetingRecord, question: BlockerQuestion): boolean;
  answerQuestion?(input: { auth: RequestAuth; threadId: string; requestId: string; behavior: "answer"; message: string }): Promise<{ ok: boolean }>;
  recordWithdrawal?(input: { threadId: string; text: string; sendId: string; meeting: MeetingRecord }): void;
  refresh?(meeting: MeetingRecord): void;
  /** The thread for one piece of work in the chat of the bot that took it: the one made under `key`, else a new one. */
  thread(botId: string, title: string, key: string): { threadId: string } | null;
  messagesFor(threadId: string): readonly Message[];
  /** Why this bot cannot take up its work now (gone from the room, archived, on hold, moved away, a usage cap), or null. */
  refusal(groupId: string, botId: string, language: string | undefined): string | null;
  /** The work thread exists: whoever ran the meeting may stop it and answer its cards. */
  opened(threadId: string, meeting: MeetingRecord): void;
  /** Starts the bot's turn in the work thread, for that bot alone. Throws when it cannot start. */
  start(input: { groupId: string; threadId: string; botId: string; text: string; sendId: string; meeting: MeetingRecord }): void | Promise<unknown>;
}

const FINAL = new Set<MeetingItem["state"]>(["dropped", "refused", "sent", "interrupted"]);

export const workKey = (meeting: MeetingRecord, item: MeetingItem) => `${meeting.id}:${item.n}`;
/** A send id the room's dedup accepts (16 to 80 letters, digits, - and _), the same for the same piece of work. */
export const workSendId = (meeting: MeetingRecord, item: MeetingItem) => `mw-${createHash("sha256").update(workKey(meeting, item)).digest("base64url").slice(0, 32)}`;

export function meetingWorkBrief(meeting: MeetingRecord, item: MeetingItem): string {
  const language = conversationLanguage(meeting.threadId);
  if (item.blocker) {
    const { question, choices, withdrawn } = item.blocker;
    const params = { meeting: meeting.title, question, answer: item.details };
    if (withdrawn) return serverLine(language, "server.roomMeetings.withdrawalBrief", params);
    if (choices.length && !choices.includes(item.details)) {
      return serverLine(language, "server.roomMeetings.alternativeBrief", { ...params, choices: choices.map(choice => "- " + choice).join("\n") });
    }
    return serverLine(language, "server.roomMeetings.choiceBrief", params);
  }
  const head = serverLine(language, "server.roomMeetings.workBrief", { meeting: meeting.title, title: item.title });
  return item.details ? `${head}\n\n${item.details}` : head;
}

export const meetingWorkDone = (meeting: MeetingRecord) => meeting.items.every((item) => FINAL.has(item.state));

export function dispatchMeetingWork(deps: MeetingWorkDeps, meeting: MeetingRecord, auth?: RequestAuth): void {
  const language = conversationLanguage(meeting.threadId);
  for (const item of meeting.items) {
    if (FINAL.has(item.state)) continue;
    const update = (patch: Partial<Pick<MeetingItem, "state" | "threadId" | "reason">>) => { deps.meetings.updateItem(meeting.id, item.n, patch); };
    if (item.state === "saved") {
      const refused = deps.refusal(meeting.groupId, item.botId, language);
      if (refused) { update({ state: "refused", reason: refused }); continue; }
      const key = workKey(meeting, item);
      const task = item.blocker?.source ?? deps.thread(item.botId, item.title, key);
      if (!task) { update({ state: "refused", reason: serverLine(language, "server.roomMeetings.noThread") }); continue; }
      if (!item.blocker) deps.opened(task.threadId, meeting);
      update({ state: "thread_made", threadId: task.threadId });
    }
    const threadId = item.threadId;
    if (item.state !== "thread_made" || !threadId) continue;
    const sendId = workSendId(meeting, item);
    const lines = deps.messagesFor(threadId);
    const sentAt = lines.findIndex((message) => message.sendId === sendId);
    if (sentAt !== -1) {
      // Sent before the server stopped. Whatever it was doing may be half done, so it is never sent again blindly.
      const answered = item.blocker?.withdrawn || lines.slice(sentAt + 1).some((message) => message.role === "bot" && message.kind === "text" && message.turnTerminal !== false);
      update(answered ? { state: "sent" } : { state: "interrupted", reason: serverLine(language, "server.roomMeetings.interrupted") });
      continue;
    }
    const refused = deps.refusal(meeting.groupId, item.botId, language);
    if (refused) { update({ state: "refused", reason: refused }); continue; }
    if (item.blocker) {
      const reason = serverLine(language, "server.roomMeetings.choiceChanged");
      const invalid = item.blocker.source.fixedOptions && (item.blocker.withdrawn || !item.blocker.choices.includes(item.details));
      if (invalid || !deps.stillOpen?.(meeting, item.blocker)) { update({ state: "refused", reason }); continue; }
      const { requestId, messageId } = item.blocker.source;
      if (item.blocker.withdrawn && !requestId) {
        if (!deps.recordWithdrawal) { update({ state: "refused", reason }); continue; }
        try {
          deps.recordWithdrawal({ threadId, text: meetingWorkBrief(meeting, item), sendId, meeting });
          update({ state: "sent" });
        } catch { update({ state: "refused", reason }); }
        continue;
      }
      if (requestId) {
        // A call that ended by itself has nobody's say-so to answer with; the card sends the person to the question.
        if (!auth || !deps.answerQuestion) { update({ state: "refused", reason: serverLine(language, "server.roomMeetings.choiceNotSent") }); continue; }
        const questions = lines.find(line => line.id === messageId)?.card?.questionRequest?.questions;
        const message = questions ? formatQuestionAnswers(questions, [[item.details]]) : item.details;
        // A live provider answer has no send id. Never retry one that may already have resumed the original turn.
        update({ state: "answering" });
        void deps.answerQuestion({ auth, threadId, requestId, behavior: "answer", message }).catch(() => ({ ok: false })).then(result => {
          update(result.ok ? { state: "sent" } : { state: "refused", reason });
          deps.refresh?.(meeting);
        });
        continue;
      }
    }
    const failed = (error: unknown) => update({ state: "refused", reason: error instanceof Error ? error.message : String(error) });
    try {
      const started = deps.start({ groupId: meeting.groupId, threadId, botId: item.botId, text: meetingWorkBrief(meeting, item), sendId, meeting });
      update({ state: "sent" });
      void started?.catch(error => {
        failed(error);
        deps.refresh?.(meeting);
      });
    } catch (error) {
      failed(error);
    }
  }
}
