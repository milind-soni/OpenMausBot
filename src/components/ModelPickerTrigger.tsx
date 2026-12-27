import { createContext, useContext, type ComponentProps, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { limitLine } from "@/lib/limit-resets";
import { modelName, nameBesideMark, variantSuffix } from "@/lib/simple-model-menu";
import type { InstanceInfo, ModelSelection } from "@/state/store";
import { offeredEffortLevels } from "../../shared/wire";
import { ELEVATED_FLOAT, ELEVATED_HOVER } from "./elevated";
import { UsageBars, UsageOutline, useEngineUsage } from "./EngineUsage";
import { InstanceProviderMark } from "./ProviderIcons";

type OwnTrigger = (props: Omit<ComponentProps<"button">, "title"> & { active: InstanceInfo | undefined; name: string; attention: string | undefined }) => ReactNode;

/** Draws the button of the model menus below it in a look of their own. */
export const ModelTriggerLook = createContext<OwnTrigger | null>(null);

/** Simple mode's model button: the AI's mark, then the model, its reasoning and usage bars and a chevron. The plain
 * header button traces its edge with the usage left instead of the bars, in the bot's colour.
 *
 * In the chat header, `folded` (a side panel narrows the chat) leaves only the mark, in a round button the size of the
 * header's others; `summary` then names the model for screen readers. styles.css (`[data-model-pill]`) glides the
 * width and eases the words out and back in; the fold is off with reduced motion. */
export function SimpleModelTrigger({ active, selection, attention, contained, size, folded = false, plain = false, summary, badge, usage = true, className, ...button }: ComponentProps<"button"> & {
  /** False for another place's engine: this computer's usage and limits are never its. */
  usage?: boolean;
  active: InstanceInfo | undefined;
  selection: ModelSelection;
  attention: string | undefined;
  contained: boolean;
  size: "sm" | "md";
  folded?: boolean;
  /** The header's model as the AI's logo, the model and a chevron: no pill and no fold. */
  plain?: boolean;
  summary: string;
  /** A small mark after the model's name: the place a bot opened in place runs on. */
  badge?: ReactNode;
}) {
  const header = !contained && size === "md" && !plain;
  const name = modelName(active, selection.model), own = useContext(ModelTriggerLook);
  const traced = useEngineUsage(plain && usage ? selection.instanceId : undefined, selection.model);
  // The header names the thinking level after the model, as the menu's Thinking row does: "Sonnet 5.5 · Auto".
  const thinking = plain && selection.variant === undefined && offeredEffortLevels(active, selection.model).length > 0
    ? ` · ${selection.effort ? t(`model.effort.${selection.effort}`) : t("model.simple.auto")}` : undefined;
  if (own) {
    const { title: _title, ...props } = button;
    return own({ ...props, active, name, attention });
  }
  return (
    <button
      {...button}
      data-model-pill={header ? "" : undefined}
      data-folded={header && folded ? "" : undefined}
      aria-label={header && folded ? summary : undefined}
      className={cn(
        "group flex items-center rounded-full text-[13px] leading-[18px] text-ink-secondary disabled:cursor-not-allowed disabled:text-ink-tertiary",
        contained
          ? "min-w-0 max-w-[72%] transition-colors duration-(--motion-pill-hover) ease-out hover:bg-ink/[0.06] hover:text-ink aria-expanded:bg-ink/[0.08] aria-expanded:text-ink disabled:hover:bg-transparent"
          : plain ? cn("relative shrink-0 transition-[color,background-color,box-shadow] duration-(--motion-pill-hover) ease-out hover:bg-ink/[0.04] hover:text-ink aria-expanded:bg-ink/[0.04] aria-expanded:text-ink motion-reduce:transition-none",
            !traced && "hover:shadow-[0_0_0_0.5px_var(--color-edge)] aria-expanded:shadow-[0_0_0_0.5px_var(--color-edge)]")
          : cn("shrink-0", ELEVATED_FLOAT, ELEVATED_HOVER, "hover:text-ink aria-expanded:text-ink disabled:hover:bg-composer"),
        size === "sm" ? "h-7 pl-2 pr-1.5" : contained ? "h-8 pl-2.5 pr-2" : plain ? "h-9 px-3" : "h-9 min-w-9 justify-center pl-3 pr-2.5",
        className,
      )}
    >
      {plain ? <>{attention && <span data-model-attention className="me-1.5 size-1.5 shrink-0 rounded-full bg-warning" />}{active && <InstanceProviderMark instance={active} size={15} className="me-1.5" />}</> : <span data-model-pill-mark={header ? "" : undefined} className="relative me-1.5 flex shrink-0 group-disabled:opacity-50">
        {active
          ? <InstanceProviderMark instance={active} size={14} subtle />
          : <span className="size-3.5 rounded-full bg-ink/[0.08]" aria-hidden="true" />}
        {attention && <span data-model-attention className="absolute -bottom-0.5 -end-0.5 size-1.5 rounded-full bg-warning ring-[1.5px] ring-app" />}
      </span>}
      {/* The fold's track: a grid column going from 1fr to 0fr shrinks the pill to its mark without measuring it. */}
      <span data-model-pill-rest={header ? "" : undefined} className={cn("min-w-0", header ? "grid" : "contents")}>
        <span className={header ? "flex min-w-0 items-center overflow-hidden whitespace-nowrap" : "contents"}>
          <span data-model-pill-words={header ? "" : undefined} className={cn("min-w-0 truncate", !contained && "max-w-[160px]")}>{plain ? nameBesideMark(active, name) : name}</span>
          {selection.variant !== undefined && <span data-model-pill-words={header ? "" : undefined} className={cn("shrink-0 whitespace-pre", plain && "text-ink-tertiary")}>{variantSuffix(active, selection.model, selection.variant)}</span>}
          {thinking && <span data-model-thinking className="shrink-0 whitespace-pre text-ink-tertiary">{thinking}</span>}
          <span data-model-pill-tail={header ? "" : undefined} className={header ? "flex shrink-0 items-center" : "contents"}>
            {badge}
            {usage && (!plain ? <UsageBars engine={selection.instanceId} model={selection.model} className="ms-1.5" />
              : traced && <><UsageOutline limit={traced} /><span className="sr-only">{limitLine(traced, Date.now(), ", ")}</span></>)}
            <ChevronDown size={12} strokeWidth={2} aria-hidden="true" className="ms-1 shrink-0 text-ink-tertiary group-hover:text-ink-secondary" />
          </span>
        </span>
      </span>
    </button>
  );
}
