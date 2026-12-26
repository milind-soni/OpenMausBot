import type { Message } from "@/state/store";
import { activeLocale, t } from "@/lib/i18n";
import { isReceipt } from "@/lib/receipts";
import { noticeText } from "@/lib/activity-text";
import type { ServerTextParams } from "../../shared/server-text";
import { cloudSignInRow, signInNotice } from "../../shared/sign-in-notice";

export interface TranscriptLookups {
  editVersions(message: Message): readonly Message[] | undefined;
  replyTarget(message: Message): Message | undefined;
  retryableId: string | undefined;
  newChatHintId: string | undefined;
}

export function transcriptLookups(all: readonly Message[], branch: readonly Message[]): TranscriptLookups {
  const byId = new Map<string, Message>();
  const forks = new Map<string | null, Message[]>(), neverSent = new Set<string>();
  for (const message of all) {
    byId.set(message.id, message);
    if (message.parentId && cloudSignInRow(message.tool)) neverSent.add(message.parentId);
    if (message.role !== "user" || message.kind !== "text") continue;
    const parent = message.parentId ?? null;
    const siblings = forks.get(parent);
    if (siblings) siblings.push(message);
    else forks.set(parent, [message]);
  }
  for (const [parent, siblings] of forks) {
    siblings.sort((a, b) => a.at - b.at);
    if (neverSent.size) forks.set(parent, siblings.filter((one, at) => !neverSent.has(one.id) || !siblings.slice(at + 1).some((later) => later.text === one.text)));
  }
  const retryableId = branch.findLast((message) => !isReceipt(message) && !signInNotice(message))?.id;
  const lastCompaction = branch.findLast((message) => message.kind === "compaction");
  return {
    editVersions(message) {
      if (message.role !== "user" || message.kind !== "text") return undefined;
      const versions = forks.get(message.parentId ?? null);
      return versions && versions.length > 1 && versions.some((one) => one.id === message.id) ? versions : undefined;
    },
    replyTarget: (message) => (message.replyToId ? byId.get(message.replyToId) : undefined),
    retryableId,
    newChatHintId: lastCompaction && !lastCompaction.compaction?.fresh ? lastCompaction.id : undefined,
  };
}

export function localDay(at: number): number {
  const date = new Date(at);
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
}

let dates: { locale: string; format: (at: number) => string } | null = null;

export function dayLabel(at: number, today = localDay(Date.now())): string {
  const daysAgo = today - localDay(at);
  if (daysAgo === 0) return t("chat.day.today");
  if (daysAgo === 1) return t("chat.day.yesterday");
  // toLocaleDateString's output, where Intl.DateTimeFormat.format would throw
  if (Number.isNaN(daysAgo)) return "Invalid Date";
  const locale = activeLocale();
  if (dates?.locale !== locale) {
    const formatter = new Intl.DateTimeFormat(locale, { weekday: "short", month: "short", day: "numeric" });
    dates = { locale, format: (value) => formatter.format(value) };
  }
  return dates.format(at);
}

export function botLineText(message: { text?: string; textCode?: string; textParams?: ServerTextParams }): string {
  return noticeText(message.textCode, message.text ?? "", message.textParams);
}
