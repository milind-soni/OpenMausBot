import { GlmServer, GLM_SETUP_ID } from "./GlmServer";
import { modelLabel, modelProvider } from "@/lib/model-label";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, KeyRound, Loader2, RefreshCw } from "lucide-react";
import { currentTaskBot, type Bot, type InstanceInfo, type ModelSelection } from "@/state/store"; import { sameFields, sameIds, useStoreActions, useStoreDispatch, useStoreSelector } from "@/state/store-select"; import type { ChatAlone } from "@/lib/chat-alone";
import { offeredEffortLevels, type EffortLevel } from "../../shared/wire";
import { customSignInEngine } from "../../shared/engine-sign-in";
import { filterCustomModels, partitionCustomModels } from "@/lib/custom-models";
import { favoritesFirst, splitFavorites, suggestedWithFavorites, useFavoriteModels } from "@/lib/favorite-models";
import { pickerModelGroups, useHiddenModels } from "@/lib/hidden-models";
import { configuredModelInstances, engineDisplayName, hidesSignInForOwn, isClaudeAccount, isCustomOnly, isGlmInstance, modelsAwaitEngine, pickerModelInstances, SIGN_IN_FAMILY_LABEL, signInFamily, usedInstanceIds, warnedInstanceIds } from "@/lib/engine-rail";
import { isPickerPaneBlocked, modelName, selectionBlockReason, simpleModelMenu, variantSuffix, type ModelOption } from "@/lib/simple-model-menu";
import { modelSelectionForPick, takesTypedModels, withTypedModels } from "@/lib/model-choices";
export { modelSelectionForPick } from "@/lib/model-choices";
import { pickerPlacement, type PickerPlacement } from "@/lib/picker-placement";
import type { Typeahead } from "@/lib/menu-keys";
import { usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { InstanceProviderMark } from "./ProviderIcons";
import { ELEVATED_FLOAT, ELEVATED_HOVER } from "./elevated";
import { ApiKeyHint, EngineSetup, EngineUpdateNotice, InstanceAccountNotes, engineSetupIntent, needsCli, openKeysFor } from "./EngineSetup";
import { offersLocalModels, probeLocalModels } from "./local-model-probe";
import { ConfirmDialog } from "./ConfirmDialog";
import { ChatGptPlanStatus } from "./ChatGptPlanStatus";
import { approvalModeFor, modelSwitchNeedsAsk } from "../../shared/approval-mode";
import { cn } from "@/lib/cn";
import { useMenuMotion } from "./MenuMotion";
import { returnMenuFocus, useMenuPress } from "./menu-press";
import { SimpleModelMenu, type SimplePage, type SimpleThinking } from "./SimpleModelMenu";
import { HiddenModelRows } from "./HiddenModelRows";
import { apiKeysLabel, ClaudeAccountSelect, engineStatus, FollowBotModelRow, ModelEngineRail, ModelRow, ModelSearch } from "./ModelPickerFull";
import { MENU_LABEL, MENU_LINE, MENU_ROW, MENU_SEPARATOR, MENU_TRAILING } from "./menu-recipe";
import { modelMenuKey, modelMenuPointerMove } from "./model-menu-keys";
import { lockedWhileBusy, offersReasoning, useRefocusAfterPick, variantChoices, variantLabel, variantPills } from "./model-picker-reasoning";
import { BusyModelMenu } from "./ModelPickerBusyMenu";
import { useAdvancedMode } from "@/lib/interface-mode";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { t } from "@/lib/i18n";
import { COMPACT_SQUARE } from "@/lib/compact-chip";
import { useAiSwitch } from "@/lib/ai-switch";
import { usePickerPane } from "@/lib/model-picker-pane";
import { SimpleModelTrigger } from "./ModelPickerTrigger";
import { USAGE_WARN_WIDENS, UsageBars, UsageMenuRows } from "./EngineUsage";
import { Select } from "./Select";

const COMPACT_MODEL_COUNT = 5;

export function effortLabel(level: EffortLevel): string {
  return t(`model.effort.${level}` as Parameters<typeof t>[0]);
}

/**
 * Default (undefined) sends nothing and lets the engine decide; `none` is a level the engine is told to use. Only pi
 * offers both.
 */
export function EffortRow({
  bot,
  threadId,
  className,
  label,
  compact = false,
  allowPersistent = true,
}: {
  bot: Bot;
  threadId?: string;
  className?: string;
  label?: ReactNode;
  compact?: boolean;
  allowPersistent?: boolean;
}) {
  const state = useStoreSelector((s) => ({ instances: s.instances }), sameFields), dispatch = useStoreDispatch();
  const selection = bot.modelSelection;
  const instance = state.instances.find((candidate) => candidate.instanceId === selection.instanceId);
  if (instance?.capabilities?.modelVariants) {
    return <ModelVariantRow bot={bot} threadId={threadId} className={className} label={label} compact={compact} quiet={compact} />;
  }
  const levels = offeredEffortLevels(instance, selection.model).filter(level => allowPersistent || level !== "persistent");
  if (!levels?.length) return null;

  if (compact) return (
    <label className={cn("flex items-center justify-between gap-3", className)}>
      {label}
      <Select size="sm" variant="quiet" className="max-w-[65%]" aria-label={t("model.effort.label")} value={selection.effort ?? ""}
        onChange={(event) => dispatch({ type: "setModel", botId: bot.id, threadId,
          selection: { ...selection, effort: levels.find((level) => level === event.target.value) } })}>
        <option value="">{t("model.effort.default")}</option>
        {levels.map((level) => <option key={level} value={level}>{effortLabel(level)}</option>)}
      </Select>
    </label>
  );

  return (
    <div className={className}>
      {label}
      <div className="mt-2 flex flex-wrap gap-1" role="group" aria-label={t("model.effort.label")}>
        {[undefined, ...levels].map((level) => (
          <button
            key={level ?? "default"}
            type="button"
            aria-pressed={selection.effort === level}
            title={
              level === undefined
                ? t("model.effort.noLevel")
                : t("model.effort.ask", { level: effortLabel(level) })
            }
            onClick={() => dispatch({ type: "setModel", botId: bot.id, threadId, selection: { ...selection, effort: level } })}
            className={cn(
              "rounded-full border px-2.5 py-1 text-[12px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70",
              selection.effort === level
                ? "border-accent/60 bg-control text-ink"
                : "border-hairline/40 text-ink-secondary hover:bg-control/60 hover:text-ink",
            )}
          >
            {level === undefined ? t("model.effort.default") : effortLabel(level)}
          </button>
        ))}
      </div>
    </div>
  );
}

export function ModelVariantRow({ bot, threadId, className, label, compact = false, wide = false, quiet = false }: {
  bot: Bot;
  threadId?: string;
  className?: string;
  label?: ReactNode;
  compact?: boolean;
  wide?: boolean;
  quiet?: boolean;
}) {
  const state = useStoreSelector((s) => ({ instances: s.instances, modelVariantSessions: s.modelVariantSessions }), sameFields), dispatch = useStoreDispatch();
  const selection = bot.modelSelection;
  const choices = variantChoices(state, selection, threadId ?? bot.threadId);
  if (!choices) return null;
  const { instance, reported, options } = choices;
  const missing = selection.variant !== undefined && !options.some((option) => option.id === selection.variant);
  const unavailable = missing && reported !== undefined;
  const current = reported?.currentValue;
  const choose = (variant?: string) => {
    const { effort: _effort, variant: _variant, ...model } = selection;
    dispatch({ type: "setModel", botId: bot.id, threadId, selection: { ...model, ...(variant !== undefined ? { variant } : {}) } });
  };
  if (compact) return (
    <div className={className}>
      <label className="flex items-center justify-between gap-3">
        {label}
        <Select size="sm" variant={quiet ? "quiet" : "field"} aria-label={t("model.variant.label")} className={wide ? "flex-1" : "max-w-[65%]"}
          value={selection.variant === undefined ? "unset" : missing ? "missing" : String(options.findIndex((option) => option.id === selection.variant))}
          onChange={(event) => choose(options[Number(event.target.value)]?.id)}>
          <option value="unset">{t("model.variant.session")}</option>
          {missing && <option value="missing" disabled>{selection.variant} ({unavailable ? t("model.variant.unavailable") : t("model.variant.unverified")})</option>}
          {options.map((option, index) => <option key={option.id} value={String(index)}>{variantLabel(option, instance.driverKind)}</option>)}
        </Select>
      </label>
      {missing && <p className={cn("mt-1 text-ink-secondary", quiet ? "text-[12px] leading-4 text-ink-tertiary" : "text-[11px]")}>{unavailable ? t("model.variant.unavailableHelp") : t("model.variant.unverifiedHelp")}</p>}
    </div>
  );
  return (
    <div className={className}>
      {label}
      {(selection.variant === undefined || missing) && (
        <p className="mt-2 text-[12px] text-ink-secondary">
          {unavailable ? t("model.variant.unavailableChoice", { variant: selection.variant ?? "" })
            : missing ? t("model.variant.unverifiedChoice", { variant: selection.variant ?? "" }) : t("model.variant.none")}
          {current !== undefined && ` ${t("model.variant.sessionValue", { variant: variantLabel(options.find((option) => option.id === current) ?? { id: current, label: current }, instance.driverKind) })}`}
        </p>
      )}
      {selection.variant !== undefined && (
        <button type="button" onClick={() => choose()}
          title={t("model.variant.clearHint")}
          className="mt-2 block text-[12px] text-ink-secondary underline underline-offset-2 hover:text-ink">
          {t("model.variant.clear")}
        </button>
      )}
      {options.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1" role="group" aria-label={t("model.variant.label")}>
          {options.map((option) => (
            <button
              key={option.id}
              type="button"
              aria-pressed={selection.variant === option.id}
              title={t("model.variant.use", { variant: variantLabel(option, instance.driverKind) })}
              onClick={() => choose(option.id)}
              className={cn(
                "rounded-full border px-2.5 py-1 text-[12px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70",
                selection.variant === option.id ? "border-accent/60 bg-control text-ink" : "border-hairline/40 text-ink-secondary hover:bg-control/60 hover:text-ink",
              )}
            >
              {variantLabel(option, instance.driverKind)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const POPOVER_WIDTH = 420;
const POPOVER_HEIGHT = 480;
export const SIMPLE_POPOVER_WIDTH = 324;
const MENU_ITSELF = ":scope";

export function ModelPicker({
  bot: shown,
  threadId,
  className,
  contained = false,
  label,
  size = "md", quiet = false, folded = false, setsBotModel = false, plain = false,
}: {
  bot: Bot;
  threadId?: string;
  className?: string;
  contained?: boolean;
  label?: ReactNode;
  size?: "sm" | "md"; quiet?: boolean; /** The header's pill folds to its mark while a side panel narrows the chat. */ folded?: boolean; /** Simple mode's desktop header shows the model as words, with no pill. */ plain?: boolean;
  /** A pick is the bot's own model (rooms and new threads run on it), even when `threadId` names the conversation it also moves. */ setsBotModel?: boolean;
}) {
  const { dispatch: storeDispatch, refreshInstances, refreshModels: refreshInstanceModels } = useStoreActions(), state = useStoreSelector((s) => ({ instances: s.instances, modelVariantSessions: s.modelVariantSessions, profile: s.bots.find((candidate) => candidate.id === shown.id) }), sameFields);
  const usedInstances = useStoreSelector(usedInstanceIds, sameIds), warnedInstances = useStoreSelector(warnedInstanceIds, sameIds);
  const [open, setOpen] = useState(false);
  const { bot, dispatch } = useAiSwitch({ bot: shown, threadId, contained, dispatch: storeDispatch, setOpen: (next) => (next ? openMenu() : setOpen(false)) });
  const locked = lockedWhileBusy(state, bot, contained, threadId);
  const motion = useMenuMotion(open && !locked);
  const [railId, setRailId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [loadingInstances, setLoadingInstances] = useState(false);
  const [refreshingId, setRefreshingId] = useState<string | null>(null);
  const [probing, setProbing] = useState<ReadonlySet<string>>(() => new Set());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const advanced = useAdvancedMode();
  const starred = useFavoriteModels(); const hidden = useHiddenModels();
  const ownerOrAdmin = useOwnerOrAdmin();
  // Only an owner or admin may change the bot's own model; anyone else's pick stays the conversation's, as the server allows.
  const setsDefault = setsBotModel && ownerOrAdmin === true;
  const [fullView, setFullView] = useState(false);
  const [page, setPage] = useState<SimplePage>("main");
  const [pendingSwitch, setPendingSwitch] = useState<{ botId: string; threadId: string;
    selection: ModelSelection; updateBotDefault: boolean; name: string; orChatAlone?: ChatAlone } | null>(null);
  const [placement, setPlacement] = useState<PickerPlacement | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const refreshingRef = useRef(false);
  const lastClaudeIdRef = useRef<string | null>(null);
  const lastOpenaiIdRef = useRef<string | null>(null);
  const focusOnPlace = useRef<string | null>(null);
  const typed = useRef<Typeahead | null>(null);
  const menuId = useId();
  const inside = useRef({ contains: (target: unknown) => [rootRef.current, menuRef.current].some((node) => node?.contains(target as Node)) });

  const floating = typeof document !== "undefined";
  const simpleView = !advanced && !fullView;
  const popoverWidth = simpleView ? SIMPLE_POPOVER_WIDTH : POPOVER_WIDTH;
  useLayoutEffect(() => {
    if (!open) return;
    const place = (event?: Event) => {
      if (event?.type === "scroll" && event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      const anchor = triggerRef.current?.getBoundingClientRect();
      const menu = menuRef.current;
      if (!anchor || !menu) return;
      const viewport = { width: window.innerWidth, height: window.innerHeight };
      setPlacement((locked) => pickerPlacement(anchor, { width: popoverWidth, height: advanced ? POPOVER_HEIGHT : menu.offsetHeight }, viewport, locked ?? undefined,
        simpleView ? undefined : POPOVER_HEIGHT));
    };
    const settled = (event: Event) => {
      if (event.target instanceof Node && triggerRef.current && event.target.contains(triggerRef.current)) place();
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    window.addEventListener("animationend", settled, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("animationend", settled, true);
    };
  }, [open, popoverWidth, simpleView]);

  useEffect(() => {
    if (!open || !placement || focusOnPlace.current === null) return;
    const menu = menuRef.current;
    const wanted = focusOnPlace.current;
    focusOnPlace.current = null;
    const find = (selector: string) => (selector ? menu?.querySelector<HTMLElement>(selector) : null);
    const target = wanted === MENU_ITSELF ? menu
      : find(wanted) ?? find("[data-menu-search]") ?? find("[data-current-model]:not(:disabled)") ?? find("[data-menu-row]:not(:disabled)") ?? menu;
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: "nearest" });
  }, [open, placement, page]);

  const selection = bot.modelSelection;
  const refocusAfterPick = useRefocusAfterPick(menuRef, open, selection, query);
  const instances = withTypedModels(state.instances, selection, query);
  const active = instances.find((instance) => instance.instanceId === selection.instanceId);
  const remote = window.ogb?.remoteClient?.active === true;
  const pickerInstances = configuredModelInstances(instances, selection.instanceId);
  // A paired client leaves provider settings on the host, so here the picker must keep every signed-out provider reachable.
  const simpleInstances = remote ? pickerInstances : pickerModelInstances(instances, selection.instanceId, usedInstances);
  const hiddenSignedOut = pickerInstances.length - simpleInstances.length;
  const hiddenSignInForOwn = remote ? new Set<string>() : new Set(simpleInstances
    .filter((instance) => hidesSignInForOwn(instance, selection.instanceId, usedInstances))
    .map((instance) => instance.instanceId));
  const selectedVariantLabel = selection.variant === undefined ? undefined : variantLabel(
    active?.models.options.find((option) => option.id === selection.model)?.variants?.find((option) => option.id === selection.variant)
      ?? { id: selection.variant, label: selection.variant },
    active?.driverKind,
  );
  const claudeAccounts = pickerInstances.filter(isClaudeAccount);
  const openaiAccounts = pickerInstances.filter((instance) => signInFamily(instance) === "openai");
  const openaiRailInstance = openaiAccounts.find((instance) => instance.instanceId === lastOpenaiIdRef.current)
    ?? openaiAccounts.find((instance) => instance.instanceId === selection.instanceId) ?? openaiAccounts[0];
  const multipleClaudeAccounts = state.instances.filter(isClaudeAccount).length > 1;
  const showActiveAccount = (multipleClaudeAccounts && isClaudeAccount(active)) || Boolean(active?.snapshot.chatgptPlan) || (active?.driverKind === "codex" && /^chatgpt(?:-|$)/.test(active.instanceId));
  const claudeRailInstance = claudeAccounts.find((instance) => instance.instanceId === lastClaudeIdRef.current)
    ?? claudeAccounts.find((instance) => instance.instanceId === selection.instanceId) ?? claudeAccounts[0];
  const glmSetup = railId === GLM_SETUP_ID;
  const railInstance = glmSetup ? undefined : pickerInstances.find((instance) => instance.instanceId === (railId ?? selection.instanceId)) ?? pickerInstances[0];
  const displayedInstanceId = railInstance?.instanceId;
  // A plan account discovers its allowed models only after sign-in: an empty catalog must still lead to cloud sign-in,
  // never local models.
  const hasOfficialModels = Boolean(isGlmInstance(railInstance) || railInstance?.snapshot.chatgptPlan || railInstance?.models.options.some((option) => !option.custom));
  const customOnly = isCustomOnly(railInstance);
  const { pane, setPane, loading: loadingList } = usePickerPane({ instanceId: displayedInstanceId, railId, hasOfficialModels, customOnly: customOnly && !hasOfficialModels,
    reading: open && (loadingInstances || refreshingId !== null),
    selectedIsCustom: Boolean(railInstance?.models.options.some((option) => option.id === selection.model && option.custom)) }, () => resetList());

  const refreshLocalInstances = useCallback(() => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setLoadingInstances(true);
    void refreshInstances({ cached: true })
      .catch(() => {})
      .finally(() => {
        refreshingRef.current = false;
        setLoadingInstances(false);
      });
  }, [refreshInstances]);

  const refreshModels = (instanceId: string | undefined, discover = false) => {
    if (refreshingRef.current || !instanceId) return;
    refreshingRef.current = true;
    setRefreshingId(instanceId);
    void refreshInstances()
      .then(() => discover ? refreshInstanceModels(instanceId, true) : refreshInstanceModels(instanceId))
      .catch((error) => {
        if (discover) storeDispatch({ type: "error", message: error instanceof Error ? error.message : String(error) });
      })
      .finally(() => {
        refreshingRef.current = false;
        setRefreshingId(null);
      });
  };

  // An engine with no models listed yet, or only a list it never confirmed, is asked for them, then they are shown.
  useEffect(() => {
    if (open) ((hasOfficialModels || customOnly) && !modelsAwaitEngine(railInstance) ? refreshLocalInstances : () => refreshModels(displayedInstanceId))();
  }, [open, refreshLocalInstances]);

  useEffect(() => {
    if (bot.busy) setOpen(false);
  }, [bot.busy]);

  usePopoverDismiss(open, inside, () => setOpen(false));

  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) returnMenuFocus(triggerRef.current, press.last.current, null, { preventScroll: true });
  };
  // The mouse opens the picker on the press; a tap, Enter and Space on the click (menu-press.ts).
  const press = useMenuPress(() => (open ? close(false) : openMenu()), { focusesMenu: true, open });

  const resetList = () => {
    setQuery("");
    setShowAll(false);
  };

  const openFor = (instance: InstanceInfo | undefined) => {
    const official = instance?.models.options.filter((option) => !option.custom) ?? [];
    const selectedIsCustom = instance?.models.options.some(
      (option) => option.id === selection.model && option.custom,
    );
    setPane(selectedIsCustom || (official.length === 0 && !instance?.snapshot.chatgptPlan && !isGlmInstance(instance)) ? "custom" : "main");
    resetList();
  };

  const lookForLocal = (instance: InstanceInfo) => {
    if (needsCli(instance) || instance.policy || probing.has(instance.instanceId)) return;
    setProbing((current) => new Set(current).add(instance.instanceId));
    void probeLocalModels(instance.instanceId, refreshInstanceModels).then(() => setProbing((current) => {
      const next = new Set(current);
      next.delete(instance.instanceId);
      return next;
    }));
  };
  const lookForLocalIn = (instance: InstanceInfo) => {
    if (offersLocalModels(instance, instance.models.options.filter((option) => option.custom).length)) lookForLocal(instance);
  };

  const openLocalModels = (instance: InstanceInfo) => {
    setPane("custom");
    resetList();
    lookForLocal(instance);
  };

  const openApiKeys = () => {
    close(false);
    dispatch(openKeysFor(railInstance));
  };
  const openEngines = () => {
    close(false);
    dispatch({ type: "toggleAppSettings", open: true, section: "engines" });
  };

  const selectRail = (instance: InstanceInfo) => {
    if (isClaudeAccount(instance)) lastClaudeIdRef.current = instance.instanceId;
    if (signInFamily(instance) === "openai") lastOpenaiIdRef.current = instance.instanceId;
    setRailId(instance.instanceId);
    const official = instance.models.options.filter((option) => !option.custom);
    setPane(official.length === 0 && !instance.snapshot.chatgptPlan && !isGlmInstance(instance) ? "custom" : "main");
    resetList();
  };

  const openMenu = () => {
    if (locked) return;
    if (active && isClaudeAccount(active)) lastClaudeIdRef.current = active.instanceId;
    if (active && signInFamily(active) === "openai") lastOpenaiIdRef.current = active.instanceId;
    const initial = pickerInstances.find((instance) => instance.instanceId === selection.instanceId) ?? pickerInstances[0];
    setRailId(initial?.instanceId ?? null);
    setFullView(false);
    setPage("main");
    setExpanded(new Set());
    setPlacement(null);
    openFor(initial);
    focusOnPlace.current = "";
    setOpen(true);
  };

  const openFull = (instance: InstanceInfo, keyboard: boolean) => {
    selectRail(instance);
    focusOnPlace.current = keyboard ? "[data-model-back]" : MENU_ITSELF;
    setFullView(true);
  };
  const backToList = (keyboard: boolean) => {
    const id = railInstance?.instanceId.replace(/["\\]/g, "\\$&");
    focusOnPlace.current = keyboard && railInstance ? `[data-simple-ai="${id}"], [data-simple-provider="${id}"] [data-menu-row]` : MENU_ITSELF;
    resetList();
    setFullView(false);
  };
  const goPage = (next: SimplePage, keyboard = press.last.current === "keyboard") => {
    focusOnPlace.current = next === "model" ? "" : !keyboard ? MENU_ITSELF : next === "ai" ? '[data-simple-ai][aria-pressed="true"]' : `[data-simple-go="${page}"]`;
    setQuery(""); setPage(next);
  };

  const profile = (state.profile?.id === bot.id ? state.profile : undefined) ?? bot;
  const follows = threadId ? profile.tasks?.find((task) => task.threadId === threadId)?.followsBotModel : undefined;
  const botModelInstance = state.instances.find((instance) => instance.instanceId === profile.modelSelection.instanceId);
  const botModelName = botModelInstance ? `${engineDisplayName(botModelInstance)} · ${modelLabel(botModelInstance, profile.modelSelection.model)}${variantSuffix(botModelInstance, profile.modelSelection.model, profile.modelSelection.variant)}` : profile.modelSelection.model;
  const botModelBlockReason = selectionBlockReason(botModelInstance, profile.modelSelection.model);
  const botModelBlocked = botModelBlockReason !== undefined;

  const pickBotModel = () => {
    if (bot.busy || (follows === false && botModelBlocked)) return;
    if (follows !== false) {
      close(true);
      return;
    }
    const target = currentTaskBot(profile, threadId ?? bot.threadId);
    if (modelSwitchNeedsAsk(approvalModeFor(target),
      state.instances.find((candidate) => candidate.instanceId === target.modelSelection.instanceId)?.driverKind,
      botModelInstance?.driverKind)) {
      close(false);
      setPendingSwitch({ botId: bot.id, threadId: threadId ?? bot.threadId, selection: profile.modelSelection, updateBotDefault: false, name: botModelName });
      return;
    }
    close(true);
    dispatch({ type: "setModel", botId: bot.id, threadId: threadId ?? bot.threadId, updateBotDefault: false, selection: profile.modelSelection });
  };

  const updateBotDefault = threadId ? setsDefault : ownerOrAdmin !== false;
  const pick = (instance: InstanceInfo, model: string) => {
    if (bot.busy || selectionBlockReason(instance, model)) return;
    const nextSelection = modelSelectionForPick(selection, instance, model);
    const targets = [currentTaskBot(profile, threadId ?? bot.threadId), ...(updateBotDefault ? [profile] : [])];
    const needsAsk = targets.map((target) => modelSwitchNeedsAsk(approvalModeFor(target),
      state.instances.find((candidate) => candidate.instanceId === target.modelSelection.instanceId)?.driverKind,
      instance.driverKind));
    // Under Switch AI the chat switches alone if the bot's model is refused, and drops to Ask only if its own switch needs it.
    const orChatAlone = threadId && setsDefault ? { ask: needsAsk[0]!, name: bot.name } : undefined;
    if (needsAsk.some(Boolean)) {
      setPendingSwitch({ botId: bot.id, threadId: threadId ?? bot.threadId,
        selection: nextSelection, updateBotDefault, name: modelLabel(instance, model), orChatAlone });
      close(false);
      return;
    }
    dispatch({ type: "setModel", botId: bot.id, threadId: threadId ?? bot.threadId, updateBotDefault, selection: nextSelection, ...(orChatAlone ? { orChatAlone } : {}) });
    // A model with reasoning levels keeps the menu open, so its level can be set next without opening it again.
    if (contained || !offersReasoning(state, instance, nextSelection, threadId ?? bot.threadId)) close(true);
    else refocusAfterPick();
  };

  const resetVariant = contained && selection.variant !== undefined ? () => {
    const { variant: _variant, ...nextSelection } = selection;
    dispatch({ type: "setModel", botId: bot.id, threadId: threadId ?? bot.threadId, updateBotDefault, selection: nextSelection });
    close(true);
  } : undefined;

  const { modelInstanceId, official, custom, hiddenOfficial, hiddenCustom } = pickerModelGroups(railInstance, hidden, selection);
  const currentModel = selection.instanceId === railInstance?.instanceId
    ? official.find((option) => option.id === selection.model)?.id : undefined;
  const filteredOfficial = filterCustomModels(official, query);
  const compactOfficial = railInstance
    ? suggestedWithFavorites(official, modelInstanceId, railInstance.models.default, currentModel, COMPACT_MODEL_COUNT, starred)
    : [];
  const shownOfficial = query
    ? favoritesFirst(filteredOfficial, modelInstanceId, starred)
    : showAll ? favoritesFirst(official, modelInstanceId, starred) : compactOfficial;
  const filteredCustom = filterCustomModels(custom, query);
  const filteredHiddenCustom = filterCustomModels(hiddenCustom, query);
  const { favorites: customFavorites, rest: customUnstarred } = splitFavorites(filteredCustom, modelInstanceId, starred);
  const { pinned, rest } = partitionCustomModels(customUnstarred);
  const blocked = isPickerPaneBlocked(railInstance, pane);
  const providerCatalog = railInstance && customSignInEngine(railInstance);
  const customHint = providerCatalog ? (threadId ? "model.chooseThreadHint" : "model.chooseHint") : "model.localHint";
  const canOpenCustom = Boolean(railInstance && !needsCli(railInstance));
  const canReturnToOfficial = official.length > 0;
  const lookingForLocal = Boolean(railInstance && probing.has(railInstance.instanceId));
  const lookingForLocalStatus = (
    <div role="status" className={cn(MENU_LINE, "justify-center text-ink-tertiary")}>
      <Loader2 size={14} className="shrink-0 animate-spin" aria-hidden="true" />
      {providerCatalog ? t("model.loadingModels", { name: engineDisplayName(railInstance) }) : t("model.lookingLocal")}
    </div>
  );
  const canSetUpGlm = advanced && !remote && ownerOrAdmin === true && !state.instances.some(isGlmInstance) && (state.instances.length === 0 || state.instances.some((instance) => !instance.readOnly));
  const setUpGlm = () => { setRailId(GLM_SETUP_ID); setFullView(true); };
  const levels = offeredEffortLevels(active, selection.model);
  const writeEffort = (effort: EffortLevel | undefined) => {
    const { effort: _effort, ...model } = selection;
    dispatch({ type: "setModel", botId: bot.id, threadId, selection: effort ? { ...model, effort } : model });
  };
  const pills = variantPills(state, selection, threadId ?? bot.threadId);
  const writeVariant = (variant: string | undefined) => {
    const { effort: _effort, variant: _variant, ...model } = shown.modelSelection;
    // As ModelVariantRow writes it: the shown bot's selection, to the picker's thread.
    storeDispatch({ type: "setModel", botId: shown.id, threadId, selection: { ...model, ...(variant !== undefined ? { variant } : {}) } });
  };
  const thinking: SimpleThinking | null = contained ? null
    : pills ? { ...pills, onPick: writeVariant, onReset: () => writeVariant(undefined) }
    : levels.length > 0 && !shown.busy ? { levels, current: selection.effort, onPick: writeEffort, onReset: () => writeEffort(undefined) }
    : null;

  const botModelSelection = follows !== undefined && profile.modelSelection.instanceId === railInstance?.instanceId
    ? profile.modelSelection : undefined;
  const renderRow = (option: ModelOption) => (
    <ModelRow
      key={option.id}
      option={option}
      current={selection.instanceId === railInstance?.instanceId && option.id === selection.model}
      defaultId={railInstance?.models.default ?? ""}
      botModel={botModelSelection ? option.id === botModelSelection.model : false}
      instanceId={railInstance?.instanceId}
      onPick={() => railInstance && pick(railInstance, option.id)}
    />
  );

  const onMenuKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.defaultPrevented || !(event.target instanceof HTMLElement)) return;
    if (event.key !== "Escape") {
      press.last.current = "keyboard";
      return modelMenuKey(event, { query, typed, close: () => close(true) });
    }
    event.preventDefault();
    event.stopPropagation();
    if (query) {
      setQuery("");
      refocusAfterPick();
    } else if (!simpleView && pane === "custom" && canReturnToOfficial) setPane("main");
    else if (fullView && !advanced) backToList(true);
    else if (simpleView && page !== "main") goPage("main", true);
    else close(true);
  };

  const attention = selectionBlockReason(active, selection.model);
  const summary = active
    ? `${engineDisplayName(active)} · ${modelLabel(active, selection.model)}${
        modelProvider(active, selection.model) ? ` · ${modelProvider(active, selection.model)}` : ""
      }${selectedVariantLabel ? ` · ${selectedVariantLabel}` : selection.effort
        ? ` · ${t(advanced ? "model.effort.summary" : "model.simple.thinkingSummary", { level: effortLabel(selection.effort) })}` : ""}`
    : selection.model;
  const followLine = follows === true ? `\n${t("model.followsBot", { name: profile.name })}` : follows === false ? `\n${t("model.ownModel")}` : "";
  const attentionLine = !advanced && attention ? `\n${attention}` : "";
  const busyLine = bot.busy ? `\n${t(threadId ? "model.threadBusy" : "model.busy")}` : "";

  const triggerProps = {
    ref: triggerRef,
    "data-tour": "model",
    type: "button" as const,
    disabled: locked,
    ...press.triggerProps,
    onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (event.key === "Escape" && open) {
        event.preventDefault();
        event.stopPropagation();
        close(true);
      } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && !open) {
        event.preventDefault();
        press.last.current = "keyboard";
        openMenu();
      }
    },
    "aria-expanded": open && !locked,
    "aria-haspopup": "dialog" as const,
    "aria-controls": open ? menuId : undefined,
    title: `${summary}${followLine}${attentionLine}${busyLine}`,
  };

  const trigger = advanced ? (
    <button
      {...triggerProps}
      className={cn(
        cn("group flex min-w-0 max-w-full items-center gap-1.5 rounded-full ps-2 pe-2.5 text-[13px] text-ink disabled:cursor-not-allowed", contained ? "min-h-9 bg-ink/[0.06] py-1.5 touch:min-h-10" : quiet ? "h-8 touch:h-10" : "h-9"),
        contained || quiet
          ? "hover:bg-ink/[0.06] aria-expanded:bg-ink/[0.08] disabled:opacity-50 disabled:hover:bg-transparent"
          : cn(ELEVATED_FLOAT, ELEVATED_HOVER, "disabled:text-ink-tertiary disabled:hover:bg-composer"),
        !contained && active && !showActiveAccount && cn(COMPACT_SQUARE, USAGE_WARN_WIDENS),
      )}
    >
      {active && (contained
        ? <InstanceProviderMark instance={active} size={14} subtle />
        : <span className="flex shrink-0 group-disabled:opacity-50"><InstanceProviderMark instance={active} size={14} subtle /></span>)}
      {!contained && active && showActiveAccount && (
        <span data-model-account-compact className="hidden max-w-20 truncate @max-4xl/chathead:inline">{engineDisplayName(active)}</span>
      )}
      <span className={cn("flex min-w-0 items-center gap-1", !contained && active && "@max-4xl/chathead:hidden")}>
        <span className={contained ? "min-w-0 text-start [overflow-wrap:anywhere]" : "max-w-[160px] truncate"}>
          {active && showActiveAccount && (
            <span data-model-account className="text-ink-secondary">{engineDisplayName(active)} · </span>
          )}
          {modelLabel(active, selection.model)}
          {active && modelProvider(active, selection.model) && (
            <span className="text-ink-secondary"> · {modelProvider(active, selection.model)}</span>
          )}
        </span>
        {selectedVariantLabel !== undefined ? (
          <span data-model-variant className="max-w-[120px] truncate text-ink-secondary">· {selectedVariantLabel}</span>
        ) : selection.effort && (
          <span data-model-effort className="min-w-0 truncate text-ink-secondary">
            · {effortLabel(selection.effort)}
          </span>
        )}
      </span>
      <UsageBars engine={selection.instanceId} model={selection.model} compact={!contained} />
      <ChevronDown
        size={12}
        className={cn(
          "text-ink-tertiary transition-transform",
          open && "rotate-180",
          !contained && active && "@max-4xl/chathead:hidden",
        )}
      />
    </button>
  ) : <SimpleModelTrigger {...triggerProps} active={active} selection={selection} attention={attention} contained={contained} size={size} folded={folded} plain={plain} summary={summary} />;

  const simpleMenu = simpleView ? simpleModelMenu({
    instances,
    listed: simpleInstances,
    selection,
    bot: { name: profile.name, selection: profile.modelSelection, follows },
    query,
    expanded,
    probing, loading: loadingInstances, refreshing: refreshingId,
    paged: true, hiddenSignedOut, hiddenSignInForOwn, hidden,
  }) : null;

  const fullPane = (
    <>
      {fullView && !advanced && (
        <div className="shrink-0 border-b-[0.5px] border-ink/10 p-1.5">
          <button type="button" data-menu-row data-model-back onClick={(event) => backToList(event.detail === 0)} className={cn(MENU_ROW, "text-ink-secondary hover:text-ink")}>
            <ChevronLeft size={16} className="shrink-0 rtl:-scale-x-100" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{t("model.simple.back")}</span>
          </button>
        </div>
      )}
      {follows !== undefined && (
        <FollowBotModelRow name={profile.name} model={botModelName} follows={follows} resetsNewThreads={ownerOrAdmin === true} disabled={!follows && botModelBlocked} disabledReason={!follows ? botModelBlockReason : undefined} onPick={pickBotModel} />
      )}
      <div className="flex min-h-0 min-w-0 flex-1">
        {(pickerInstances.length > 0 || canSetUpGlm) && <ModelEngineRail instances={pickerInstances} used={new Set([...warnedInstances, selection.instanceId])} selectedInstance={railInstance} claudeInstance={claudeRailInstance} openaiInstance={openaiRailInstance} onSelect={selectRail}
          onAddApiKeys={remote ? undefined : openApiKeys} glmSetup={glmSetup} onSetUpGlm={canSetUpGlm ? setUpGlm : undefined} />}

        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
          {glmSetup && canSetUpGlm ? <GlmServer onAdded={(id) => { setRailId(id); setPane("main"); resetList(); }} /> : railInstance ? (
            <>
              <div className="shrink-0 px-3.5 pb-2 pt-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="truncate text-[14px] font-semibold leading-5 text-ink">{signInFamily(railInstance) ? SIGN_IN_FAMILY_LABEL[signInFamily(railInstance)!] : engineDisplayName(railInstance)}</div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      data-model-refresh
                      disabled={loadingInstances || refreshingId !== null}
                      onClick={() => refreshModels(railInstance.instanceId, Boolean(railInstance.claudeEndpoint))}
                      aria-label={
                        loadingInstances || refreshingId !== null
                          ? t("model.refreshing", { name: engineDisplayName(railInstance) })
                          : t("model.refresh", { name: engineDisplayName(railInstance) })
                      }
                      title={t("model.refreshTitle")}
                      className="flex size-7 items-center justify-center rounded-full text-ink-tertiary hover:bg-ink/[0.06] hover:text-ink disabled:cursor-wait"
                    >
                      {loadingInstances || refreshingId !== null ? (
                        <Loader2 size={14} className="animate-spin" aria-hidden="true" />
                      ) : (
                        <RefreshCw size={14} aria-hidden="true" />
                      )}
                    </button>
                    <span
                      className={cn(
                        "flex h-5 shrink-0 items-center rounded-full px-2 text-[11px] font-medium leading-4",
                        blocked ? "bg-warning/10 text-warning" : "bg-success/10 text-success",
                      )}
                    >
                      {pane === "custom" && !blocked && !providerCatalog && railInstance.access !== "api" ? t("model.localModels") : engineStatus(railInstance)}
                    </span>
                  </div>
                </div>
                {isClaudeAccount(railInstance) && claudeAccounts.length > 1 && (
                  <ClaudeAccountSelect accounts={claudeAccounts} selectedId={railInstance.instanceId} onSelect={selectRail} />
                )}
                {signInFamily(railInstance) === "openai" && openaiAccounts.length > 1 && (
                  <ClaudeAccountSelect accounts={openaiAccounts} selectedId={railInstance.instanceId} onSelect={selectRail} />
                )}
                <InstanceAccountNotes instance={railInstance} listsModels={pane === "main"} />
                {railInstance.snapshot.chatgptPlan && railInstance.snapshot.authenticated && (
                  <ChatGptPlanStatus key={railInstance.instanceId} instanceId={railInstance.instanceId} />
                )}
                {railInstance.access === "api"
                  ? <ApiKeyHint instance={railInstance} />
                  : pane === "custom" && !blocked && <div className="mt-0.5 text-[12px] leading-4 text-ink-tertiary">{t(customHint)}</div>}
              </div>

              {pane === "custom" && canReturnToOfficial && (
                <div className="shrink-0 px-1.5 pb-1">
                  <button
                    type="button"
                    data-menu-row
                    onClick={() => {
                      setPane("main");
                      resetList();
                    }}
                    className={cn(MENU_ROW, "text-ink-secondary hover:text-ink")}
                  >
                    <ChevronLeft size={16} className="shrink-0 rtl:-scale-x-100" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">{t("model.backTo", { name: engineDisplayName(railInstance) })}</span>
                  </button>
                </div>
              )}

              {railInstance.policy ? (
                <div data-policy-blocked className="min-h-0 flex-1 overflow-y-auto px-3.5 pb-3 pt-1 text-[13px] leading-[18px] text-ink-secondary">
                  <p className="font-medium text-ink">{t("policy.managedBy", { organization: railInstance.policy.organizationName })}</p>
                  <p className="mt-1">{t(railInstance.policy.team ? "policy.teamModelBlocked" : "policy.modelBlocked", { organization: railInstance.policy.organizationName })}</p>
                </div>
              ) : blocked ? (
                <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3 pt-1">
                  <EngineSetup instance={railInstance} intent={pane === "custom" ? engineSetupIntent(railInstance) : "cloud"} quiet={!advanced} onHost={remote} />
                  {(railInstance.snapshot.chatgptPlan || (pane === "main" && official.length > 0) || (!providerCatalog && needsCli(railInstance))) && (
                    <p className="mt-2 text-center text-[12px] leading-4 text-ink-tertiary">
                      {railInstance.snapshot.chatgptPlan ? t("engineSetup.chatgpt.modelsAfterSignIn") : pane === "main" && official.length > 0
                        ? official.length === 1 ? t("model.afterSetupOne") : t("model.afterSetupMany", { count: official.length })
                        : t("model.localSoon")}
                    </p>
                  )}
                </div>
              ) : (
                <>
                  {((pane === "main" && (query || official.length > COMPACT_MODEL_COUNT || takesTypedModels(railInstance))) ||
                    (pane === "custom" && (query || custom.length > COMPACT_MODEL_COUNT))) && (
                    <ModelSearch
                      value={query}
                      local={pane === "custom" && !providerCatalog}
                      onChange={(value) => {
                        setQuery(value);
                        if (value) setShowAll(true);
                      }}
                    />
                  )}

                  <div data-model-list className="flex min-h-[min(180px,30dvh)] flex-1 flex-col gap-0.5 overflow-y-auto p-1.5">
                    {pane === "main" && loadingList ? (
                      <div role="status" className={cn(MENU_LINE, "justify-center text-ink-tertiary")}>
                        <Loader2 size={14} className="shrink-0 animate-spin" aria-hidden="true" />
                        {t("model.loadingModels", { name: engineDisplayName(railInstance) })}
                      </div>
                    ) : pane === "main" ? (
                      <>
                        {railInstance.snapshot.update && (
                          <EngineUpdateNotice update={railInstance.snapshot.update} instance={railInstance} className="mx-0.5 mb-1.5" />
                        )}
                        <div className={MENU_LABEL}>
                          {query
                            ? t("model.results", { count: filteredOfficial.length })
                            : showAll
                              ? t("model.allModels", { count: official.length })
                              : t("model.suggested")}
                        </div>
                        {shownOfficial.map(renderRow)}
                        {shownOfficial.length === 0 && (query || hiddenOfficial.length === 0) && (
                          <div className="px-2 py-5 text-center text-[13px] leading-[18px] text-ink-secondary">
                            {isGlmInstance(railInstance) && !official.length ? t("apiInstances.glmNoModels") : t("model.noMatch", { query: query.trim() })}
                          </div>
                        )}
                        {/* One button for both ways, so it keeps the keyboard focus when pressed. */}
                        {!query && official.length > compactOfficial.length && (
                          <button type="button" data-menu-row onClick={() => setShowAll(!showAll)} className={cn(MENU_ROW, "text-ink-secondary hover:text-ink")}>
                            <span className="min-w-0 flex-1 truncate">{showAll ? t("model.showSuggested") : t("model.showAll", { count: official.length })}</span>
                            {showAll ? <ChevronUp size={16} className={MENU_TRAILING} aria-hidden="true" /> : <ChevronDown size={16} className={MENU_TRAILING} aria-hidden="true" />}
                          </button>
                        )}
                      </>
                    ) : (
                      <>
                        {lookingForLocal && custom.length > 0 && lookingForLocalStatus}
                        {customFavorites.length > 0 && <div className={MENU_LABEL}>{t("model.favorites")}</div>}
                        {customFavorites.map(renderRow)}
                        {customFavorites.length > 0 && (pinned.length > 0 || rest.length > 0) && <div role="separator" className={MENU_SEPARATOR} />}
                        {pinned.length > 0 && <div className={MENU_LABEL}>{t("model.loadedNow")}</div>}
                        {pinned.map(renderRow)}
                        {pinned.length > 0 && rest.length > 0 && <div role="separator" className={MENU_SEPARATOR} />}
                        {rest.map(renderRow)}
                        {custom.length === 0 && (lookingForLocal ? lookingForLocalStatus : hiddenCustom.length === 0 && (
                          <div className="px-3 py-6 text-center">
                            <div className="text-[13px] leading-[18px] text-ink">{t(providerCatalog ? "model.simple.noModels" : "model.noLocal")}</div>
                            {!providerCatalog && <div className="mt-1 text-[12px] leading-4 text-ink-tertiary">{t("model.noLocalHint")}</div>}
                          </div>
                        ))}
                        {((custom.length > 0 && filteredCustom.length === 0 && (query || hiddenCustom.length === 0))
                          || (query && custom.length === 0 && filteredHiddenCustom.length === 0)) && (
                          <div className="px-2 py-5 text-center text-[13px] leading-[18px] text-ink-secondary">
                            {t("model.noMatch", { query: query.trim() })}
                          </div>
                        )}
                      </>
                    )}
                    <HiddenModelRows options={pane === "main" ? filterCustomModels(hiddenOfficial, query) : filteredHiddenCustom} render={renderRow} />
                  </div>
                </>
              )}

              {!contained && (
                <EffortRow
                  compact
                  bot={shown}
                  threadId={threadId}
                  className="shrink-0 border-t-[0.5px] border-ink/10 px-3.5 py-[5px]"
                  label={<span className="text-[13px] leading-[18px] text-ink">{active?.capabilities?.modelVariants ? t("model.simple.reasoning") : t("model.section.effort")}</span>}
                />
              )}

              {pane === "main" && offersLocalModels(railInstance, custom.length + hiddenCustom.length) && (
                <button
                  type="button"
                  data-model-local-entry
                  data-menu-row
                  aria-label={
                    custom.length > 0
                      ? t("model.useLocalCount", { count: custom.length })
                      : t("model.useLocal")
                  }
                  disabled={!canOpenCustom}
                  onClick={() => openLocalModels(railInstance)}
                  className="flex h-10 w-full shrink-0 items-center justify-between gap-2 border-t-[0.5px] border-ink/10 px-3.5 text-left text-[13px] leading-[18px] text-ink hover:bg-ink/[0.06] focus:bg-ink/[0.06] disabled:cursor-not-allowed disabled:text-ink-tertiary disabled:hover:bg-transparent"
                >
                  <span>{t("model.useLocal")}</span>
                  <span className="flex items-center gap-2">
                    {custom.length > 0 && (
                      <span className="text-[12px] leading-4 text-ink-tertiary">{t("model.available", { count: custom.length })}</span>
                    )}
                    <ChevronRight size={16} className={MENU_TRAILING} aria-hidden="true" />
                  </span>
                </button>
              )}
            </>
          ) : (
            <div className="px-3.5 py-5 text-[13px] leading-[18px] text-ink-secondary">{t("model.noProviders")}</div>
          )}
          {!remote && (
            <div className="flex h-9 shrink-0 items-center gap-1 border-t-[0.5px] border-ink/10 px-1.5">
              <button type="button" onClick={openEngines}
                className="h-7 min-w-0 flex-1 truncate rounded-md px-2 text-left text-[12px] leading-4 text-ink-secondary hover:bg-ink/[0.06] hover:text-ink">
                {t("settings.engines.title")}
              </button>
              <button type="button" data-model-add-api-keys onClick={openApiKeys}
                className="flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[12px] leading-4 text-ink-secondary hover:bg-ink/[0.06] hover:text-ink">
                <KeyRound size={14} aria-hidden="true" />
                {apiKeysLabel(pickerInstances)}
              </button>
            </div>
          )}
        </div>
      </div>
    </>
  );

  const menu = motion.shown && (
    <div
      ref={menuRef}
      id={menuId}
      data-model-picker-content
      role="dialog"
      aria-label={t("model.choose")}
      aria-modal="false"
      tabIndex={-1}
      {...motion.exitProps}
      onKeyDown={onMenuKey}
      onPointerMove={modelMenuPointerMove}
      style={floating ? {
        position: "fixed",
        left: placement?.left ?? 0,
        top: placement?.top,
        bottom: placement?.bottom,
        width: placement?.width ?? popoverWidth,
        height: advanced ? placement?.maxHeight : undefined,
        maxHeight: placement?.maxHeight,
        transformOrigin: placement?.origin,
        visibility: placement ? undefined : "hidden",
      } : { width: popoverWidth }}
      className={cn("menu-surface z-[80] flex flex-col overflow-hidden", motion.className)}
    >
      {(bot.busy || !simpleMenu) && <UsageMenuRows engine={selection.instanceId} />}
      {bot.busy ? <BusyModelMenu bot={shown} threadId={threadId} variants={Boolean(active?.capabilities?.modelVariants)} /> : simpleMenu ? (
        <SimpleModelMenu
          menu={simpleMenu}
          page={page} onPage={goPage}
          query={query}
          bot={profile}
          botModel={{ resetsNewThreads: ownerOrAdmin === true, disabled: follows === false && botModelBlocked, disabledReason: follows === false ? botModelBlockReason : undefined, label: modelName(botModelInstance, profile.modelSelection.model, profile.modelSelection.variant), title: botModelName }}
          thinking={thinking}
          idPrefix={menuId}
          onQuery={setQuery}
          onPick={(instance, model) => { goPage("main"); pick(instance, model); }}
          onPickCurrent={() => close(true)}
          onFollowBot={pickBotModel}
          onToggle={(instance) => {
            const opening = !expanded.has(instance.instanceId);
            setExpanded((current) => {
              const next = new Set(current);
              if (opening) next.add(instance.instanceId);
              else next.delete(instance.instanceId);
              return next;
            });
            if (opening) lookForLocalIn(instance);
          }}
          onSetUp={openFull}
          onCheckAgain={(instance) => refreshModels(instance.instanceId)}
          onManage={remote ? undefined : openEngines}
          onResetVariant={resetVariant}
        />
      ) : fullPane}
    </div>
  );

  return (
    <div ref={rootRef} className={cn(contained ? "w-full" : "relative", className)}>
      {contained ? (
        <div className={advanced ? "flex flex-col items-start gap-3" : "flex items-center justify-between gap-4"}>
          {label}
          {trigger}
        </div>
      ) : (
        trigger
      )}
      {menu && floating ? createPortal(menu, document.body) : menu}
      <ConfirmDialog
        open={pendingSwitch !== null}
        title={t("model.providerSwitch.title")}
        body={t(pendingSwitch?.updateBotDefault ? "model.providerSwitch.botBody" : "model.providerSwitch.threadBody", {
          model: pendingSwitch?.name ?? "",
        })}
        tone="neutral"
        confirmLabel={t("model.providerSwitch.confirm")}
        onCancel={() => setPendingSwitch(null)}
        onConfirm={() => {
          if (!pendingSwitch || bot.busy || pendingSwitch.botId !== bot.id || pendingSwitch.threadId !== (threadId ?? bot.threadId)) {
            setPendingSwitch(null); return;
          }
          dispatch({ type: "setModel", botId: pendingSwitch.botId, threadId: pendingSwitch.threadId,
            selection: pendingSwitch.selection, updateBotDefault: pendingSwitch.updateBotDefault,
            resetApprovalToAsk: true, ...(pendingSwitch.orChatAlone ? { orChatAlone: pendingSwitch.orChatAlone } : {}) });
          setPendingSwitch(null);
        }}
      />
    </div>
  );
}
