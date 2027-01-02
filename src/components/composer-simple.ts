import { groupDisplayName } from "@/lib/group-name";
import type { Bot, Group } from "@/state/store";
import { effectiveDefaultResponder, groupComposerHint } from "@/lib/group-routing";
import { t } from "@/lib/i18n";
import { BOT_BUTTON, botButtonStyle, botButtonTone, type BotButton } from "@/lib/bot-button";
import { ELEVATED_COMPOSER } from "./elevated";

/** Simple mode's composer pill on a wider screen: the field, the mic and the round button in one shell. */
export const SIMPLE_COMPOSER = `${ELEVATED_COMPOSER} p-2 hover:ring-ink/[0.22] focus-within:ring-ink/[0.22] [transition:border-radius_300ms,box-shadow_150ms]`;

/** Simple mode's small round controls in the composer: the +, the mic and Stop beside the round button. */
export const SIMPLE_CONTROL = "size-7 rounded-full bg-ink/[0.06] inset-ring-[0.5px] inset-ring-ink/[0.08] text-ink-tertiary hover:bg-ink/[0.09] hover:text-ink";

const ROOM_FILL = { fill: "var(--color-accent)", ink: "var(--color-accent-ink)" };

/** The round call, Send and Stop button: the bot's own button, or the accent in a room. */
export function slotColors(color: Bot["color"] | undefined, room: boolean): { fill: string; ink: string; button: BotButton } {
  if (room) {
    return { ...ROOM_FILL, button: { className: "hover:brightness-110 disabled:opacity-40", style: { backgroundColor: ROOM_FILL.fill, color: ROOM_FILL.ink } } };
  }
  const own = color ?? "green";
  const tone = botButtonTone(own);
  return { fill: tone.fill, ink: tone.ink, button: { className: BOT_BUTTON, style: botButtonStyle(own) } };
}

export function composerPlaceholder({ simple, approval, attaching, listening, replying, busy, canSteer, landsMidTurn = canSteer, queued, busyName, sendLabel, group, members, jevOn, goal, botName, setupHint, startsThread = false, welcome = false, short = false }: {
  simple: boolean;
  approval: boolean;
  attaching: boolean;
  listening: boolean;
  replying: boolean;
  busy: boolean;
  canSteer: boolean;
  landsMidTurn?: boolean;
  queued: boolean;
  busyName: string;
  sendLabel: string;
  group?: Group;
  members: Bot[];
  jevOn: boolean;
  goal: boolean;
  botName: string;
  setupHint: string | null | undefined;
  /** The room feed's composer: every line starts a thread. */
  startsThread?: boolean;
  /** An empty chat's welcome, where the box invites any request. */
  welcome?: boolean;
  /** A box that keeps one short line at every width. */
  short?: boolean;
}): string {
  if (approval) return t(short ? "composer.placeholder.approvalFirst" : "composer.placeholder.approval");
  if (attaching) return t("composer.placeholder.attaching");
  if (listening) return t("composer.placeholder.listening");
  if (replying && (!busy || short)) return t("composer.placeholder.reply");
  if (startsThread && short && group && !goal) {
    return t(group.memberIds.length && effectiveDefaultResponder(group, members).kind === "mentions" ? "composer.placeholder.newPostAsk" : "composer.placeholder.newPost");
  }
  if (group && !group.dm && group.memberIds.length === 0) {
    return t(startsThread ? "composer.placeholder.newThread" : "composer.placeholder.bot", { name: groupDisplayName(group) });
  }
  if (startsThread && group && !goal) {
    if (!group.dm && effectiveDefaultResponder(group, members).kind === "mentions") return t("composer.placeholder.quietThread");
    return t("composer.placeholder.newThread", { name: groupDisplayName(group) });
  }
  if (simple) {
    if (!busy && goal) return group ? t("composer.placeholder.goal", { name: groupDisplayName(group) }) : t("composer.placeholder.goalSolo", { name: botName });
    if (!busy && !group && setupHint) return setupHint;
    if (!short && group && !group.dm && effectiveDefaultResponder(group, members).kind === "mentions") {
      return t("composer.placeholder.group", { name: groupDisplayName(group), hint: t("composer.hint.mentions") });
    }
    if (welcome && !group) return t("composer.placeholder.ask", { name: botName });
    return t("composer.placeholder.bot", { name: group ? groupDisplayName(group) : botName });
  }
  if (busy && canSteer && landsMidTurn) {
    return queued
      ? t("composer.placeholder.steerQueued", { name: busyName, key: sendLabel })
      : t("composer.placeholder.steer", { name: busyName, key: sendLabel });
  }
  if (busy && canSteer) {
    return t("composer.placeholder.modify", { name: busyName, key: sendLabel });
  }
  if (busy) {
    return group
      ? t("composer.placeholder.queueGroup", { name: busyName, key: sendLabel })
      : t("composer.placeholder.queue", { name: busyName });
  }
  if (group) {
    return goal
      ? t("composer.placeholder.goal", { name: groupDisplayName(group) })
      : t("composer.placeholder.group", { name: groupDisplayName(group), hint: groupComposerHint(group, members, { jevOn }) });
  }
  return setupHint ?? t(goal ? "composer.placeholder.goalSolo" : "composer.placeholder.bot", { name: botName });
}

/** The round Send button's name: what pressing it does now. Simple mode says it in the bot's terms. */
export function sendLabels({ simple, busy, canSteer, landsMidTurn = canSteer, name, sendLabel }: { simple: boolean; busy: boolean; canSteer: boolean; landsMidTurn?: boolean; name: string; sendLabel: string }): { label: string; title: string } {
  if (busy && canSteer && landsMidTurn) {
    const steer = simple ? t("composer.send.steerSimple", { name }) : t("composer.send.steer");
    return { label: steer, title: steer };
  }
  if (busy && canSteer) {
    const modify = simple ? t("composer.send.modifySimple", { name }) : t("composer.send.modify");
    return { label: modify, title: modify };
  }
  if (busy) {
    return simple
      ? { label: t("composer.send.queueSimple", { name }), title: t("composer.send.queueSimple", { name }) }
      : { label: t("composer.send.queue"), title: t("composer.send.queueHint") };
  }
  return { label: t("composer.send.message"), title: `${t("chat.send")} (${sendLabel})` };
}

/** Whose thread /fork copies from this composer, or none where it isn't offered: on a phone, in a bot-to-bot room, with
 * no thread yet, and in a room feed's composer, whose line starts a thread that doesn't exist yet. */
export function composerForkOwner({ phone, group, botId, threadId, startsThread }: {
  phone: boolean; group?: { id: string; dm?: boolean }; botId?: string; threadId?: string; startsThread: boolean;
}): string | undefined {
  return phone || group?.dm || !threadId || startsThread ? undefined : group?.id ?? botId;
}
