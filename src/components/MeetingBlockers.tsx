import { useLayoutEffect, useRef } from "react";
import type { MeetingBlockerAction, MeetingBlockersView } from "../../shared/wire";
import { meetingChoices } from "../../shared/meeting-choice";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { blockerSummary } from "@/lib/meeting";
import type { Bot } from "@/state/store";
import { BotAvatar } from "./Avatar";

type Result = MeetingBlockersView["results"][number];

const quiet = "ui-button ui-button-md ui-button-ghost shrink-0 text-ink-secondary touch:min-h-10";

export function MeetingBlockers({ members, view, sending, error, stage = false, guidance, onAnswer, onDismiss }: {
  members: Bot[];
  view: MeetingBlockersView;
  sending: boolean;
  error: boolean;
  stage?: boolean;
  guidance?: string;
  onAnswer: (action: MeetingBlockerAction) => void;
  onDismiss: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const returnFocus = useRef(false);
  const { current, results } = view;
  const bot = (id?: string) => members.find(member => member.id === id);
  const owner = bot(current?.botId);
  const next = bot(current?.nextBotId);
  const last = results.findLast(result => result.number !== current?.number);
  useLayoutEffect(() => {
    const node = panel.current;
    if (!node) return;
    node.scrollTop = 0;
    if (returnFocus.current) node.querySelector<HTMLElement>("[data-heading]")?.focus({ preventScroll: true });
    returnFocus.current = false;
  }, [view.token]);

  function choiceHint(): string {
    if (sending) return t("call.group.savingAnswer");
    if (guidance !== undefined) return guidance;
    if (!current?.choices.length) return t("call.group.blocker.free");
    return t(current.allowsCustom ? "call.group.blocker.alternative" : "call.group.stageHint");
  }

  const choose = (action: MeetingBlockerAction) => (event: React.MouseEvent) => {
    if (event.detail > 1 || sending) return;
    returnFocus.current = event.detail === 0;
    onAnswer(action);
  };

  const resultRow = (result: Result) => {
    const member = bot(result.botId);
    const label = result.answer === null ? t("call.group.blocker.revisit") : t("call.group.blocker.change");
    const name = member?.name ?? t("call.group.member");
    return (
      <div key={result.number} className="flex items-center gap-2 py-1 text-[13px] leading-5">
        {member && <BotAvatar bot={member} size={20} state="idle" />}
        <span className="min-w-0 flex-1 text-ink-secondary [overflow-wrap:anywhere]">
          <bdi className="font-medium text-ink">{name}</bdi>
          {!current && <> · <bdi>{result.question}</bdi></>}
          {result.withdrawn && <> · {t("call.group.blocker.closed")}</>}
          {" · "}<bdi>{result.answer ?? t("call.group.blocker.later")}</bdi>
        </span>
        <button type="button" className={quiet} aria-label={label + " · " + name + " · " + result.question} disabled={sending} onClick={choose({ review: result.number })}>{label}</button>
      </div>
    );
  };

  return (
    <div data-meeting-blockers aria-busy={sending} className={cn("@container flex min-h-0 w-full min-w-0 flex-col", !stage && "max-h-[min(48dvh,26rem)] border-b border-hairline pb-1")}>
      <div ref={panel} className="min-h-0 overflow-y-auto overscroll-contain">
        {current ? (
          <>
            {last && !stage && resultRow(last)}
            <div data-heading tabIndex={-1} aria-live="polite" aria-atomic="true" className={stage ? "space-y-3 pb-3" : "space-y-1 py-1"}>
              <div className="flex items-center gap-2">
                {owner && <BotAvatar bot={owner} state="thinking" size={stage ? 36 : 28} />}
                <bdi className="min-w-0 flex-1 truncate text-sm font-medium">{owner?.name ?? t("call.group.member")}</bdi>
                <span className="text-xs text-ink-secondary tabular-nums">{t("call.group.blocker.progress", { number: current.place ?? current.number, total: view.total })}</span>
              </div>
              <p className={cn("[overflow-wrap:anywhere]", stage ? "text-[17px] leading-6 font-semibold tracking-[-0.01em]" : "text-[15px] font-medium leading-[22px]")} dir="auto">{current.question}</p>
            </div>
            {stage && <p role="status" className="pb-3 text-[13px] leading-[18px] text-ink-secondary">{choiceHint()}</p>}
            {current.choices.length > 0 && (
              <div role="group" aria-label={current.question} className={cn("grid min-w-0 grid-cols-1 py-1 @sm:grid-cols-2", stage ? "gap-2" : "gap-1.5")}>
                {meetingChoices(current.choices).map(({ key, text }, i) => {
                  const choice = current.choices[i]!;
                  const selected = results.some(r => r.number === current.number && r.answer === choice);
                  return (
                    <button key={view.token + i} type="button" disabled={sending} onClick={choose({ pick: i + 1 })}
                      aria-current={selected || undefined} className={cn("ui-button min-h-9 min-w-0 text-start whitespace-normal aria-[current=true]:ring-2 aria-[current=true]:ring-inset aria-[current=true]:ring-focus touch:min-h-11",
                        stage ? "min-h-11 justify-start gap-3 py-2" : "ui-button-md justify-between")}>
                      {stage && <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-ink/[0.08] text-ink">{key}</span>}
                      <bdi className="min-w-0 [overflow-wrap:anywhere]">{text}</bdi>
                      {!stage && <span className="shrink-0 text-xs text-ink-secondary">{key}</span>}
                    </button>
                  );
                })}
              </div>
            )}
            {last && stage && resultRow(last)}
          </>
        ) : (
          <>
            <div className="flex items-center justify-between gap-2">
              <span data-heading tabIndex={-1} role="status" className="font-medium">{blockerSummary(view)}</span>
              <button type="button" className={quiet} onClick={onDismiss}>{t("common.done")}</button>
            </div>
            <div className="divide-y divide-hairline">{results.map(resultRow)}</div>
          </>
        )}
      </div>
      {current && (
        <div className={cn("flex shrink-0 items-center justify-between gap-1", stage && "pt-2")}>
          <span className="min-w-0 truncate text-xs text-ink-secondary">{next && t("call.group.blocker.next", { name: next.name })}</span>
          <button type="button" className={quiet} disabled={sending} onClick={choose({ later: true })}>{t("call.group.blocker.leave")}</button>
        </div>
      )}
      {error && <p role="alert" className="py-1 text-[13px] text-danger">{t("call.group.blocker.retry")}</p>}
    </div>
  );
}
