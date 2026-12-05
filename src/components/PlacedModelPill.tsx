// The model button of a bot of another place opened in place here (src/lib/place-chat.ts). It is the model button every
// bot has, with the menu Simple mode draws, listing the models of the place the bot lives on and never this computer's:
// that place has its own engines and its own sign-ins, which is what the place's icon on the button and the line at the
// top of the menu say. Nothing of this computer's engines, accounts, usage or limits is shown for it
// (src/lib/place-models.ts), and nothing here signs in, sets up or adds an engine on the place: that stays on the
// place's own page. A pick sets the conversation's model on the place, by the conversation's own settings.
//
// While the place has no models to offer (asleep, out of reach, an app from before this) the button is the plain pill:
// the model's name, and where it is changed.
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { ChevronDown } from "lucide-react";
import { approvalModeFor, modelSwitchNeedsAsk } from "../../shared/approval-mode";
import { offeredEffortLevels, type EffortLevel } from "../../shared/wire";
import { cn } from "@/lib/cn";
import { engineDisplayName } from "@/lib/engine-rail";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import type { Typeahead } from "@/lib/menu-keys";
import { modelSelectionForPick } from "@/lib/model-choices";
import { pickerPlacement, type PickerPlacement } from "@/lib/picker-placement";
import { ownSelection, placedSelection, placeOfBot, readPlaceModels, usePlaceModels } from "@/lib/place-models";
import { modelName, simpleModelMenu } from "@/lib/simple-model-menu";
import { usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { currentTaskBot, type Bot, type InstanceInfo, type ModelSelection } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { ELEVATED_FLOAT, ELEVATED_HOVER } from "./elevated";
import { PlaceIcon } from "./LivesOn";
import { useMenuMotion } from "./MenuMotion";
import { returnMenuFocus, useMenuPress } from "./menu-press";
import { modelMenuKey, modelMenuPointerMove } from "./model-menu-keys";
import { effortLabel, SIMPLE_POPOVER_WIDTH } from "./ModelPicker";
import { SimpleModelTrigger } from "./ModelPickerTrigger";
import { InstanceProviderMark } from "./ProviderIcons";
import { SimpleModelMenu, type SimpleThinking } from "./SimpleModelMenu";

type Where = NonNullable<ReturnType<typeof placeOfBot>>;

export function PlacedModelPill({ bot, quiet = false }: { bot: Bot; quiet?: boolean }) {
  const where = placeOfBot(bot.id);
  const engines = usePlaceModels(where?.key ?? null, `${bot.threadId}\n${bot.busy ? 1 : 0}`);
  const current = currentTaskBot(bot);
  const model = current.modelSelection?.model ?? "";
  if (!where || !model) return null;
  // Leaving one kind of engine for another under Custom approvals takes the place's own confirmation, on its own page.
  const mode = approvalModeFor(current);
  const own = engines?.find((engine) => engine.instanceId === `${where.key}:${current.modelSelection.instanceId}`);
  const offered = engines?.filter((engine) => engine === own || !modelSwitchNeedsAsk(mode, own?.driverKind, engine.driverKind)) ?? [];
  if (offered.length > 0) return <PlacedModelPicker bot={current} where={where} engines={offered} quiet={quiet} />;
  const said = t("together.inPlace.modelThere", { place: where.title });
  return <button type="button" disabled data-placed-model="" title={said} aria-label={`${model}. ${said}`}
    className={cn("flex h-9 min-w-0 max-w-[16rem] items-center gap-1.5 rounded-full px-3 text-[13px] text-ink-secondary disabled:cursor-default", !quiet && ELEVATED_FLOAT)}>
    <PlaceIcon place={where} size={14} className="text-ink-tertiary" />
    <span className="min-w-0 truncate">{model}</span>
  </button>;
}

function PlacedModelPicker({ bot, where, engines, quiet }: { bot: Bot; where: Where; engines: readonly InstanceInfo[]; quiet: boolean }) {
  const dispatch = useStoreDispatch(), advanced = useAdvancedMode();
  const profile = useStoreSelector((state) => state.bots.find((candidate) => candidate.id === bot.id)) ?? bot;
  const folded = useStoreSelector((state) => state.settingsOpen || state.computerOpen);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [placement, setPlacement] = useState<PickerPlacement | null>(null);
  const rootRef = useRef<HTMLDivElement>(null), triggerRef = useRef<HTMLButtonElement>(null), menuRef = useRef<HTMLDivElement>(null);
  const inside = useRef({ contains: (target: unknown) => [rootRef.current, menuRef.current].some((node) => node?.contains(target as Node)) });
  const typed = useRef<Typeahead | null>(null);
  const menuId = useId();
  const busy = Boolean(bot.busy);
  const shown = open && !busy;
  const motion = useMenuMotion(shown);

  const selection = placedSelection(where.key, bot.modelSelection);
  const botSelection = placedSelection(where.key, profile.modelSelection);
  const follows = profile.tasks?.find((task) => task.threadId === bot.threadId)?.followsBotModel;
  const active = engines.find((engine) => engine.instanceId === selection.instanceId);
  const botEngine = engines.find((engine) => engine.instanceId === botSelection.instanceId);

  useLayoutEffect(() => {
    if (!shown) return;
    const place = (event?: Event) => {
      if (event?.type === "scroll" && event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      const anchor = triggerRef.current?.getBoundingClientRect(), menu = menuRef.current;
      if (!anchor || !menu) return;
      setPlacement((locked) => pickerPlacement(anchor, { width: SIMPLE_POPOVER_WIDTH, height: menu.offsetHeight }, { width: window.innerWidth, height: window.innerHeight }, locked ?? undefined));
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => { window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, [shown]);
  const placed = placement !== null;
  useLayoutEffect(() => {
    if (!shown || !placed) return;
    const menu = menuRef.current;
    (menu?.querySelector<HTMLElement>("[data-menu-search]") ?? menu?.querySelector<HTMLElement>("[data-current-model]:not(:disabled)") ?? menu)?.focus({ preventScroll: true });
  }, [shown, placed]);
  usePopoverDismiss(shown, inside, () => setOpen(false));

  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) returnMenuFocus(triggerRef.current, press.last.current, null, { preventScroll: true });
  };
  const openMenu = () => {
    if (busy) return;
    setQuery("");
    setExpanded(new Set());
    setPlacement(null);
    setOpen(true);
    // The list as the place has it now: an engine signed in or out there since shows the next time.
    void readPlaceModels(where.key, { background: true });
  };
  const press = useMenuPress(() => (open ? close(false) : openMenu()), { focusesMenu: true, open });

  const write = (next: ModelSelection) => dispatch({ type: "setModel", botId: bot.id, threadId: bot.threadId, updateBotDefault: false, selection: ownSelection(where.key, next) });
  const pick = (engine: InstanceInfo, model: string, variant?: string) => {
    if (busy) return;
    const next = modelSelectionForPick(selection, engine, model);
    if (variant !== undefined) next.variant = variant;
    write(next);
    close(true);
  };
  const levels = active?.capabilities?.modelVariants ? [] : offeredEffortLevels(active, selection.model);
  const writeEffort = (effort: EffortLevel | undefined) => {
    const { effort: _effort, ...model } = selection;
    write(effort ? { ...model, effort } : model);
  };
  const thinking: SimpleThinking | null = levels.length > 0 ? { levels, current: selection.effort, onPick: writeEffort, onReset: () => writeEffort(undefined) } : null;

  const name = modelName(active, selection.model, selection.variant);
  const summary = `${active ? `${engineDisplayName(active)} · ` : ""}${name}${selection.effort ? ` · ${effortLabel(selection.effort)}` : ""}`;
  const whose = t("together.inPlace.modelsOf", { place: where.title });
  const triggerProps = {
    ref: triggerRef, type: "button" as const, disabled: busy, "data-placed-model": "", ...press.triggerProps,
    onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (event.key === "Escape" && open) { event.preventDefault(); event.stopPropagation(); close(true); }
      else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && !open) { event.preventDefault(); press.last.current = "keyboard"; openMenu(); }
    },
    "aria-expanded": shown, "aria-haspopup": "dialog" as const, "aria-controls": shown ? menuId : undefined,
    title: `${summary}\n${whose}${busy ? `\n${t("model.threadBusy")}` : ""}`,
  };
  const badge = <PlaceIcon place={where} size={12} className="ms-1.5 text-ink-tertiary" />;
  const trigger = advanced ? (
    <button {...triggerProps} className={cn("group flex items-center gap-1.5 rounded-full pl-2 pr-2.5 text-[13px] text-ink disabled:cursor-not-allowed", quiet ? "py-1" : "h-9",
      quiet ? "hover:bg-ink/[0.06] aria-expanded:bg-ink/[0.08] disabled:opacity-50 disabled:hover:bg-transparent" : cn(ELEVATED_FLOAT, ELEVATED_HOVER, "disabled:text-ink-tertiary disabled:hover:bg-composer"))}>
      {active && <InstanceProviderMark instance={active} size={14} subtle />}
      <span className="flex min-w-0 items-center gap-1">
        <span className="max-w-[160px] truncate">{name}</span>
        {selection.effort && <span data-model-effort className="shrink-0 text-ink-secondary">· {effortLabel(selection.effort)}</span>}
      </span>
      <PlaceIcon place={where} size={12} className="text-ink-tertiary" />
      <ChevronDown size={12} className={cn("text-ink-tertiary transition-transform", shown && "rotate-180")} />
    </button>
  ) : <SimpleModelTrigger {...triggerProps} active={active} selection={selection} attention={undefined} contained={false} size="md" folded={folded} summary={summary} badge={badge} />;

  const onMenuKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.defaultPrevented || !(event.target instanceof HTMLElement)) return;
    if (event.key !== "Escape") { press.last.current = "keyboard"; return modelMenuKey(event, { query, typed, close: () => close(true) }); }
    event.preventDefault();
    event.stopPropagation();
    if (query) setQuery("");
    else close(true);
  };

  const menu = motion.shown && (
    <div ref={menuRef} id={menuId} data-model-picker-content data-placed-models={where.key} role="dialog" aria-label={t("model.choose")} aria-modal="false" tabIndex={-1}
      {...motion.exitProps} onKeyDown={onMenuKey} onPointerMove={modelMenuPointerMove}
      style={{ position: "fixed", left: placement?.left ?? 0, top: placement?.top, bottom: placement?.bottom, width: placement?.width ?? SIMPLE_POPOVER_WIDTH,
        maxHeight: placement?.maxHeight, transformOrigin: placement?.origin, visibility: placement ? undefined : "hidden" }}
      className={cn("menu-surface z-[80] flex flex-col overflow-hidden", motion.className)}>
      <div data-placed-models-of className="flex h-8 shrink-0 items-center gap-2 border-b-[0.5px] border-ink/10 px-3.5 text-[12px] leading-4 text-ink-tertiary">
        <PlaceIcon place={where} size={14} />
        <span className="min-w-0 truncate" title={whose}>{whose}</span>
      </div>
      <SimpleModelMenu
        menu={simpleModelMenu({ instances: engines, listed: engines, selection, bot: { name: profile.name, selection: botSelection, follows }, query, expanded, probing: new Set(), loading: false })}
        query={query} bot={profile} idPrefix={menuId} thinking={thinking}
        botModel={{ label: modelName(botEngine, botSelection.model, botSelection.variant), title: `${botEngine ? `${engineDisplayName(botEngine)} · ` : ""}${modelName(botEngine, botSelection.model, botSelection.variant)}` }}
        onQuery={setQuery} onPick={pick} onPickCurrent={() => close(true)}
        onFollowBot={() => { if (!busy) { write(botSelection); close(true); } }}
        onToggle={(engine) => setExpanded((was) => { const next = new Set(was); if (!next.delete(engine.instanceId)) next.add(engine.instanceId); return next; })}
        onSetUp={() => {}} onCheckAgain={() => { void readPlaceModels(where.key); }}
      />
    </div>
  );

  return <div ref={rootRef} className="relative">{trigger}{menu && createPortal(menu, document.body)}</div>;
}
