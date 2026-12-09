import { useState, type ComponentProps, type ReactNode, type Ref } from "react";
import { Check, ChevronLeft, ChevronRight, ChevronUp } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { ContextTone } from "@/lib/usage";
import type { InstanceInfo, ModelSelection } from "@/state/store";
import { UsageBars } from "./EngineUsage";
import { effortLabel } from "./ModelPicker";
import { InstanceProviderMark } from "./ProviderIcons";
import { MENU_NOTE, MENU_ROW, MENU_SEPARATOR, MENU_SHEET, MENU_TRAILING } from "./menu-recipe";
import { variantLabel, withEffort, withVariant, type reasoningOptions } from "./model-picker-reasoning";

export type ComposerStep = "root" | "model" | "reasoning";
type Reasoning = NonNullable<ReturnType<typeof reasoningOptions>>;
type Warning = Exclude<ContextTone, "quiet">;

export interface ComposerSlot {
  context: (close: () => void) => ReactNode;
  tone?: Warning;
  toneLabel?: string;
  handle?: Ref<{ open: () => void }>;
}

const STEP_BODY = "flex min-h-0 flex-col gap-1 overflow-y-auto overscroll-contain p-1.5";

export const COMPOSER_POPOVER_WIDTH = 288;
export const COMPOSER_POPOVER_CLASS = cn(MENU_SHEET, "z-[80] gap-0 overflow-hidden p-0 outline-none");

export function useComposerSteps() {
  const [state, setState] = useState<{ at: ComposerStep; moved: "forward" | "back" | null }>({ at: "root", moved: null });
  return {
    at: state.at,
    motion: state.moved === "forward" ? "menu-step-forward" : state.moved === "back" ? "menu-step-back" : "",
    go: (at: ComposerStep) => setState({ at, moved: at === "root" ? "back" : "forward" }),
    reset: () => setState({ at: "root", moved: null }),
  };
}

export function ComposerModelTrigger({ active, label, tone, toneLabel, attention, engine, title, className, ...button }: ComponentProps<"button"> & {
  active: InstanceInfo | undefined;
  label: string;
  tone: Warning | undefined;
  toneLabel: string | undefined;
  attention: string | undefined;
  engine: string;
}) {
  const warning = tone ?? (attention ? "warning" : undefined);
  const said = [toneLabel, attention].filter(Boolean).join(", ");
  return (
    <button
      {...button}
      data-composer-model={warning ?? ""}
      title={[title, toneLabel].filter(Boolean).join("\n")}
      className={cn(
        "group flex h-7 max-w-44 items-center gap-1 rounded-full bg-ink/[0.06] ps-2 pe-2 text-[13px] leading-[18px] text-ink-secondary inset-ring-[0.5px] inset-ring-ink/[0.08]",
        "transition-colors duration-(--motion-pill-hover) ease-out hover:bg-ink/[0.09] hover:text-ink aria-expanded:bg-ink/[0.09] aria-expanded:text-ink motion-reduce:transition-none",
        className,
      )}
    >
      {active ? (
        <span className="relative flex shrink-0">
          <InstanceProviderMark instance={active} size={14} subtle />
          {warning && <span aria-hidden="true" className={cn("absolute -bottom-0.5 -end-0.5 size-1.5 rounded-full ring-[1.5px] ring-composer", warning === "danger" ? "bg-danger" : "bg-warning")} />}
        </span>
      ) : warning && <span aria-hidden="true" className={cn("me-0.5 size-1.5 shrink-0 rounded-full", warning === "danger" ? "bg-danger" : "bg-warning")} />}
      <span data-composer-model-name className="min-w-0 truncate @max-[28rem]/composer:sr-only">{label}</span>
      {said && <span className="sr-only">, {said}</span>}
      <UsageBars engine={engine} className="ms-0.5" />
      <ChevronUp size={12} aria-hidden="true" className="shrink-0 text-ink-tertiary transition-[color,rotate] duration-[120ms] ease-[cubic-bezier(0.22,1,0.36,1)] group-hover:text-ink-secondary group-aria-expanded:rotate-180 motion-reduce:transition-none @max-[28rem]/composer:hidden" />
    </button>
  );
}

type SavedVariant = { variant: string; unavailable: boolean };

function savedVariantMissing(reasoning: Reasoning, selection: ModelSelection): SavedVariant | undefined {
  if (reasoning.kind !== "variant" || selection.variant === undefined || reasoning.options.some((option) => option.id === selection.variant)) return undefined;
  return { variant: selection.variant, unavailable: reasoning.reported !== undefined };
}

function reasoningRows(reasoning: Reasoning, selection: ModelSelection, missing: SavedVariant | undefined): { key: string; label: string; hint: string | undefined; next: ModelSelection | undefined }[] {
  return reasoning.kind === "variant"
    ? [
      { key: "", label: t("model.variant.session"), hint: undefined, next: withVariant(selection, undefined) },
      ...missing ? [{ key: missing.variant, label: `${missing.variant} (${t(missing.unavailable ? "model.variant.unavailable" : "model.variant.unverified")})`, hint: undefined, next: undefined }] : [],
      ...reasoning.options.map((option) => ({ key: option.id, label: variantLabel(option, reasoning.instance.driverKind), hint: undefined, next: withVariant(selection, option.id) })),
    ]
    : [
      { key: "", label: t("model.simple.auto"), hint: t("model.simple.thinkingDefault"), next: withEffort(selection, undefined) },
      ...reasoning.levels.map((level) => ({ key: level, label: effortLabel(level), hint: t(`model.simple.effortHint.${level}`), next: withEffort(selection, level) })),
    ];
}

const currentReasoning = (reasoning: Reasoning, selection: ModelSelection) => (reasoning.kind === "variant" ? selection.variant : selection.effort) ?? "";

function StepRow({ step, label, value, title, disabled, onStep }: { step: ComposerStep; label: string; value: string; title?: string; disabled?: boolean; onStep: (step: ComposerStep) => void }) {
  return (
    <button type="button" data-menu-row data-composer-step={step} disabled={disabled} title={title} onClick={() => onStep(step)} className={MENU_ROW}>
      <span className="shrink-0">{label}</span>
      <span className="ms-auto min-w-0 truncate text-ink-secondary">{value}</span>
      <ChevronRight size={16} className={MENU_TRAILING} aria-hidden="true" />
    </button>
  );
}

function StepFrame({ title, motion, back, onBack, children }: { title: string; motion: string; back: boolean; onBack: () => void; children: ReactNode }) {
  return (
    <div className={cn("flex min-h-0 flex-1 flex-col", motion)}>
      {back && (
        <div className="flex shrink-0 flex-col p-1.5 pb-0">
          <button type="button" data-menu-row data-composer-back title={t("model.simple.back")} onClick={onBack} className={cn(MENU_ROW, "font-medium")}>
            <ChevronLeft size={16} className="shrink-0 text-ink-secondary rtl:-scale-x-100" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{title}</span>
          </button>
          <div role="separator" className={cn(MENU_SEPARATOR, "mb-0")} />
        </div>
      )}
      {children}
    </div>
  );
}

export function ComposerModelSteps({ step, motion, model, modelTitle, busy, reasoning, selection, wide, context, modelList, onStep, onReasoning }: {
  step: ComposerStep;
  motion: string;
  model: string;
  modelTitle: string;
  busy: string | undefined;
  reasoning: Reasoning | null;
  selection: ModelSelection;
  wide: boolean;
  context: ReactNode;
  modelList: ReactNode;
  onStep: (step: ComposerStep) => void;
  onReasoning: (next: ModelSelection) => void;
}) {
  const back = () => onStep("root");
  if (step === "model") return <StepFrame title={t("model.simple.model")} motion={motion} back={!wide} onBack={back}>{modelList}</StepFrame>;
  const missing = reasoning ? savedVariantMissing(reasoning, selection) : undefined;
  const rows = reasoning ? reasoningRows(reasoning, selection, missing) : [];
  const current = reasoning ? currentReasoning(reasoning, selection) : "";
  if (step === "reasoning" && reasoning) return (
    <StepFrame title={t("model.simple.reasoning")} motion={motion} back onBack={back}>
      <div data-composer-reasoning className={STEP_BODY}>
        {rows.map((row) => (
          <button key={row.key} type="button" data-menu-row aria-pressed={row.key === current} disabled={!row.next} title={row.hint}
            onClick={() => row.next && onReasoning(row.next)} className={MENU_ROW}>
            <span className="min-w-0 flex-1 truncate">{row.label}</span>
            {row.key === current && <Check size={14} className="shrink-0 text-ink" aria-hidden="true" />}
          </button>
        ))}
        {missing && <p data-composer-variant-missing className={MENU_NOTE}>{t(missing.unavailable ? "model.variant.unavailableHelp" : "model.variant.unverifiedHelp")}</p>}
        {busy && <p className={MENU_NOTE}>{t("model.reasoningNextTurn")}</p>}
      </div>
    </StepFrame>
  );
  return (
    <div data-composer-root className={cn(STEP_BODY, motion)}>
      <StepRow step="model" label={t("model.simple.model")} value={model} title={busy ?? modelTitle} disabled={Boolean(busy)} onStep={onStep} />
      {reasoning && <StepRow step="reasoning" label={t("model.simple.reasoning")} value={rows.find((row) => row.key === current)?.label ?? current} onStep={onStep} />}
      <div role="separator" className={MENU_SEPARATOR} />
      {context}
    </div>
  );
}
