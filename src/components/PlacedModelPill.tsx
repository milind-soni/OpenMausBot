// The model button of a bot of another place opened in place here (src/lib/place-chat.ts). It is the model button every
// bot has, with the menu its mode draws for any bot, listing the models of the place the bot lives on and never this
// computer's: that place has its own engines and its own sign-ins, which is what the place's icon on the button and the
// line at the top of the menu say. Nothing of this computer's engines, accounts, usage or limits is shown for it
// (src/lib/place-models.ts), and nothing here signs in, sets up or adds an engine on the place: that stays on the
// place's own page. A pick sets the conversation's model on the place, by the conversation's own settings.
//
// While the place has no models to offer (asleep, out of reach, an app from before this) the button is the plain pill:
// the model's name, and where it is changed.
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronUp } from "lucide-react";
import { approvalModeFor, modelSwitchNeedsAsk } from "../../shared/approval-mode";
import { offeredEffortLevels, type EffortLevel } from "../../shared/wire";
import { cn } from "@/lib/cn";
import { filterCustomModels } from "@/lib/custom-models";
import { engineDisplayName, isClaudeAccount, SIGN_IN_FAMILY_LABEL, signInFamily, usedInstanceIds, withoutArchivedThreads } from "@/lib/engine-rail";
import { favoritesFirst, suggestedWithFavorites, useFavoriteModels } from "@/lib/favorite-models";
import { splitHiddenModels, useHiddenModels } from "@/lib/hidden-models";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import type { Typeahead } from "@/lib/menu-keys";
import { choiceIsSelected, modelChoices, modelSelectionForPick } from "@/lib/model-choices";
import { pickerPlacement, type PickerPlacement } from "@/lib/picker-placement";
import { ownSelection, placedEngineId, placedSelection, placeOfBot, readPlaceModels, usePlaceModels } from "@/lib/place-models";
import { ownServerName } from "@/lib/places-together";
import { modelName, simpleModelMenu } from "@/lib/simple-model-menu";
import { usePopoverDismiss } from "@/hooks/use-popover-dismiss";
import { currentTaskBot, type Bot, type InstanceInfo, type ModelSelection } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { ELEVATED_FLOAT, ELEVATED_HOVER } from "./elevated";
import { PlaceIcon } from "./LivesOn";
import { useMenuMotion } from "./MenuMotion";
import { returnMenuFocus, useMenuPress } from "./menu-press";
import { MENU_LABEL, MENU_ROW, MENU_TRAILING } from "./menu-recipe";
import { HiddenModelRows } from "./HiddenModelRows";
import { modelMenuKey, modelMenuPointerMove } from "./model-menu-keys";
import { effortLabel, SIMPLE_POPOVER_WIDTH } from "./ModelPicker";
import { variantLabel, useRefocusAfterPick, variantChoices, variantPills } from "./model-picker-reasoning";
import { ClaudeAccountSelect, FollowBotModelRow, ModelEngineRail, ModelRow, ModelSearch } from "./ModelPickerFull";
import { SimpleModelTrigger } from "./ModelPickerTrigger";
import { InstanceProviderMark } from "./ProviderIcons";
import { Select } from "./Select";
import { SimpleModelList, type SimpleThinking } from "./SimpleModelMenu";

type Where = NonNullable<ReturnType<typeof placeOfBot>>;
const FULL_WIDTH = 420, FULL_HEIGHT = 600, COMPACT_MODEL_COUNT = 5;

export function PlacedModelPill({ bot, quiet = false }: { bot: Bot; quiet?: boolean }) {
  const where = placeOfBot(bot.id, ownServerName(bot.id));
  const engines = usePlaceModels(where?.key ?? null, bot.threadId, Boolean(bot.busy));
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
  const [railId, setRailId] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const starred = useFavoriteModels(); const hidden = useHiddenModels();
  const width = advanced ? FULL_WIDTH : SIMPLE_POPOVER_WIDTH;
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
      setPlacement((locked) => pickerPlacement(anchor, { width, height: menu.offsetHeight }, { width: window.innerWidth, height: window.innerHeight }, locked ?? undefined, advanced ? FULL_HEIGHT : undefined));
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => { window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, [shown, width, advanced]);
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
    setRailId(null);
    setShowAll(false);
    setPlacement(null);
    setOpen(true);
    // The list as the place has it now, where it answers: one that fell asleep since keeps the list shown.
    void readPlaceModels(where.key, { keep: true });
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
  const sessions = useStoreSelector(state => state.modelVariantSessions);
  const session = sessions?.[bot.threadId];
  const reported = session?.instanceId === bot.modelSelection.instanceId ? { ...session, instanceId: selection.instanceId } : session;
  const source = { instances: [...engines], modelVariantSessions: reported ? { [bot.threadId]: reported } : {} };
  const variantOptions = variantChoices(source, selection, bot.threadId)?.options ?? [];
  const missingVariant = selection.variant !== undefined && !variantOptions.some((option) => option.id === selection.variant);
  const pills = variantPills(source, selection, bot.threadId);
  const showVariants = Boolean(pills);
  const refocus = useRefocusAfterPick(menuRef, shown, selection, query);
  const variantKey = JSON.stringify(variantOptions.map((option) => option.id));
  useEffect(() => {
    if (shown && menuRef.current && document.activeElement === document.body) menuRef.current.focus({ preventScroll: true });
  }, [variantKey, shown]);
  const writeVariant = (variant: string | undefined) => {
    if (variant !== undefined && !variantOptions.some(option => option.id === variant)) return;
    refocus();
    const { effort: _effort, variant: _variant, ...model } = selection;
    write(variant !== undefined ? { ...model, variant } : model);
  };
  const thinking: SimpleThinking | null = pills ? {
    ...pills, onPick: writeVariant, onReset: () => writeVariant(undefined),
  } : levels.length > 0 ? { levels, current: selection.effort, onPick: writeEffort, onReset: () => writeEffort(undefined) } : null;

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
  ) : <SimpleModelTrigger {...triggerProps} active={active} selection={selection} attention={undefined} contained={false} size="md" folded={folded} summary={summary} badge={badge} usage={false} />;

  const onMenuKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.defaultPrevented || !(event.target instanceof HTMLElement)) return;
    if (event.key !== "Escape") { press.last.current = "keyboard"; return modelMenuKey(event, { query, typed, close: () => close(true) }); }
    event.preventDefault();
    event.stopPropagation();
    if (query) setQuery("");
    else close(true);
  };

  // Advanced mode's menu: the place's engines down the side, one engine's models beside them, as for any bot.
  const rail = engines.find((engine) => engine.instanceId === (railId ?? selection.instanceId)) ?? engines[0]!;
  const ofFamily = (family: "claude" | "openai") => engines.filter((engine) => signInFamily(engine) === family);
  const opensOn = (family: "claude" | "openai") => (signInFamily(rail) === family ? rail : ofFamily(family).find((engine) => engine === active) ?? ofFamily(family)[0]);
  // This page knows the engines of the bot it has open there, never those of the place's other bots.
  const used = new Set([...usedInstanceIds({ bots: [withoutArchivedThreads(profile)] })].map((id) => placedEngineId(where.key, id)).concat(selection.instanceId));
  const accounts = signInFamily(rail) ? ofFamily(signInFamily(rail)!) : [];
  const selectRail = (engine: InstanceInfo) => { setRailId(engine.instanceId); setQuery(""); setShowAll(false); };
  const options = modelChoices(rail, rail.models.options);
  const currentId = selection.instanceId === rail.instanceId ? options.find((option) => choiceIsSelected(option, selection))?.id : undefined;
  const split = splitHiddenModels(options, rail.instanceId, hidden, selection.instanceId === rail.instanceId ? selection.model : undefined);
  const found = filterCustomModels(split.visible, query);
  const suggested = suggestedWithFavorites(split.visible, rail.instanceId, rail.models.default, currentId, COMPACT_MODEL_COUNT, starred);
  const listed = query ? favoritesFirst(found, rail.instanceId, starred) : showAll ? favoritesFirst(split.visible, rail.instanceId, starred) : suggested;
  const fullPane = advanced && (
    <>
      {follows !== undefined && <FollowBotModelRow name={profile.name} follows={follows} onPick={() => { if (!busy && follows === false) write(botSelection); close(true); }}
        model={`${botEngine ? `${engineDisplayName(botEngine)} · ` : ""}${modelName(botEngine, botSelection.model, botSelection.variant)}`} />}
      <div className="flex min-h-0 min-w-0 flex-1">
        <ModelEngineRail instances={[...engines]} used={used} selectedInstance={rail} claudeInstance={opensOn("claude")} openaiInstance={opensOn("openai")} onSelect={selectRail} />
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
          <div className="shrink-0 px-3.5 pb-2 pt-3">
            <div className="flex items-center justify-between gap-3">
              <div className="truncate text-[14px] font-semibold leading-5 text-ink">{signInFamily(rail) ? SIGN_IN_FAMILY_LABEL[signInFamily(rail)!] : engineDisplayName(rail)}</div>
              <span className="flex h-5 shrink-0 items-center rounded-full bg-success/10 px-2 text-[11px] font-medium leading-4 text-success">{t("model.ready")}</span>
            </div>
            {accounts.length > 1 && <ClaudeAccountSelect accounts={accounts} selectedId={rail.instanceId} onSelect={selectRail} />}
          </div>
          {(query || split.visible.length > COMPACT_MODEL_COUNT) && <ModelSearch value={query} local={isClaudeAccount(rail) ? false : rail.access === "custom"} onChange={(value) => { setQuery(value); if (value) setShowAll(true); }} />}
          <div data-model-list className="flex min-h-[min(180px,30dvh)] flex-1 flex-col gap-0.5 overflow-y-auto p-1.5">
            <div className={MENU_LABEL}>{query ? t("model.results", { count: found.length }) : showAll ? t("model.allModels", { count: split.visible.length }) : t("model.suggested")}</div>
            {listed.map((option) => <ModelRow key={option.id} option={option} current={option.id === currentId} defaultId={rail.models.default} instanceId={rail.instanceId}
              onPick={() => pick(rail, option.nativeModel ?? option.id, option.variant)} />)}
            {listed.length === 0 && (query || split.hidden.length === 0) && <div className="px-2 py-5 text-center text-[13px] leading-[18px] text-ink-secondary">{t("model.noMatch", { query: query.trim() })}</div>}
            <HiddenModelRows options={filterCustomModels(split.hidden, query)} render={(option) => <ModelRow key={option.id} option={option} current={false} defaultId={rail.models.default} instanceId={rail.instanceId}
              onPick={() => pick(rail, option.nativeModel ?? option.id, option.variant)} />} />
            {/* One button for both ways, so it keeps the keyboard focus when pressed. */}
            {!query && split.visible.length > suggested.length && (
              <button type="button" data-menu-row onClick={() => setShowAll(!showAll)} className={cn(MENU_ROW, "text-ink-secondary hover:text-ink")}>
                <span className="min-w-0 flex-1 truncate">{showAll ? t("model.showSuggested") : t("model.showAll", { count: split.visible.length })}</span>
                {showAll ? <ChevronUp size={16} className={MENU_TRAILING} aria-hidden="true" /> : <ChevronDown size={16} className={MENU_TRAILING} aria-hidden="true" />}
              </button>
            )}
          </div>
          {levels.length > 0 && (
            <label className="flex shrink-0 items-center justify-between gap-3 border-t-[0.5px] border-ink/10 px-3.5 py-[5px]">
              <span className="text-[13px] leading-[18px] text-ink">{t("model.section.effort")}</span>
              <Select size="sm" variant="quiet" className="max-w-[65%]" aria-label={t("model.effort.label")} value={selection.effort ?? ""}
                onChange={(event) => writeEffort(levels.find((level) => level === event.target.value))}>
                <option value="">{t("model.effort.default")}</option>
                {levels.map((level) => <option key={level} value={level}>{effortLabel(level)}</option>)}
              </Select>
            </label>
          )}
          {showVariants && (
            <label className="flex shrink-0 items-center justify-between gap-3 border-t-[0.5px] border-ink/10 px-3.5 py-[5px]">
              <span className="text-[13px] leading-[18px] text-ink">{t("model.simple.reasoning")}</span>
              <Select key={JSON.stringify(variantOptions.map(option => option.id))} size="sm" variant="quiet" className="max-w-[65%]" aria-label={t("model.variant.label")} value={selection.variant ?? ""}
                onChange={(event) => writeVariant(event.target.value || undefined)}>
                <option value="">{t("model.variant.session")}</option>
                {missingVariant && <option value={selection.variant} disabled>{selection.variant}</option>}
                {variantOptions.map((option) => <option key={option.id} value={option.id}>{variantLabel(option, active?.driverKind)}</option>)}
              </Select>
            </label>
          )}
        </div>
      </div>
    </>
  );

  const menu = motion.shown && (
    <div ref={menuRef} id={menuId} data-model-picker-content data-placed-models={where.key} role="dialog" aria-label={t("model.choose")} aria-modal="false" tabIndex={-1}
      {...motion.exitProps} onKeyDown={onMenuKey} onPointerMove={modelMenuPointerMove}
      style={{ position: "fixed", left: placement?.left ?? 0, top: placement?.top, bottom: placement?.bottom, width: placement?.width ?? width,
        maxHeight: placement?.maxHeight, transformOrigin: placement?.origin, visibility: placement ? undefined : "hidden" }}
      className={cn("menu-surface z-[80] flex flex-col overflow-hidden", motion.className)}>
      <div data-placed-models-of className="flex h-8 shrink-0 items-center gap-2 border-b-[0.5px] border-ink/10 px-3.5 text-[12px] leading-4 text-ink-tertiary">
        <PlaceIcon place={where} size={14} />
        <span className="min-w-0 truncate" title={whose}>{whose}</span>
      </div>
      {fullPane || <SimpleModelList
        menu={simpleModelMenu({ instances: engines, listed: engines, selection, bot: { name: profile.name, selection: botSelection, follows }, query, expanded, probing: new Set(), loading: false, expandVariants: true, hidden })}
        query={query} bot={profile} idPrefix={menuId} thinking={thinking}
        botModel={{ label: modelName(botEngine, botSelection.model, botSelection.variant), title: `${botEngine ? `${engineDisplayName(botEngine)} · ` : ""}${modelName(botEngine, botSelection.model, botSelection.variant)}` }}
        onQuery={setQuery} onPick={pick} onPickCurrent={() => close(true)}
        onFollowBot={() => { if (!busy) { write(botSelection); close(true); } }}
        onToggle={(engine) => setExpanded((was) => { const next = new Set(was); if (!next.delete(engine.instanceId)) next.add(engine.instanceId); return next; })}
        onSetUp={() => {}} onCheckAgain={() => { void readPlaceModels(where.key, { keep: true }); }}
      />}
    </div>
  );

  return <div ref={rootRef} className="relative">{trigger}{menu && createPortal(menu, document.body)}</div>;
}
