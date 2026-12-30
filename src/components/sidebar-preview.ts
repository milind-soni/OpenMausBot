import { approvalCardOutcome } from "./ApprovalCard";
import type { Bot, Group, InstanceInfo, Message } from "@/state/store";
import type { RoutineRunCardData } from "../../shared/routine-run";
import { automationNote, automationNoteTitle, knownWaits } from "@/lib/automation-note";
import { peerLine } from "@/lib/peer-message";
import { isReceipt } from "@/lib/receipts";
import { activityPreview, botEngine, failedTurnCause, STATUS_MARKER } from "@/lib/failed-turn";
import { newestWaitingHandoff } from "@/lib/handoff";
import { englishFollowup } from "../../shared/helper-followup";
import { restingOnPerson } from "../../shared/person-wait";
import { NEEDS_YOU_WINDOW_MS } from "../../shared/today";
import { shownHelperWords } from "@/lib/default-bot";
import { t } from "@/lib/i18n";
import { sidebarConnectorPreview, sidebarGoalRunPreview } from "@/lib/sidebar-layout";
import { citationPreviewText } from "@/lib/citations";
import { plainPreviewText } from "@/lib/plain-preview";
import { isClientCancellation, isStoppedTurnName } from "../../shared/client-cancel";
import { roomThreadWorking, roomWorkingPreview } from "@/lib/room-threads";
import { localizedCard } from "@/lib/widget-text";
import { widgetToText } from "../../shared/widget-text";
import { isSavedToThreadLine } from "@/lib/activity-text";
import { botLineText } from "@/lib/transcript-derivations";

/** The newest message a preview can show. A receipt or a screen frame says nothing about the conversation on its own. */
export function lastPreviewable<T extends { kind: string }>(messages: readonly T[] | undefined): T | undefined {
  return messages?.findLast((message) => !isReceipt(message) && message.kind !== "screen" && !isSavedToThreadLine(message as { tool?: { nameCode?: string } }));
}

export function botPreview(bot: Bot, visible: Message[], instances: InstanceInfo[], advanced: boolean): string {
  if (bot.activity === "waiting-on-you") return waitingPreview(visible);
  if (bot.waitingForTeammates) return t("sidebar.preview.waitingOnTeammate");
  if (bot.busy) return t("sidebar.preview.working");
  return lastLine(bot, visible, instances, advanced);
}

/** A few words of a line, for the one-line summary under a Simple-row bot. */
export function shortPreview(text: string, maxWords = 10): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const words = clean.split(" ");
  return words.length <= maxWords ? clean : `${words.slice(0, maxWords).join(" ")}…`;
}

/** "Waiting for you: Sign in to GitHub on the open page", while a step the bot handed over waits. */
export function waitingHandoffPreview(visible: readonly Message[]): string | null {
  const id = newestWaitingHandoff(visible);
  const instruction = id ? visible.find((message) => message.id === id)?.signIn?.instruction : undefined;
  return instruction ? t("sidebar.preview.waitingFor", { what: instruction }) : null;
}

/** What a waiting bot waits for: the step it handed over, else the open card it rests on, named so the person can find it. A card past the Needs you window no longer keeps the bot waiting, so it is not named. */
export function waitingPreview(visible: readonly Message[], now = Date.now()): string {
  const card = restingOnPerson(visible);
  const label = card && now - card.at < NEEDS_YOU_WINDOW_MS ? card.label.trim() : undefined;
  return waitingHandoffPreview(visible) ?? (label ? t("sidebar.preview.waitingFor", { what: label }) : t("sidebar.preview.waiting"));
}

function plainStep(message: Message): boolean {
  const tool = message.kind === "activity" ? message.tool : undefined;
  return Boolean(tool) && tool!.ok !== false && !message.dataResult && failedTurnCause(tool!.name) === null && !isStoppedTurnName(tool!.name) && !STATUS_MARKER.test(tool!.name);
}

/** Simple mode quotes the bot: a step that went fine gives way to the newest thing said since the person last wrote. A wait's note is the app's line, said, not the person's. */
function quotedLine(messages: readonly Message[], last: Message, advanced: boolean): Message {
  if (advanced || !plainStep(last)) return last;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role === "user") return automationNote(message, knownWaits(messages)) ? message : last;
    if (message.kind !== "activity" && !isReceipt(message) && message.kind !== "screen") return message;
  }
  return last;
}

/** A question, approval or proposal card by what it asks, or by how it was settled; MausBot's intro by its first line, as each mode's intro says it. */
function optionCardPreview(last: Message, name: string, chiefOfStaff: boolean, advanced: boolean): string {
  if (last.helperIntro) return shownHelperWords(last)?.intro?.[0] ?? t(advanced ? "helperIntro.title" : chiefOfStaff ? "helperIntro.hello" : "helperIntro.hi.helper", { name });
  const card = last.card!;
  return (card.requestId && card.tool && !card.questionRequest && approvalCardOutcome(card)) || card.title;
}

/** The conversation's newest line as a preview shows it, whatever the bot is doing now. */
export function lastLine(bot: Bot, visible: Message[], instances: InstanceInfo[], advanced: boolean): string {
  const newest = lastPreviewable(visible);
  if (!newest) return "";
  const last = quotedLine(visible, newest, advanced);
  if (last.kind === "options" && last.card) return optionCardPreview(last, bot.name, Boolean(bot.chiefOfStaff), advanced);
  if (last.helperFollowup) {
    const intro = visible.find((message) => message.helperIntro);
    if (intro?.helperWords) return shownHelperWords(intro)?.followup?.[last.helperFollowup.ai] ?? englishFollowup(last.helperFollowup);
  }
  if (last.kind === "activity" && last.tool) return activityPreview(last.tool, botEngine(bot, instances), last.dataResult, advanced);
  if (last.kind === "connector" && last.connector) return sidebarConnectorPreview(last.connector, t);
  if (last.kind === "routine.run" && last.routineRun) return automationRunPreview(last.routineRun);
  const peer = peerLine(last);
  if (peer) return `${peer.name}: ${plainPreviewText(peer.body)}`;
  const note = automationNote(last, knownWaits(visible));
  if (note) return automationNoteTitle(note);
  if (last.role !== "user" && isClientCancellation(last.text ?? "")) return t("chat.turnStopped");
  return plainPreviewText(citationPreviewText(serverCardText(last) ?? botLineText(last)));
}

export function serverCardText(message: Pick<Message, "kind" | "widget">): string | undefined {
  if (message.kind !== "widget" || !message.widget?.root || (message as { serverCard?: true }).serverCard !== true) return undefined;
  const shown = localizedCard(message.widget, true);
  return shown === message.widget ? undefined : widgetToText(shown.root);
}

const RUN_PREVIEW = {
  completed: "automations.preview.finished", failed: "automations.preview.failed", waiting: "automations.preview.needsYou",
  cancelled: "automations.preview.stopped", missed: "automations.preview.missed", running: "automations.preview.running", queued: "automations.preview.running",
} as const satisfies Record<RoutineRunCardData["status"], string>;

/** "“Morning summary” finished": an automation's run, in the page's words. */
export function automationRunPreview(run: Pick<RoutineRunCardData, "routineName" | "status">): string {
  return t(RUN_PREVIEW[run.status], { name: run.routineName });
}

/** The newest thing said in a group in any of its conversations, with the speaker's first name before it. */
function saidPreview(said: Group["said"], bots: readonly Bot[], viewer: string): string {
  if (!said) return "";
  const text = plainPreviewText(citationPreviewText(said.text)) || t("room.feed.attachment");
  if (!said.botId && (said.id === viewer || !said.name)) return t("sidebar.preview.you", { text });
  const name = said.botId ? bots.find((bot) => bot.id === said.botId)?.name ?? said.name ?? t("room.aBot") : said.name!.trim().split(/\s+/)[0]!;
  return `${name}: ${text}`;
}

/** Whether a bot in the group has stopped for an answer. Work that rests on one person has no bot at it, and does not count. */
export const groupWaits = (group: Group): boolean =>
  group.tasks?.some((task) => task.activity === "waiting-on-you" && roomThreadWorking(group, task.threadId)) ?? false;

/** `viewer`: whose list this is on a team, where a group is one line of news. */
export function groupPreview(group: Group, bots: Bot[], instances: InstanceInfo[], advanced: boolean, viewer: string | null = null): string {
  if (viewer !== null && groupWaits(group)) return t("sidebar.preview.waiting");
  const working = roomWorkingPreview(group, (botId) => bots.find((b) => b.id === botId)?.name);
  if (working) return working;
  if (group.working) return t(viewer !== null ? "sidebar.preview.working" : "sidebar.preview.teamWorking");
  if (viewer !== null) return saidPreview(group.said, bots, viewer);
  const newest = lastPreviewable(group.messages);
  // An empty room says nothing under its name: a list of departments read "No messages yet" once per folder.
  if (!newest) return "";
  const last = quotedLine(group.messages, newest, advanced);
  if (last.kind === "text" && last.role !== "user" && isClientCancellation(last.text ?? "")) {
    const stopped = t("chat.turnStopped");
    return last.from ? `${last.from.name}: ${stopped}` : stopped;
  }
  const text = last.kind === "activity" && last.tool
    ? activityPreview(last.tool, botEngine(bots.find((bot) => bot.id === last.from?.botId), instances), last.dataResult, advanced)
    : last.kind === "goal.run" && last.goalRun
      ? sidebarGoalRunPreview(last.goalRun)
      : last.kind === "connector" && last.connector
        ? sidebarConnectorPreview(last.connector, t)
        : last.kind === "options" && last.card
          ? optionCardPreview(last, last.from?.name ?? "", false, advanced)
          : botLineText(last);
  const readable = plainPreviewText(citationPreviewText(text));
  if (last.role === "user") return t("sidebar.preview.you", { text: readable });
  return last.from ? `${last.from.name}: ${readable}` : readable;
}
