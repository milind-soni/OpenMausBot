import { createContext, useContext, type ReactNode } from "react";
import { AlertCircle, Bot as BotIcon, CalendarClock, Check, Inbox, Loader2, Send, TriangleAlert, Webhook, Zap, type LucideIcon } from "lucide-react";

import { appWhen } from "@/lib/app-automations";
import { capital, doesPhrase, isDue, lastWhen, nextWhen, plainWhen, runLine, scriptRunText, sourcePhrase, type Automation } from "@/lib/automations";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { modelLabel } from "@/lib/model-label";
import { plainPreviewText } from "@/lib/plain-preview";
import { partlyDone } from "@/lib/routine-display";
import type { Routine, RoutineRun } from "@/lib/routines";
import type { LocaleKey } from "@/locales";
import type { WebhookTrigger } from "@/lib/webhooks";
import type { Bot, InstanceInfo, ModelSelection } from "@/state/store";
import { BotAvatar } from "../../Avatar";
import { ChatMarkdown } from "../../ChatMarkdown";
import { availableThread } from "../../routines/ResultsDestination";
import { endedAtCheck, type StepId, type StepState } from "./canvas-graph";

export interface CanvasView {
  automation: Automation;
  bot: Bot | undefined;
  instances: readonly InstanceInfo[];
  /** A routine's own model, which its runs use instead of the bot's. */
  routineModel?: ModelSelection;
  /** Where its results go, as a person reads it. */
  resultPlace: string;
  /** The run whose steps the canvas shows. */
  run: RoutineRun | undefined;
  states: Partial<Record<StepId, StepState>>;
  /** Steps the search found. */
  found: ReadonlySet<StepId>;
}

const CanvasContext = createContext<CanvasView | null>(null);
export const CanvasProvider = CanvasContext.Provider;

export function useCanvas(): CanvasView {
  const view = useContext(CanvasContext);
  if (!view) throw new Error("useCanvas outside CanvasProvider");
  return view;
}

const STATE_RING: Record<StepState, string> = {
  waiting: "border-hairline",
  running: "border-accent",
  needsYou: "border-warning",
  done: "border-success",
  partial: "border-warning",
  failed: "border-danger",
  skipped: "border-hairline",
};

/** The word of each state; a run partly done names itself in its line, with what went wrong. */
const STATE_WORD = {
  waiting: "automations.canvas.state.waiting",
  running: "automations.canvas.state.running",
  needsYou: "automations.status.needsYou",
  done: "automations.canvas.state.done",
  failed: "automations.canvas.state.failed",
  skipped: "automations.canvas.state.skipped",
} as const satisfies Record<Exclude<StepState, "partial">, LocaleKey>;

const stateWord = (state: StepState | undefined) => (!state || state === "partial" ? "" : t(STATE_WORD[state]));

const STATE_TONE: Record<StepState, string> = {
  waiting: "text-ink-tertiary",
  running: "text-accent-text",
  needsYou: "text-warning",
  done: "text-success",
  partial: "text-warning",
  failed: "text-danger",
  skipped: "text-ink-tertiary",
};

const STATE_ICON: Partial<Record<StepState, LucideIcon>> = {
  running: Loader2, needsYou: TriangleAlert, done: Check, partial: TriangleAlert, failed: AlertCircle,
};

function StateLine({ state, text }: { state: StepState | undefined; text?: string }) {
  if (!state) return null;
  const Icon = STATE_ICON[state];
  const word = stateWord(state);
  return (
    <p data-step-state={state} className={cn("flex min-w-0 items-center gap-1.5 text-[12px]", STATE_TONE[state])}>
      {Icon && <Icon size={14} aria-hidden="true" className={cn("shrink-0", state === "running" && "animate-spin motion-reduce:animate-none")} />}
      {word && <span className="shrink-0 font-medium">{word}</span>}
      {text && <span title={text} className={cn("min-w-0 truncate", word ? "text-ink-secondary" : "font-medium")}>{text}</span>}
    </p>
  );
}

/** A step: its caption above, a flat card, and what the shown run did there. */
export function StepFrame({ id, caption, icon, children }: { id: StepId; caption: string; icon: ReactNode; children: ReactNode }) {
  const { states, found } = useCanvas();
  const state = states[id];
  return (
    <section data-canvas-step={id} aria-label={caption} className="w-[300px] max-w-full">
      <h3 className="mb-1.5 flex items-center gap-1.5 px-1 text-[12px] font-medium text-ink-secondary">{icon}{caption}</h3>
      <div className={cn("rounded-xl border bg-card p-3 text-[13px] text-ink transition-colors duration-[120ms] motion-reduce:transition-none",
        state ? STATE_RING[state] : "border-hairline", found.has(id) && "ring-2 ring-focus ring-offset-2 ring-offset-app")}>
        {children}
      </div>
    </section>
  );
}

function triggerKind(automation: Automation): { icon: ReactNode; label: string; when: string } {
  if (automation.kind === "schedule" && automation.schedule) {
    return { icon: <CalendarClock size={16} aria-hidden="true" />, label: t("automations.canvas.trigger.schedule"), when: capital(plainWhen(automation.schedule)) };
  }
  if (automation.kind === "app" && automation.appTrigger) {
    return { icon: <Zap size={16} aria-hidden="true" />, label: automation.appTrigger.appName, when: capital(appWhen(automation.appTrigger)) };
  }
  return { icon: <Webhook size={16} aria-hidden="true" />, label: t("automations.canvas.trigger.webhook"), when: t("automations.canvas.trigger.webhookWhen", { source: sourcePhrase(automation.name) }) };
}

/** What the program of a scripted schedule did at its last check: it runs first and decides whether the bot starts. */
function scriptText(automation: Automation): string | undefined {
  return automation.script && `${t("automations.script.title")} · ${scriptRunText(automation.scriptRun)}`;
}

/** When the shown run started or was due, and that its check found nothing new; before a first run, when that will be. */
function triggerLine({ automation, run }: Pick<CanvasView, "automation" | "run">): string | undefined {
  if (!run) return automation.nextRunAt == null || isDue(automation) ? undefined : capital(t("automations.next", { when: nextWhen(automation.nextRunAt) }));
  const when = capital(lastWhen(run.startedAt ?? run.scheduledFor));
  return endedAtCheck(run) ? `${when} · ${t("automations.run.nothingNew")}` : when;
}

export function TriggerStep({ when, footer }: { when?: ReactNode; footer?: ReactNode }) {
  const view = useCanvas();
  const { automation, run, states } = view;
  const kind = triggerKind(automation);
  const line = triggerLine(view);
  const script = scriptText(automation);
  return (
    <StepFrame id="trigger" caption={t("automations.canvas.trigger.caption")} icon={<Zap size={14} aria-hidden="true" />}>
      <div className="flex items-center gap-2 font-medium">{kind.icon}<span className="min-w-0 truncate">{kind.label}</span></div>
      {when ?? <p data-canvas-when="" className="mt-2 rounded-lg bg-inset px-2.5 py-2 text-ink">{kind.when}</p>}
      {script && <p data-canvas-script="" title={t("automations.script.help")} className="mt-2 text-[12px] text-ink-secondary">{script}</p>}
      <div className="mt-2 space-y-1">
        <StateLine state={states.trigger} text={line} />
        {!run && line && <p className="text-[12px] text-ink-secondary">{line}</p>}
      </div>
      {footer}
    </StepFrame>
  );
}

function modelText(view: Pick<CanvasView, "routineModel" | "bot" | "instances">): string {
  const selection = view.routineModel ?? view.bot?.modelSelection;
  if (!selection) return t("routines.unavailableBot");
  const instance = view.instances.find((candidate) => candidate.instanceId === selection.instanceId);
  return modelLabel(instance, selection.model);
}

/** The reply a run came back with, unless it only said there was nothing new. */
function shownOutput(run: RoutineRun | undefined): string | undefined {
  if (!run || run.report?.state === "quiet" || (run.status !== "completed" && !partlyDone(run))) return undefined;
  return run.output?.trim() || undefined;
}

/** The run in one line, for a run that reached the bot; left out where its whole reply shows instead. */
function botLine({ run, states }: Pick<CanvasView, "run" | "states">): string | undefined {
  if (!run || !states.bot || (shownOutput(run) && !partlyDone(run))) return undefined;
  return runLine(run).text;
}

export function BotStep({ task, botPicker, footer }: { task?: ReactNode; botPicker?: ReactNode; footer?: ReactNode }) {
  const view = useCanvas();
  const { automation, bot, run, states } = view;
  const instructions = automation.instructions.trim();
  const output = shownOutput(run);
  return (
    <StepFrame id="bot" caption={t("automations.canvas.bot.caption")} icon={<BotIcon size={14} aria-hidden="true" />}>
      {task ?? <p data-canvas-task="" title={instructions} className="line-clamp-5 whitespace-pre-wrap break-words rounded-lg bg-inset px-2.5 py-2 leading-relaxed">{instructions || capital(doesPhrase(instructions))}</p>}
      <div className="mt-2 flex min-w-0 items-center justify-between gap-2">
        {botPicker ?? <span className="flex min-w-0 items-center gap-1.5 font-medium">
          {bot && <BotAvatar bot={bot} size={20} />}
          <span className="min-w-0 truncate">{bot?.name ?? t("routines.unavailableBot")}</span>
        </span>}
        <span data-canvas-model="" title={t(view.routineModel ? "automations.canvas.bot.routineModel" : "automations.canvas.bot.botModel")} className="ui-chip min-w-0 shrink truncate border border-hairline text-ink-secondary">{modelText(view)}</span>
      </div>
      <div className="mt-2 space-y-1">
        <StateLine state={states.bot} text={botLine(view)} />
        {output && (
          <div data-canvas-output="" className="nodrag nopan nowheel max-h-40 overflow-y-auto rounded-lg bg-inset px-2.5 py-2 text-[13px] leading-relaxed [&_p]:my-1">
            <ChatMarkdown text={output} />
          </div>
        )}
      </div>
      {footer}
    </StepFrame>
  );
}

/** The chat its next results go to, as the server picks one: for an outside event the chat a person chose, else the one
 * it last reported to; never one that is archived or closed. */
export function resultPlace(automation: Pick<Automation, "appTrigger">, sources: {
  bot?: Pick<Bot, "tasks">;
  routine?: Pick<Routine, "deliver" | "resultsThreadId">;
  webhook?: Pick<WebhookTrigger, "preferredThreadId" | "lastReportedThreadId" | "resultsThreadId">;
}): string {
  if (sources.routine?.deliver === "brief") return t("automations.canvas.result.brief");
  const event = sources.webhook ?? automation.appTrigger;
  const threadId = sources.routine?.resultsThreadId ?? event?.preferredThreadId ?? event?.lastReportedThreadId ?? sources.webhook?.resultsThreadId;
  const chat = sources.bot?.tasks?.find((task) => task.threadId === threadId && availableThread(task));
  return chat?.title ?? t("routines.results.previous");
}

/** What became of the run's report, once the results step has a state. */
function resultLine({ run, states }: Pick<CanvasView, "run" | "states">): string | undefined {
  if (!run || !states.result) return undefined;
  const failed = !partlyDone(run) && (run.status === "failed" || run.status === "cancelled");
  return run.report?.state === "quiet" ? t("automations.run.nothingNew")
    : run.report?.state === "posted" ? t(failed ? "automations.canvas.result.postedFailure" : "automations.canvas.result.posted") : undefined;
}

/** What each step shows, as one line of words, so finding a step searches the same text a person reads on it. */
export function stepTexts(view: Omit<CanvasView, "found">): Record<StepId, string> {
  const { automation, bot, run, states } = view;
  const kind = triggerKind(automation);
  const said = (id: StepId) => stateWord(states[id]);
  const instructions = automation.instructions.trim() || capital(doesPhrase(automation.instructions));
  return {
    trigger: [t("automations.canvas.trigger.caption"), kind.label, kind.when, scriptText(automation) ?? "", said("trigger"), triggerLine(view) ?? ""].join(" "),
    bot: [t("automations.canvas.bot.caption"), instructions, bot?.name ?? t("routines.unavailableBot"), modelText(view), said("bot"), botLine(view) ?? "", plainPreviewText(shownOutput(run) ?? "")].join(" "),
    result: [t("automations.canvas.result.caption"), view.resultPlace, said("result"), resultLine(view) ?? ""].join(" "),
  };
}

export function ResultStep({ place, footer }: { place?: ReactNode; footer?: ReactNode }) {
  const view = useCanvas();
  return (
    <StepFrame id="result" caption={t("automations.canvas.result.caption")} icon={<Send size={14} aria-hidden="true" />}>
      {place ?? <div className="flex min-w-0 items-center gap-2 font-medium"><Inbox size={16} aria-hidden="true" className="shrink-0" /><span data-canvas-place="" className="min-w-0 truncate">{view.resultPlace}</span></div>}
      <div className="mt-2 space-y-1">
        <StateLine state={view.states.result} text={resultLine(view)} />
      </div>
      {footer}
    </StepFrame>
  );
}
