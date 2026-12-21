import { AppWindow, Crosshair, MessageSquare } from "lucide-react";
import type { Message } from "@/state/store";
import { t } from "@/lib/i18n";
import { BugReportNote } from "./BugReportNote";
import { BurstCard } from "./BurstCard";
import { DraftBlockCard } from "./DraftBlockCard";
import { EmailDraftCard } from "./EmailDraftCard";
import { GoalRunRow } from "./GoalRunCard";
import { HelperKeySuggestion } from "./HelperKeySuggestion";
import { LazyAppMessage, LazyWidgetMessage } from "./lazy-overlays";
import { MessageBoundary } from "./MessageBoundary";
import { SettingsCard } from "./SettingsCard";

export function richRowKind(message: Message): Message["kind"] {
  // MausBot's follow-up is text the model reads, drawn under its intro's card row (OptionsCardRow).
  if (message.helperFollowup) return "options";
  if (message.setupSuggestion || message.settingsCard || message.emailDraft || message.draftBlock || (message.kind === "goal.run" && message.goalRun) || (message.kind === "burst" && message.burst)) return "widget";
  if (message.kind === "widget" && !message.widget) return "text";
  if (message.kind === "app" && !message.app) return "text";
  return message.kind;
}

export function RichMessageRow({ botId, botName, threadId, groupId, message, room }: { botId: string; botName: string; threadId?: string; groupId?: string; message: Message; room?: boolean }) {
  return (
    <MessageBoundary fallbackText={message.text ?? ""}>
      {message.emailDraft
        ? <EmailDraftCard threadId={threadId} message={message} viewOnly={room} />
        : message.draftBlock
        ? <DraftBlockCard botId={botId} threadId={threadId} message={message} viewOnly={room} />
        : message.settingsCard
        ? <SettingsCard message={message} />
        : message.setupSuggestion
        ? <HelperKeySuggestion threadId={threadId} message={message} />
        : message.kind === "burst" && message.burst
          ? <div className="flex justify-start"><BurstCard card={message.burst} /></div>
        : message.kind === "goal.run"
          ? <GoalRunRow botId={botId} threadId={threadId} message={message} />
          : message.kind === "app"
            ? <LazyAppMessage botId={botId} botName={botName} threadId={threadId} groupId={groupId} message={message} room={room} />
            : <LazyWidgetMessage botId={botId} threadId={threadId} groupId={room ? groupId : undefined} message={message} viewOnly={room && (!groupId || !threadId || !message.from || ("serverCard" in message && message.serverCard === true))} />}
    </MessageBoundary>
  );
}

/** A page, an app or a widget a room member showed: shown in its room thread. */
export function RoomRichRow({ message, from, threadId, groupId }: { message: Message; from: NonNullable<Message["from"]>; threadId: string; groupId?: string }) {
  return (
    <div className="flex justify-start">
      <RichMessageRow botId={from.botId} botName={from.name} threadId={threadId} groupId={groupId} message={message} room />
    </div>
  );
}

export function UserLineNote({ message }: { message: Message }) {
  // A @devs message: its report's status ("Got it, we're looking", then "Fixed in 0.1.x").
  if (message.bugReport) return <BugReportNote report={message.bugReport} />;
  if (message.pointed?.length) {
    const pages = message.pointed.filter((part) => part.appId);
    const files = message.pointed.filter((part) => !part.appId);
    const label = [...(pages.length ? [t("chat.preview.pointedAt", { parts: pages.map((part) => part.label).join(", ") })] : []), ...files.map((part) => part.label)].join(" · ");
    const Icon = pages.length ? Crosshair : MessageSquare;
    return (
      <span data-pointed-note className="mt-1 flex min-w-0 items-center gap-1 text-[11px] text-ink-tertiary" title={label}>
        <Icon aria-hidden="true" size={11} className="shrink-0" />
        <bdi dir="auto" className="min-w-0 truncate">{label}</bdi>
      </span>
    );
  }
  if (message.fromApp?.title) {
    const label = t("app.sentFrom", { title: message.fromApp.title });
    return (
      <span data-sent-from-app={message.fromApp.messageId} className="mt-1 flex items-center gap-1 text-[11px] text-ink-tertiary" title={label}>
        <AppWindow aria-hidden="true" size={11} className="shrink-0" />
        <bdi dir="auto" className="min-w-0 truncate">{label}</bdi>
      </span>
    );
  }
  if (message.via === "api") return <span data-via-bot-api className="mt-1 text-[11px] text-ink-tertiary" title={t("chat.viaBotApi")}>{t("chat.viaBotApi")}</span>;
  if (message.via !== "call") return null;
  return <span data-via-call className="mt-1 text-[11px] text-ink-tertiary" title={t("chat.viaCall")}>{t("chat.viaCall")}</span>;
}
