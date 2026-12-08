import { use, useMemo, useState, type MouseEvent } from "react";
import { ArrowUpRight, Check, Circle, CircleSlash, Loader2, X } from "lucide-react";
import { LiveToolsContext } from "@/hooks/use-live-tool-ids";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { EffectivePlace } from "@/lib/place";
import { planCard, taskPlans, type PlanCard, type PlanStepState } from "@/lib/task-plan";
import type { Message } from "@/state/store";
import { useChatRows } from "./ChatRows";
import { ELEVATED_CARD } from "./elevated";
import { PeerMessagesContext } from "./PeerExchange";
import { useWatchScreen } from "./WatchScreenButton";

/** shortcut: a long plan shows its first steps, even when the step in hand is further down; window on that step if plans this long turn out common. */
const SHOWN_STEPS = 8;

function StateMark({ state, size = 16 }: { state: PlanStepState; size?: number }) {
  const props = { size, "aria-hidden": true, className: "shrink-0" } as const;
  switch (state) {
    case "running": return <Loader2 {...props} className="shrink-0 text-ink-secondary motion-safe:animate-spin" />;
    case "completed": return <Check {...props} className="shrink-0 text-success" />;
    case "failed": return <X {...props} className="shrink-0 text-danger" />;
    case "stopped": return <CircleSlash {...props} className="shrink-0 text-ink-tertiary" />;
    case "pending": return <Circle {...props} className="shrink-0 text-ink-tertiary" />;
  }
}

/** A turn's plan as one card: where it stands, how far it is, and each step's state in words as well as marks. */
export function TaskPlanView({ title, card, onWatch }: { title: string; card: PlanCard; onWatch?: (event: MouseEvent<HTMLElement>) => void }) {
  const [all, setAll] = useState(false);
  const steps = all ? card.steps : card.steps.slice(0, SHOWN_STEPS);
  const count = t("chat.plan.steps", { done: card.done, total: card.total });
  return (
    <section data-task-plan={card.state} aria-label={title} className={cn("w-full max-w-[680px] overflow-hidden rounded-2xl text-[14px] text-ink", ELEVATED_CARD)}>
      <div className="flex items-center gap-2 px-4 pt-3 pb-2">
        <StateMark state={card.state} />
        <h3 dir="auto" className="min-w-0 flex-1 truncate font-medium">{title}</h3>
        <span className="sr-only">{t(`chat.plan.state.${card.state}`)}</span>
        {card.total > 0 && <span className="shrink-0 text-[12px] tabular-nums text-ink-secondary">{count}</span>}
      </div>
      {card.progress !== "none" && (
        <div
          role="progressbar" aria-label={t("chat.plan.progress")}
          {...(card.progress === "determinate" ? { "aria-valuemin": 0, "aria-valuemax": card.total, "aria-valuenow": card.done, "aria-valuetext": count } : {})}
          className="mx-4 h-0.5 overflow-hidden rounded-full bg-ink/[0.07]"
        >
          {card.progress === "determinate"
            ? <div className="h-full rounded-full bg-ink-secondary" style={{ width: `${(card.done / card.total) * 100}%` }} />
            : <div className="h-full rounded-full bg-ink-secondary motion-safe:animate-pulse" />}
        </div>
      )}
      {steps.length > 0 && (
        <ol className="flex flex-col gap-2 px-4 py-3">
          {steps.map((step, index) => (
            <li key={index} data-step={step.state} className="flex items-start gap-2 leading-5">
              <span className="flex h-5 items-center"><StateMark state={step.state} /></span>
              <span dir="auto" className={cn("min-w-0 flex-1 break-words", step.state === "pending" || step.state === "stopped" ? "text-ink-tertiary" : step.state === "failed" && "text-danger")}>{step.text}</span>
              {step.state === "failed" || step.state === "stopped"
                ? <span className="shrink-0 text-[12px] text-ink-secondary">{t(`chat.plan.state.${step.state}`)}</span>
                : <span className="sr-only">{t(`chat.plan.state.${step.state}`)}</span>}
            </li>
          ))}
        </ol>
      )}
      {card.steps.length > steps.length && (
        <button type="button" onClick={() => setAll(true)} className="mx-2 mb-2 rounded-lg px-2 py-1 text-[13px] text-ink-secondary hover:bg-ink/[0.06] hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
          {t("chat.plan.showAll", { total: card.total })}
        </button>
      )}
      {onWatch && (
        <button type="button" data-testid="plan-watch-screen" onClick={onWatch} className="flex w-full items-center justify-between gap-2 border-t-[0.5px] border-ink/10 px-4 py-2.5 text-start text-[13px] text-ink-secondary hover:bg-ink/[0.04] hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus">
          {t("chat.plan.viewComputer")}
          <ArrowUpRight size={16} aria-hidden="true" className="shrink-0 rtl:-scale-x-100" />
        </button>
      )}
    </section>
  );
}

/** The plan a plan step belongs to, read from the stored transcript: it updates in place as steps arrive and reads the
 * same after a reload. Live while the turn that wrote it is still running. */
export function TaskPlanCard({ message, place }: { message: Message; place: EffectivePlace }) {
  const { botId, botName } = useChatRows();
  const messages = use(PeerMessagesContext), liveTools = use(LiveToolsContext);
  const plan = useMemo(() => taskPlans(messages).find((one) => one.ids.includes(message.id)), [messages, message.id]);
  const live = Boolean(plan && liveTools.has(plan.ids.at(-1)!));
  const { screen, watch } = useWatchScreen(botId, messages, liveTools, place);
  if (!plan) return null;
  const card = planCard(plan, live);
  if (!card.total && !live) return null;
  return <TaskPlanView title={t("chat.plan.title", { name: botName })} card={card} onWatch={live && screen ? watch : undefined} />;
}
