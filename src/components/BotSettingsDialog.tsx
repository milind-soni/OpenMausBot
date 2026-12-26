import { useEffect, useRef, useState, type ComponentProps } from "react";
import { ChevronDown, ExternalLink, Search, X } from "lucide-react";

import { type Bot } from "@/state/store";
import { imeComposing } from "@/lib/send-key";
import { cn } from "@/lib/cn";
import { useCaptionChrome } from "./DesktopCapabilities";
import { BOT_SECTIONS, appSearchPhase, searchEmptyText, sectionLabel, sectionMatches } from "./bot-settings/sections";
import { useBotApps } from "./bot-settings/useBotApps";
import { useBotSettingsDerived } from "./bot-settings/useBotSettingsDerived";
import { OverviewSection } from "./bot-settings/OverviewSection";
import { IdentitySection } from "./bot-settings/IdentitySection";
import { SlackSection } from "./bot-settings/SlackSection";
import { ChatChannelsSection } from "./bot-settings/ChatChannelsSection";
import { useSlackManagementUrl } from "./bot-settings/useSlackManagement";
import { SoulSection } from "./bot-settings/SoulSection";
import { SkillsSection } from "./bot-settings/SkillsSection";
import { MemorySection } from "./bot-settings/MemorySection";
import { RoutinesSection } from "./bot-settings/RoutinesSection";
import { AccessSection, type AccessPart } from "./bot-settings/AccessSection";
import { isPlaceId, openPlacedBotThere, placedWords } from "@/lib/place-chat";
import { ModelSection } from "./bot-settings/ModelSection";
import { PermissionsSection } from "./bot-settings/PermissionsSection";
import { VoiceSection } from "./bot-settings/VoiceSection";
import { HistorySection } from "./bot-settings/HistorySection";
import { UsageSection } from "./bot-settings/UsageSection";
import { useShowsBotVault, VaultSettings } from "./VaultSettings";
import { VisibilitySection } from "./bot-settings/VisibilitySection";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { BotPanel } from "./bot-panel/PanelShell";
import { LivesOnLine } from "./LivesOn";
import { TeamBotPanel } from "./team/BotPanel";
import { useTeamShell } from "@/lib/team-shell";
import { LibraryTab } from "./bot-panel/LibraryTab";
import { BOT_PANEL_ID, sidePanelCls, useSidePanelLeave } from "./bot-panel/side-panel";
import { edgeShown, readEdgePull } from "@/lib/edge-pull";
import { sidePanelSectionBodyCls } from "./bot-panel/rows";
import { HistoryRollbackDialog, useBotHistory, useBotOverview } from "./bot-settings/useBotOverview";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { ShareBotButton, useTeamName } from "./bot-access/ShareBotButton";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";

/** What a bot of another place shows of its access here: the rest (its phones, MCP servers, tools, browser sign-ins,
 * team files, research plan and webhooks) is read from this computer's own lists, so it stays on the place's own page. */
const PLACED_ACCESS: readonly AccessPart[] = ["folder", "apps", "always"];

/** The avatar moves with every turn of the bot, so only this section follows its motion. */
function MovingIdentitySection(props: Omit<ComponentProps<typeof IdentitySection>, "mascotMotion">) {
  const mascotMotion = useStoreSelector((state) => state.mascotMotion?.botId === props.bot.id ? state.mascotMotion : null);
  return <IdentitySection {...props} mascotMotion={mascotMotion} />;
}

export function BotSettingsDialog({ bot, overlay = false }: {
  bot: Bot;
  overlay?: boolean;
}) {
  const state = useStoreSelector((s) => ({ botSettingsExpandAccordion: s.botSettingsExpandAccordion, botSettingsExpandRemembered: s.botSettingsExpandRemembered, botSettingsSection: s.botSettingsSection, routineRuns: s.routineRuns }), sameFields), dispatch = useStoreDispatch();
  const section = state.botSettingsSection;
  const derived = useBotSettingsDerived(bot);
  const dialogRef = useRef<HTMLElement | null>(null);
  useSidePanelLeave(dialogRef);
  const { dragProps } = useCaptionChrome();
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const sectionButtons = () => Array.from(dialogRef.current?.querySelectorAll<HTMLButtonElement>("[data-bot-settings-section]:not([hidden]) > button") ?? []);
  const clearSearch = () => {
    setQuery("");
    searchRef.current?.focus();
  };
  const collapsed = !state.botSettingsExpandAccordion;
  const q = query.trim().toLowerCase();
  const advanced = useAdvancedMode();
  const simpleView = !advanced;
  const linkedSection = !collapsed && !state.botSettingsExpandRemembered ? section : null;
  const slackUrl = useSlackManagementUrl(bot.id);
  const ownerOrAdmin = useOwnerOrAdmin();
  const teamName = useTeamName();
  const showsVault = useShowsBotVault();
  const placed = isPlaceId(bot.id);
  const shell = useTeamShell() && !placed;
  const sections = BOT_SECTIONS
    .filter((entry) => entry.id !== "slack" || slackUrl !== null)
    .filter((entry) => entry.id !== "channels" || (ownerOrAdmin === true && !placed))
    .filter((entry) => entry.id !== "visibility" || (!window.ogb && ownerOrAdmin === true && !teamName))
    .filter((entry) => entry.id !== "vault" || (showsVault && !placed))
    // A bot of another place: its voices and call service are its place's settings for every bot, on its own page.
    .filter((entry) => entry.id !== "voice" || !placed);
  // Connected apps load only once the person searches; their names find the Access section.
  const searchApps = useBotApps(bot, q !== "");
  const appNames = searchApps.apps.flatMap((app) => [app.label, app.slug]);
  const visibleSections = sections.filter((entry) => sectionMatches(entry, q, appNames));
  if (q) {
    const rank = (entry: typeof sections[number]) => {
      const label = sectionLabel(entry).toLowerCase();
      return label === q ? 0 : label.includes(q) ? 1 : 2;
    };
    sections.sort((a, b) => rank(a) - rank(b));
  }

  const { overview, overviewError, prompt, promptError } = useBotOverview(bot, {
    overview: section === "overview" && !simpleView,
    prompt: section === "overview" && !simpleView,
  });
  const history = useBotHistory(bot, section === "history" && !simpleView);

  useEffect(() => {
    if (collapsed) return;
    if (q) { setQuery(""); return; }
    dialogRef.current?.querySelector(`[data-bot-settings-section="${section}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [collapsed, section, q]);

  useEffect(() => {
    setQuery("");
  }, [bot.id]);

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    // Pulled in from the window's edge, or kept open there, it leaves the keyboard where the person is typing.
    if (!edgeShown(readEdgePull(), "right")) dialog?.focus();

    const onKey = (event: KeyboardEvent) => {
      const nested = dialog?.querySelector<HTMLElement>('[role="dialog"], [role="alertdialog"]');
      if (nested && nested.getClientRects().length > 0) return;
      // BotInstructionsDialog portals to document.body: a key pressed with focus outside this dialog is not ours.
      if (dialog && event.target instanceof Node && !dialog.contains(event.target)) return;
      // A popover or field inside that already handled this Escape keeps the panel open.
      if (event.key === "Escape" && !event.defaultPrevented && !imeComposing(event)) {
        event.preventDefault();
        dispatch({ type: "toggleSettings", open: false });
      }
    };

    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      previousFocus?.focus();
    };
  }, [dispatch]);

  const renderSectionBody = (id: (typeof BOT_SECTIONS)[number]["id"]) => {
    switch (id) {
      case "overview":
        return overview === null && overviewError ? (
          <div className="rounded-xl bg-card p-4 text-[13px] text-ink-secondary">{t("botSettings.overviewFailed")}</div>
        ) : (
          <OverviewSection
            overview={overview}
            refreshError={overview !== null && overviewError}
            prompt={prompt}
            promptError={promptError}
            onOpen={(target) => dispatch({ type: "toggleSettings", open: true, section: target })}
            onSetup={derived.canCoordinate && !bot.busy ? () => {
              dispatch({ type: "toggleSettings", open: false });
              dispatch({ type: "send", botId: bot.id, text: "/setup", threadId: bot.threadId });
            } : undefined}
          />
        );
      case "identity":
        return (
          <MovingIdentitySection
            bot={bot}
            patch={derived.patch}
            activeState={derived.activeState}
          />
        );
      case "soul":
        return <SoulSection bot={bot} patch={derived.patch} />;
      case "slack":
        return slackUrl ? <SlackSection managementUrl={slackUrl} /> : null;
      case "channels":
        return <ChatChannelsSection bot={bot} />;
      case "skills":
        return <SkillsSection key={bot.id} bot={bot} />;
      case "memory":
        return (
          <MemorySection
            key={bot.id}
            bot={bot}
            active={!collapsed && section === "memory"}
            onToggle={(enabled) => derived.patch({ memoryEnabled: enabled })}
          />
        );
      case "library":
        return <LibraryTab bot={bot} />;
      case "routines":
        return <RoutinesSection bot={bot} routines={derived.botRoutines} runs={state.routineRuns} />;
      case "access":
        return <AccessSection bot={bot} derived={derived} parts={placed ? PLACED_ACCESS : undefined} />;
      case "vault":
        return <VaultSettings key={bot.id} botId={bot.id} />;
      case "model":
        return <ModelSection bot={bot} />;
      case "permissions":
        return <PermissionsSection bot={bot} derived={derived} />;
      case "voice":
        return <VoiceSection bot={bot} derived={derived} />;
      case "visibility":
        return <VisibilitySection bot={bot} />;
      case "history":
        return history.rows === null && history.error ? (
          <div className="rounded-xl bg-card p-4 text-[13px] text-ink-secondary">{t("botSettings.historyFailed")}</div>
        ) : (
          <HistorySection
            bot={bot}
            rows={history.rows}
            refreshError={history.rows !== null && history.error}
            onRollback={history.requestRollback}
            rollingBack={history.rollingBack || !history.revision}
          />
        );
      case "usage":
        return <UsageSection bot={bot} />;
      default:
        return null;
    }
  };

  return (
    <>
      <aside
        ref={dialogRef}
        id={simpleView ? BOT_PANEL_ID : undefined}
        role="dialog"
        aria-labelledby="bot-settings-title"
        tabIndex={-1}
        data-bot-column={shell ? "" : undefined}
        className={sidePanelCls(overlay, shell ? "team" : simpleView ? "bot" : "advanced")}
      >
        {shell ? (
          <TeamBotPanel key={bot.id} bot={bot} derived={derived} linkedSection={linkedSection} onClose={() => dispatch({ type: "toggleSettings", open: false })} />
        ) : simpleView ? (
          <BotPanel
            key={bot.id}
            bot={bot}
            derived={derived}
            linkedSection={linkedSection}
            onClose={() => dispatch({ type: "toggleSettings", open: false })}
          />
        ) : <>
        <div {...dragProps} className="flex shrink-0 items-center justify-between gap-2 ps-4 pe-3 py-3">
          <span id="bot-settings-title" title={bot.name} className="truncate text-[17px] font-semibold leading-[22px] tracking-[-0.01em] text-ink">
            {bot.name}
          </span>
          <span className="flex shrink-0 items-center gap-1">
            <ShareBotButton bot={bot} className="flex size-8 items-center justify-center rounded-full text-ink-secondary hover:bg-control hover:text-ink touch:size-10" />
            <button
              type="button"
              onClick={() => dispatch({ type: "toggleSettings", open: false })}
              aria-label={t("botSettings.simple.close")}
              className="flex size-8 items-center justify-center rounded-full text-ink-secondary hover:bg-control hover:text-ink touch:size-10"
            >
              <X size={18} className="pointer-events-none" />
            </button>
          </span>
        </div>

        <div className="-mt-1.5 mb-3 shrink-0 px-4 empty:hidden"><LivesOnLine bot={bot} align="start" /></div>
        <div className="mx-4 mb-3 flex h-9 shrink-0 items-center gap-2 rounded-lg bg-ink/[0.06] ps-3 pe-1 focus-within:ring-2 focus-within:ring-focus touch:h-11">
          <Search size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />
          <input
            ref={searchRef}
            dir={query ? "auto" : undefined}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              dispatch({ type: "toggleSettings", open: true });
            }}
            onKeyDown={(e) => {
              if (imeComposing(e.nativeEvent)) return;
              if (e.key === "ArrowDown" || (e.key === "Enter" && q)) {
                e.preventDefault();
                const first = sectionButtons()[0];
                first?.focus();
                if (e.key === "Enter") first?.click();
                return;
              }
              if (e.key !== "Escape") return;
              e.preventDefault();
              e.stopPropagation();
              if (query) clearSearch();
              else dispatch({ type: "toggleSettings", open: false });
            }}
            placeholder={t("botSettings.search")}
            aria-label={t("botSettings.searchAria")}
            className="min-w-0 flex-1 bg-transparent text-[13px] text-ink placeholder:text-ink-secondary focus:outline-none"
          />
          {query && <button type="button" aria-label={t("settings.search.clear")} title={t("settings.search.clear")} onClick={clearSearch}
            className="flex size-7 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-ink/[0.06] hover:text-ink touch:size-10">
            <X size={15} aria-hidden="true" />
          </button>}
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto overscroll-contain pb-4">
          {visibleSections.length === 0 && (
            <div role="status" className="px-4 py-6 text-center text-[13px] leading-[18px] text-ink-secondary [overflow-wrap:anywhere]">
              {searchEmptyText(query.trim(), appSearchPhase(searchApps))}
            </div>
          )}
          {sections.map((entry) => {
            const { id, icon: Icon } = entry;
            const label = sectionLabel(entry);
            const matched = visibleSections.includes(entry);
            if (!matched && id !== "memory") return null;
            const open = !collapsed && section === id;
            return (
              <div
                key={id}
                data-bot-settings-section={id}
                className="shrink-0"
                hidden={!matched}
              >
                <button
                  type="button"
                  onClick={() => {
                    if (section === id && !collapsed) {
                      dispatch({ type: "toggleSettings", open: true });
                      return;
                    }
                    dispatch({ type: "toggleSettings", open: true, section: id });
                  }}
                  aria-expanded={open}
                  aria-controls={`bot-section-${id}`}
                  title={label}
                  onKeyDown={(event) => {
                    if (imeComposing(event.nativeEvent) || event.altKey || event.metaKey || event.ctrlKey) return;
                    if (event.key === "Escape" && query) { event.preventDefault(); clearSearch(); return; }
                    if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
                    event.preventDefault();
                    const buttons = sectionButtons();
                    const index = buttons.indexOf(event.currentTarget);
                    if (event.key === "ArrowUp" && index === 0) { searchRef.current?.focus(); return; }
                    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : index + (event.key === "ArrowDown" ? 1 : -1);
                    buttons[next]?.focus();
                  }}
                  className={cn(
                    "mx-2 flex min-h-10 w-[calc(100%-1rem)] items-center gap-3 rounded-lg px-2 text-start text-[14px] leading-5 text-ink touch:min-h-11",
                    open ? "bg-ink/[0.08] font-medium" : "hover:bg-ink/[0.06]",
                  )}
                >
                  <Icon size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />
                  <span className="min-w-0 flex-1 truncate">{label}</span>
                  <ChevronDown
                    size={14}
                    aria-hidden="true"
                    className={cn(
                      "shrink-0 text-ink-tertiary transition-transform motion-reduce:transition-none",
                      !open && "-rotate-90 rtl:rotate-90",
                    )}
                  />
                </button>
                <div id={`bot-section-${id}`} key={bot.id} hidden={!open} className={sidePanelSectionBodyCls}>
                  {(open || id === "memory") && renderSectionBody(id)}
                </div>
              </div>
            );
          })}
          {placed && (
            <button type="button" data-placed-open-there="" onClick={() => { dispatch({ type: "toggleSettings", open: false }); openPlacedBotThere(bot.id); }}
              className="flex w-full shrink-0 items-center gap-2.5 px-4 py-2.5 text-left text-[14px] text-ink-secondary hover:bg-control/40 hover:text-ink">
              <ExternalLink size={15} className="shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">{placedWords(bot.id, "openThere")}</span>
            </button>
          )}
        </div>
        </>}
      </aside>
      <HistoryRollbackDialog history={history} returnFocusRef={dialogRef} />
    </>
  );
}
