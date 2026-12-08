import { createContext, use, useId, useMemo, useState, type MouseEvent } from "react";
import { ArrowUpRight, Check, ChevronDown, Circle, CircleSlash, Loader2, RefreshCw, X } from "lucide-react";
import { LiveToolsContext } from "@/hooks/use-live-tool-ids";
import { useReactor } from "@/lib/cloud-guest";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { EffectivePlace } from "@/lib/place";
import { planCard, taskPlans, type PlanCard, type PlanStepState } from "@/lib/task-plan";
import type { Message } from "@/state/store";
import { stoppedWords } from "./CancelledTurnRow";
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

/** Each state's own muted tint: the word and its mark say it, the tint only agrees. */
const CHIP_TINT: Record<PlanCard["state"], string> = { running: "bg-accent/10", stopped: "bg-ink/[0.06]", failed: "bg-danger/10", completed: "bg-success/10" };

/** What a stopped plan says in its foot, and the retry its turn still has. */
export type PlanFoot = { words: string; onRetry?: () => void };
/** The row a chat lets the person retry, and how. Absent outside a chat that hands its stopped rows to the plan card. */
export const PlanRetryContext = createContext<{ retryableId?: string; retry: () => void } | null>(null);

/** A turn's plan as one card: where it stands, how far it is, and each step's state in words as well as marks. A
 * finished plan rests as its one summary line until it is opened. */
export function TaskPlanView({ title, card, foot, onWatch }: { title: string; card: PlanCard; foot?: PlanFoot; onWatch?: (event: MouseEvent<HTMLElement>) => void }) {
  const [all, setAll] = useState(false);
  const [toggled, setToggled] = useState<boolean | null>(null);
  const listId = useId();
  const done = card.state === "completed", open = toggled ?? !done;
  const steps = all ? card.steps : card.steps.slice(0, SHOWN_STEPS);
  const count = t("chat.plan.steps", { done: card.done, total: card.total });
  return (
    <section data-task-plan={card.state} aria-label={title} className={cn("w-full max-w-[680px] overflow-hidden rounded-2xl text-[14px] text-ink", ELEVATED_CARD)}>
      <div className={cn("flex flex-wrap items-center gap-x-2 gap-y-1 px-4 pt-3", open ? "pb-2" : "pb-3")}>
        <h3 dir="auto" className="min-w-0 flex-1 truncate font-medium">{title}</h3>
        {!open && <span className="shrink-0 text-[12px] tabular-nums text-ink-secondary">{count}</span>}
        <span data-plan-chip className={cn("flex h-5 shrink-0 items-center gap-1 rounded-full px-2 text-[12px] font-medium leading-4 text-ink", CHIP_TINT[card.state])}>
          <StateMark state={card.state} size={12} />{t(`chat.plan.chip.${card.state}`)}
        </span>
        {done && (
          <button type="button" aria-expanded={open} aria-controls={listId} aria-label={t("chat.run.showSteps")} onClick={() => setToggled(!open)} className="-me-1.5 flex size-6 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-ink/[0.06] hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
            <ChevronDown size={16} aria-hidden="true" className={cn(open && "rotate-180")} />
          </button>
        )}
      </div>
      <div id={listId} hidden={!open}>
        {card.progress === "determinate" && (
          <div className="flex items-baseline justify-between gap-2 px-4 pb-1.5 text-[12px] tabular-nums text-ink-secondary">
            <span>{t("chat.plan.stepsCompleted", { done: card.done, total: card.total })}</span>
            <span>{Math.round((card.done / card.total) * 100)}%</span>
          </div>
        )}
        {card.progress !== "none" && (
          <div
            role="progressbar" aria-label={t("chat.plan.progress")}
            {...(card.progress === "determinate" ? { "aria-valuemin": 0, "aria-valuemax": card.total, "aria-valuenow": card.done, "aria-valuetext": count } : {})}
            className="mx-4 h-1 overflow-hidden rounded-full bg-ink/[0.07]"
          >
            {card.progress === "determinate"
              ? <div className="h-full rounded-full bg-success" style={{ width: `${(card.done / card.total) * 100}%` }} />
              : <div className="h-full rounded-full bg-ink-secondary motion-safe:animate-pulse" />}
          </div>
        )}
        {steps.length > 0 && (
          <ol className="flex flex-col gap-2 px-4 py-3">
            {steps.map((step, index) => (
              <li key={index} data-step={step.state} className="flex items-start gap-2 leading-5">
                <span className="flex h-5 items-center"><StateMark state={step.state} /></span>
                <span dir="auto" className={cn("min-w-0 flex-1 break-words", step.state === "pending" && "text-ink-secondary")}>{step.text}</span>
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
      </div>
      {foot && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t-[0.5px] border-ink/10 py-1.5 ps-4 pe-2 text-[13px] text-ink-secondary">
          <span className="py-1">{foot.words}</span>
          {foot.onRetry && (
            <button type="button" onClick={foot.onRetry} className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 hover:bg-ink/[0.06] hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
              <RefreshCw size={12} aria-hidden="true" /> {t("chat.retry")}
            </button>
          )}
        </div>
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
  const retry = use(PlanRetryContext), viewer = useReactor();
  if (!plan) return null;
  const card = planCard(plan, live);
  if (!card.total && !live) return null;
  const stopped = retry && plan.stopped;
  const foot = stopped ? { words: stoppedWords(stopped.tool?.name, stopped.stoppedBy, viewer), onRetry: stopped.id === retry.retryableId ? retry.retry : undefined } : undefined;
  return <TaskPlanView title={t("chat.plan.title", { name: botName })} card={card} foot={foot} onWatch={live && screen ? watch : undefined} />;
}
