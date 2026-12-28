import { Brain, Info, RefreshCw } from "lucide-react";
import { use } from "react";
import { useTeamShell } from "@/lib/team-shell";
import { useStoreDispatch } from "@/state/store-select";
import { statusActivity } from "@/lib/activity-runs";
import { isSavedToThreadLine } from "@/lib/activity-text";
import { PageViewerContext } from "@/lib/cloud-sign-in";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { type Message } from "@/state/store";
import { bugReportFixedText } from "./BugReportNote";
import { CancelledTurnRow } from "./CancelledTurnRow";
import { FirstReplyRescueRow } from "./FirstReplyRescueRow";
import { TeamNote } from "./team/TeamNote";

const pill = "rounded-full border border-hairline/40 px-2.5 py-1 text-[13px] text-ink hover:bg-raised";

export function StatusActivityRow({ message }: { message: Message }) {
  const dispatch = useStoreDispatch(), team = useTeamShell(), member = use(PageViewerContext)?.teamRole === "member";
  const status = statusActivity(message);
  if (!status) return null;
  if (status.kind === "stopped") return <CancelledTurnRow name={message.tool?.name} stoppedBy={message.stoppedBy} />;
  if (isSavedToThreadLine(message)) {
    return <div role="status" data-saved-to-thread="" className="flex w-fit items-center gap-1.5 px-1 text-[12px] leading-4 text-ink-tertiary"><Brain size={14} aria-hidden="true" />{status.text}</div>;
  }
  if (message.tool?.rescue) return <FirstReplyRescueRow rescue={message.tool.rescue} text={status.text} at={message.at} />;
  const Icon = status.kind === "recovery" ? RefreshCw : Info;
  // A notice that signing in fixes (an AI signed out) opens the place to sign in again.
  if (status.kind === "notice" && message.tool?.setup === true) {
    const signIn = () => dispatch({ type: "toggleAppSettings", open: true, section: "engines" });
    return team ? <TeamNote role="status" tone="quiet" words={status.text} action={member ? null : { label: t("chat.notice.signIn"), onPress: signIn }} /> : (
      <div role="status" className="flex w-fit max-w-[min(var(--chat-prose-max),var(--chat-card-pct))] flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-hairline/40 bg-panel px-3 py-2 text-[13px] text-ink-secondary">
        <span className="flex min-w-0 items-start gap-2">
          <Icon size={13} aria-hidden="true" className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{status.text}</span>
        </span>
        <button type="button" className={pill} title={t("chat.notice.signInHint")}
          onClick={signIn}>
          {t("chat.notice.signIn")}
        </button>
      </div>
    );
  }
  return (
    <div role="status" className={cn("flex w-fit max-w-[min(var(--chat-prose-max),var(--chat-card-pct))] items-start gap-2 text-[13px] text-ink-secondary", team ? "leading-5" : "rounded-xl border border-hairline/40 bg-panel px-3 py-2")}>
      <Icon size={13} aria-hidden="true" className={cn("shrink-0", team ? "mt-1" : "mt-0.5")} />
      <span className={cn("min-w-0 break-words", team && "first-letter:uppercase")}>{(message.bugReport && bugReportFixedText(message.bugReport)) ?? status.text}</span>
    </div>
  );
}
