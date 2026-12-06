import { useEffect, useRef, type RefObject } from "react";
import type { AppState, Bot, InstanceInfo, ModelSelection } from "@/state/store";
import { offeredEffortLevels, type EffortLevel } from "../../shared/wire";
import type { ModelVariantOption } from "../../shared/runtime-events";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";

/** The chat engine's variants are thinking levels with these ids; other engines name their own. */
const CHAT_ENGINE_VARIANTS: Readonly<Record<string, LocaleKey>> = {
  off: "model.effort.off", on: "model.variant.on", none: "model.effort.none", low: "model.effort.low",
  medium: "model.effort.medium", high: "model.effort.high", xhigh: "model.effort.xhigh", max: "model.effort.max",
};

export const variantLabel = (option: ModelVariantOption, driverKind?: string): string => {
  if (option.id === "default" && driverKind === "opencodeGo") return t("model.variant.openCodeDefault");
  return driverKind === "openai-compat" && Object.hasOwn(CHAT_ENGINE_VARIANTS, option.id) ? t(CHAT_ENGINE_VARIANTS[option.id]!) : option.label;
};

/** ACP variant ids are opaque; their model/session declares the available choices. */
export function variantChoices(state: Pick<AppState, "instances" | "modelVariantSessions">, selection: ModelSelection, threadId: string | undefined) {
  const instance = state.instances.find((candidate) => candidate.instanceId === selection.instanceId);
  if (!instance?.capabilities?.modelVariants) return null;
  const session = threadId === undefined ? undefined : state.modelVariantSessions[threadId];
  const reported = session?.instanceId === selection.instanceId && session.model === selection.model ? session.variants : undefined;
  const options = reported?.options ?? instance.models.options.find((option) => option.id === selection.model)?.variants ?? [];
  if (!options.length && selection.variant === undefined) return null;
  return { instance, reported, options };
}

export function withEffort(selection: ModelSelection, effort: EffortLevel | undefined): ModelSelection {
  const { effort: _effort, ...model } = selection;
  return effort ? { ...model, effort } : model;
}

export function withVariant(selection: ModelSelection, variant: string | undefined): ModelSelection {
  const { effort: _effort, variant: _variant, ...model } = selection;
  return variant !== undefined ? { ...model, variant } : model;
}

export function reasoningOptions(state: Pick<AppState, "instances" | "modelVariantSessions">, selection: ModelSelection, threadId: string | undefined) {
  const variants = variantChoices(state, selection, threadId);
  if (variants) return { kind: "variant" as const, ...variants };
  const instance = state.instances.find((candidate) => candidate.instanceId === selection.instanceId);
  const levels = instance?.capabilities?.modelVariants ? [] : offeredEffortLevels(instance, selection.model);
  return levels.length ? { kind: "effort" as const, levels } : null;
}

/** Whether the full menu shows a reasoning row (effort levels or model variants) for `next` on `instance`. */
export function offersReasoning(state: Pick<AppState, "instances" | "modelVariantSessions">, instance: InstanceInfo, next: ModelSelection, threadId: string | undefined): boolean {
  return instance.capabilities?.modelVariants
    ? Boolean(variantChoices(state, next, threadId))
    : Boolean(offeredEffortLevels(instance, next.model).length);
}

/**
 * While a bot works its menu stays locked, unless it offers a reasoning row: the reasoning level is the one change
 * allowed mid-turn, and it applies from the next turn.
 */
export function lockedWhileBusy(state: Pick<AppState, "instances" | "modelVariantSessions">, bot: Pick<Bot, "busy" | "modelSelection" | "threadId">, contained: boolean | undefined, threadId: string | undefined): boolean {
  if (!bot.busy) return false;
  const instance = contained ? undefined : state.instances.find((candidate) => candidate.instanceId === bot.modelSelection.instanceId);
  return !(instance && offersReasoning(state, instance, bot.modelSelection, threadId ?? bot.threadId));
}

/**
 * Applying a pick, or clearing the search after one, can redraw or remove the focused row and drop focus out of
 * the open menu. Call the returned function after either: focus comes back (to the thinking level when there is
 * one) so Escape and the arrow keys keep working.
 */
export function useRefocusAfterPick(menuRef: RefObject<HTMLElement | null>, open: boolean, selection: ModelSelection, query: string): () => void {
  const pending = useRef(false);
  useEffect(() => {
    if (!pending.current) return;
    pending.current = false;
    const menu = menuRef.current;
    if (!open || !menu || menu.contains(document.activeElement)) return;
    (menu.querySelector<HTMLElement>(':not([hidden]) > [data-simple-effort] [tabindex="0"]') ?? menu).focus({ preventScroll: true });
  }, [selection, query, open, menuRef]);
  return () => { pending.current = true; };
}
