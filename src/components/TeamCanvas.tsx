import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { ArrowRight, BookOpen, Brain, Crown, MessageCircle, Minus, Monitor, MoreHorizontal, Network, Pencil, Plus, Trash2, SlidersHorizontal, UserPlus, Users } from "lucide-react";
import { api, openBot, type AppState, type Bot } from "@/state/store";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { teamBotName, useTeamPeople } from "@/state/team-people";
import { useShowThreads } from "@/lib/thread-preferences";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { teamMapStatus, type TeamMapEdge, type TeamMapSection } from "@/lib/team-map";
import { COMPUTER_DRAG_TYPE, fitTeams, layoutTeams, orderBots, parseBotOrders, parsePositions, reorderBot, teamSize, zoomAt, type Point, type View } from "@/lib/team-canvas";
import { bestColumns, polylinePath, teamGeometry, type TeamGeometry } from "@/lib/team-canvas-computers";
import { botCardBoxes, handoffLines } from "@/lib/team-canvas-handoffs";
import { departmentLinkLines, linkLabelSpot } from "@/lib/team-canvas-dept-links";
import { chainRows, chiefLeads, chiefLines, layoutChain, type ChiefLead } from "@/lib/team-canvas-chiefs";
import { TeamCanvasChiefLabels, TeamCanvasChiefLines } from "./TeamCanvasChiefLines";
import { activeDepartmentLinks, crossDepartmentEdge, departmentPairKey } from "@/lib/cross-dept-handoff";
import { deptLinkLabel, deptLinkLabelSize, TeamCanvasDeptLinkLabels, TeamCanvasDeptLinks } from "./TeamCanvasDeptLinks";
import type { DepartmentCoordination } from "../../shared/departments";
import { inChargeOf } from "../../shared/department-reach";
import { botOwner } from "../../shared/bot-owner";
import { teamComputersFor, type ShownFrame } from "@/lib/map-computers";
import { browsingSiteOf, openBotBrowser } from "@/lib/map-browsing";
import { activityPreview, botEngine } from "@/lib/failed-turn";
import { computerStepLine } from "@/lib/computer-step";
import type { MapComputer, MapComputerState } from "../../shared/map-computer";
import { BotAvatar } from "./Avatar";
import { ComputerNode } from "./ComputerNode";
import { InstanceProviderMark, ProviderMark } from "./ProviderIcons";
import { openBotSettings } from "./bot-panel/panel-link";

type Gesture = {
  id: number;
  start: Point;
  view: View;
  positions: Record<string, Point>;
  moved: boolean;
} & ({ kind: "pan" } | { kind: "team"; key: string; origin: Point } | { kind: "bot"; bot: Bot } | { kind: "lead"; bot: Bot });

const iconButton = "flex size-9 shrink-0 items-center justify-center rounded-lg text-ink-secondary hover:bg-control hover:text-ink focus-visible:outline-2 focus-visible:outline-accent";
const menuButton = "flex w-full items-center gap-2 rounded-lg px-3 py-2.5 text-left text-[12px] text-ink-secondary hover:bg-control hover:text-ink";

function BotCard({ bot, selected, moving, connected, tagged = false, sent, browsing, onComputer, onArrange, leadable = false }: {
  bot: Bot;
  selected: boolean;
  moving: boolean;
  connected: boolean;
  tagged?: boolean;
  /** Set while a message just sent from the map acknowledges this card; a new value restarts it. */
  sent?: number;
  /** The site the bot's built-in browser shows while it works; it takes the card's status line. */
  browsing?: string;
  onComputer?: (bot: Bot) => void;
  onArrange?: (bot: Bot, delta: number) => void;
  /** A Chief of Staff the viewer may put in charge of another department by dragging from its card. */
  leadable?: boolean;
}) {
  const dispatch = useStoreDispatch();
  const showThreads = useShowThreads();
  const status = teamMapStatus(bot, browsing);
  const name = teamBotName(bot, useTeamPeople());
  const instance = useStoreSelector((state) => state.instances.find((item) => item.instanceId === bot.modelSelection.instanceId));
  const model = instance?.models.options.find((item) => item.id === bot.modelSelection.model)?.label ?? bot.modelSelection.model;
  return <article className={cn("relative h-[126px] w-[236px] shrink-0 rounded-xl border bg-card shadow-sm transition-colors",
    selected ? "border-accent/60 ring-1 ring-accent/15" : connected ? "border-accent/40" : "border-hairline/50 hover:border-ink-secondary/40", tagged && "border-accent ring-4 ring-accent/25", moving && "opacity-35")}>
    {sent !== undefined && <span key={sent} data-sent-highlight aria-hidden className="pointer-events-none absolute -inset-px animate-sent-border rounded-xl border-2 border-accent" />}
    <button data-bot-id={bot.id} aria-label={t("canvas.editBot", { name })}
      onClick={() => openBotSettings(dispatch, "identity", { botId: bot.id })}
      title={onArrange ? t("canvas.reorderHint") : undefined}
      onKeyDown={(event) => {
        if (!onArrange || !event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
        event.preventDefault(); event.stopPropagation();
        onArrange(bot, event.key === "ArrowUp" ? -1 : 1);
      }}
      className="flex h-[82px] w-full cursor-grab items-center gap-3 rounded-t-xl px-4 text-left active:cursor-grabbing focus-visible:outline-2 focus-visible:outline-accent">
      <BotAvatar bot={bot} size={38} motion="none" motionKey={0} animated={false} />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5"><span className="truncate text-[14px] font-semibold">{name}</span>
          {bot.chiefOfStaff && <Crown size={12} className="shrink-0 text-warning" aria-label={t("chat.chiefOfStaff")} />}</span>
        <span className="mt-1 block truncate text-[11px] text-ink-secondary">{bot.title || (bot.chiefOfStaff ? t("chat.chiefOfStaff") : t("canvas.bot"))}</span>
      </span>
    </button>
    <div className="flex h-[43px] items-center gap-1 border-t border-hairline/30 px-2">
      <button className={cn(iconButton, "size-8")} aria-label={t("canvas.openBotChat", { name: bot.name })} title={t("canvas.openChat")}
        onClick={() => openBot(dispatch, bot, showThreads)}><MessageCircle size={13} /></button>
      {status.browsing
        ? <button data-browsing-status aria-label={t("canvas.browsingOpen", { name, site: status.browsing })} title={t("canvas.browsingOpen", { name, site: status.browsing })}
          onClick={(event) => openBotBrowser(dispatch, bot, showThreads, event.currentTarget, event.detail === 0)}
          className="flex h-8 min-w-0 items-center gap-1.5 rounded-md px-1 text-[10px] text-ink-secondary hover:bg-control hover:text-ink focus-visible:outline-2 focus-visible:outline-accent">
          <span className="size-1.5 shrink-0 rounded-full bg-success" />
          <span className="truncate">{status.label}</span>
        </button>
        : status.tone !== "idle" && <span className="flex items-center gap-1.5 text-[10px] text-ink-secondary" title={status.label}>
          <span className={cn("size-1.5 rounded-full", status.tone === "success" ? "bg-success" : status.tone === "warning" ? "bg-warning" : status.tone === "danger" ? "bg-danger" : "bg-ink-secondary/35")} />
          {status.label}
        </span>}
      {selected && onComputer && <button className={cn(iconButton, "size-8")} aria-label={t("canvas.botComputer", { name: bot.name })} title={t("computer.tab.computer")}
        onClick={() => onComputer(bot)}><Monitor size={13} /></button>}
      <button aria-label={t("canvas.changeModel", { name: bot.name })} title={`${t("canvas.defaultModel")}: ${model}`}
        onClick={() => openBotSettings(dispatch, "model", { botId: bot.id })}
        className="ml-auto flex h-8 min-w-0 max-w-[130px] items-center gap-1.5 rounded-md px-2 text-[10px] text-ink-secondary hover:bg-control hover:text-ink focus-visible:outline-2 focus-visible:outline-accent">
        <span className="flex size-3.5 shrink-0 items-center justify-center">{instance
          ? <InstanceProviderMark instance={instance} size={13} />
          : <ProviderMark driverKind="" size={13} />}</span>
        <span className="truncate">{model || t("canvas.defaultModel")}</span>
      </button>
    </div>
    {leadable && <button type="button" data-lead-handle={bot.id} aria-label={t("canvas.lead.handle", { name })} title={t("canvas.lead.handleHint", { name })}
      onClick={() => openBotSettings(dispatch, "permissions", { botId: bot.id, page: "chiefteams" })}
      className="absolute -bottom-[11px] left-1/2 z-10 flex size-[22px] -translate-x-1/2 cursor-grab items-center justify-center rounded-full border border-hairline/60 bg-panel text-ink-secondary shadow-xs hover:border-accent/60 hover:text-ink focus-visible:outline-2 focus-visible:outline-focus touch:size-8 touch:-bottom-4"><Plus size={12} aria-hidden="true" /></button>}
  </article>;
}

const NO_EDGES: TeamMapEdge[] = [];
const NO_COMPUTERS: MapComputer[] = [];
/** The longest the teams stay hidden while the saved layout and the computers beside them are still on their way. */
const SETTLE_LIMIT_MS = 1_500;

/** What the bot is doing right now, in one line: its newest tool step in the open thread, else the working thread's title. */
function currentActivity(bot: Bot | undefined, instances: AppState["instances"]): string | undefined {
  if (!bot?.busy) return undefined;
  const open = bot.tasks?.find((task) => task.threadId === bot.threadId);
  const last = !open || open.busy ? bot.messages.findLast((message) => message.kind === "activity" && message.tool) : undefined;
  if (last?.tool) return computerStepLine(last.tool) ?? activityPreview(last.tool, botEngine(bot, instances), last.dataResult);
  return bot.tasks?.find((task) => task.busy && task.threadId !== bot.threadId && task.title.trim())?.title;
}

export function TeamCanvas({ sections, canManage, onMove, onInstructions, onMemory, onEditTeam, onPeople, onDefaults, leads, onDeleteTeam, onComputer, onComputerDrop, onTeamComputer, teamComputers = {}, connectedBotIds = [], computers = NO_COMPUTERS, computerFrames = {}, onOpenComputer, taggedBotIds = [], browsingSites = {}, sent, bottomInset = 0, settling = false, edges = NO_EDGES, coordination, onLead }: {
  sections: TeamMapSection<Bot>[];
  canManage: boolean;
  onMove: (bot: Bot, destination: string) => Promise<boolean | void>;
  onInstructions: (key: string, label: string) => void;
  onMemory?: (key: string, label: string) => void;
  onEditTeam: (section: string, rename?: boolean) => void;
  onPeople?: (section: string) => void;
  onDefaults?: (section: string) => void;
  /** Whether the viewer is a Lead of this department: a Lead manages its people, bots and brief, and nothing else here. */
  leads?: (section: string) => boolean;
  onDeleteTeam: (section: string) => void;
  isEmpty: (section: string) => boolean;
  onComputer?: (bot: Bot) => void;
  onComputerDrop?: (resourceId: string, sectionKey: string) => void;
  onTeamComputer?: (sectionKey: string) => void;
  teamComputers?: Record<string, { name: string; state?: string }>;
  connectedBotIds?: string[];
  /** Computers drawn beside their bots; empty hides them and keeps the usual layout. */
  computers?: MapComputer[];
  computerFrames?: Record<string, ShownFrame>;
  onOpenComputer?: (computer: MapComputer) => void;
  /** Bots a message being typed on the map will go to. */
  taggedBotIds?: string[];
  /** Bot id to the site its built-in browser shows. */
  browsingSites?: Readonly<Record<string, string>>;
  /** Bots a message from the map just went to; `key` changes with every send. */
  sent?: { botIds: string[]; key: number } | null;
  /** Height covered at the bottom (the map composer): fitting keeps the teams above it. */
  bottomInset?: number;
  /** Something that changes the layout, such as the computers drawn beside the bots, is still loading. */
  settling?: boolean;
  /** Who hands work to whom: each one is drawn as a line between the two cards. */
  edges?: TeamMapEdge[];
  coordination?: DepartmentCoordination;
  /** Puts a Chief of Staff in charge of a department, or takes it off one. */
  onLead?: (botId: string, department: string, lead: boolean) => void;
}) {
  const state = useStoreSelector((store) => ({
    bots: store.bots,
    selectedId: store.selectedId,
    settingsOpen: store.settingsOpen,
    computerStarts: store.computerStarts,
    instances: store.instances,
  }), sameFields);
  const viewport = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const suppressClick = useRef(false);
  const keyboardFocus = useRef(false);
  const storageKey = useRef<string | null>(null);
  const [positions, setPositions] = useState<Record<string, Point>>({});
  const [botOrders, setBotOrders] = useState<Record<string, string[]>>({});
  const [view, setView] = useState<View>({ x: 40, y: 40, scale: 1 });
  const [dragged, setDragged] = useState<{ bot: Bot; point: Point } | null>(null);
  const [leading, setLeading] = useState<{ bot: Bot; from: Point; to: Point } | null>(null);
  const [dropKey, setDropKey] = useState<string | null>(null);
  const [computerDropKey, setComputerDropKey] = useState<string | null>(null);
  const [insertion, setInsertion] = useState<{ botId: string; after: boolean } | null>(null);
  const [moving, setMoving] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [layoutLoaded, setLayoutLoaded] = useState(false);
  const [menuAbove, setMenuAbove] = useState<string | null>(null);
  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 });
  const [settleLimitReached, setSettleLimitReached] = useState(false);
  const [settled, setSettled] = useState(false);
  const ready = settled || settleLimitReached || (layoutLoaded && !settling);
  if (ready && !settled) setSettled(true);
  const geometries = useMemo<Array<TeamGeometry | null>>(() => sections.map((section) => {
    if (!computers.length) return null;
    const order = Object.hasOwn(botOrders, section.key) ? botOrders[section.key] : [];
    const chiefs = orderBots(section.chiefs, order), members = orderBots(section.members, order);
    return teamGeometry({ chiefs, members }, teamComputersFor(section.key, [...chiefs, ...members].map((bot) => bot.id), computers));
  }), [sections, computers, botOrders]);
  const columnsFor = useMemo(() => {
    if (!geometries.some(Boolean)) return undefined;
    const sizes = geometries.map((geometry, index) => geometry ?? teamSize(sections[index]));
    // Rounded so a small window resize never reshuffles the teams.
    return { sizes, columns: bestColumns(sizes, { width: Math.round(viewportSize.width / 200) * 200, height: Math.round(viewportSize.height / 200) * 200 }) };
  }, [geometries, sections, viewportSize]);
  const chiefLeadList = useMemo(() => chiefLeads(sections), [sections]);
  const chain = useMemo(() => chainRows(sections.map((section) => section.key), chiefLeadList), [sections, chiefLeadList]);
  const chained = chain !== null && Object.keys(positions).length === 0;
  const tiles = useMemo(() => chain && chained
    ? layoutChain(sections.map((section) => section.key), sections.map((section, index) => geometries[index] ?? teamSize(section)), chain)
    : layoutTeams(sections, positions, columnsFor), [sections, positions, columnsFor, geometries, chain, chained]);
  const cardBoxes = useMemo(() => botCardBoxes(sections, tiles, geometries, botOrders), [sections, tiles, geometries, botOrders]);
  const handoffs = useMemo(() => handoffLines(edges, cardBoxes), [edges, cardBoxes]);
  const chiefPaths = useMemo(() => chiefLines(chiefLeadList, tiles, cardBoxes, new Set(sections.flatMap((section, index) => geometries[index] ? [section.key] : []))), [chiefLeadList, tiles, cardBoxes, sections, geometries]);
  const deptLinks = useMemo(() => {
    const led = new Set(chiefLeadList.map((lead) => departmentPairKey(lead.from, lead.to)));
    return departmentLinkLines(sections, tiles, coordination, state.bots).filter((line) => !led.has(departmentPairKey(line.from, line.to)));
  }, [sections, tiles, coordination, state.bots, chiefLeadList]);
  const liveDeptLinks = useMemo(() => activeDepartmentLinks(edges, state.bots), [edges, state.bots]);
  const placedDeptLinks = useMemo(() => deptLinks.map((line) => {
    const others = [...handoffs.map((handoff) => handoff.path), ...deptLinks.filter((other) => other !== line).map((other) => other.path)];
    const size = deptLinkLabelSize(deptLinkLabel(line, liveDeptLinks), liveDeptLinks.has(departmentPairKey(line.from, line.to)));
    return { ...line, label: linkLabelSpot(line, size, others, tiles) };
  }), [deptLinks, handoffs, liveDeptLinks, tiles]);
  const linkedPairs = useMemo(() => new Set(deptLinks.map((line) => departmentPairKey(line.from, line.to))), [deptLinks]);
  const current = useRef({ view, positions, tiles, selectedId: state.selectedId, settingsOpen: state.settingsOpen, bottomInset });
  current.current = { view, positions, tiles, selectedId: state.selectedId, settingsOpen: state.settingsOpen, bottomInset };

  // Keyed to the workspace's identity, so switching hosted workspaces never shares a layout.
  useEffect(() => {
    let active = true;
    void api("/.well-known/openmausbot/environment", { signal: AbortSignal.timeout(5_000) }).then((environment) => {
      if (!active || typeof environment.environmentId !== "string") return;
      storageKey.current = `omb-team-canvas:${environment.environmentId}`;
      try {
        const saved = parsePositions(localStorage.getItem(storageKey.current));
        setPositions((previous) => ({ ...saved, ...previous }));
        setBotOrders(parseBotOrders(localStorage.getItem(`${storageKey.current}:bot-order`)));
      } catch {}
    }).catch(() => {}).finally(() => { if (active) setLayoutLoaded(true); });
    return () => { active = false; };
  }, []);

  const savePositions = (next: Record<string, Point>) => {
    setPositions(next);
    if (!storageKey.current) return;
    try {
      localStorage.setItem(storageKey.current, JSON.stringify(Object.fromEntries(sections
        .filter((section) => Object.hasOwn(next, section.key)).map((section) => [section.key, next[section.key]]))));
    } catch {}
  };
  const personalOrder = (key: string) => Object.hasOwn(botOrders, key) ? botOrders[key] : [];
  const saveBotOrder = (section: TeamMapSection<Bot>, lane: Bot[], bot: Bot, index: number) => {
    const next = { ...botOrders, [section.key]: [
      ...reorderBot(lane, bot.id, index),
      ...orderBots(bot.chiefOfStaff ? section.members : section.chiefs, personalOrder(section.key)).map((item) => item.id),
    ] };
    setBotOrders(next);
    if (storageKey.current) {
      try { localStorage.setItem(`${storageKey.current}:bot-order`, JSON.stringify(next)); }
      catch {}
    }
    setAnnouncement(t("canvas.arrangedBot", { name: bot.name, team: section.name }));
  };
  const arrangeBot = (bot: Bot, delta: number) => {
    const section = sections.find((item) => item.key === (bot.section?.trim() ?? ""));
    if (!section) return;
    const lane = orderBots(bot.chiefOfStaff ? section.chiefs : section.members, personalOrder(section.key));
    saveBotOrder(section, lane, bot, lane.findIndex((item) => item.id === bot.id) + delta);
  };
  const placedTiles = () => chained ? Object.fromEntries(tiles.map(({ key, x, y }) => [key, { x, y }])) : positions;
  const canLead = (bot: Bot, department: string) => department !== (bot.section?.trim() ?? "") && !inChargeOf(bot, department);
  const removeLead = canManage && onLead ? (lead: ChiefLead) => onLead(lead.botId, lead.to, false) : undefined;
  const fittedView = useRef<View | null>(null);
  const fit = useCallback(() => {
    const bounds = viewport.current?.getBoundingClientRect();
    if (!bounds) return;
    const next = fitTeams(current.current.tiles, bounds.width, Math.max(200, bounds.height - current.current.bottomInset));
    fittedView.current = next;
    setView(next);
  }, []);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettleLimitReached(true), SETTLE_LIMIT_MS);
    return () => window.clearTimeout(timer);
  }, []);
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const first = element.getBoundingClientRect();
    let previousSize = { width: first.width, height: first.height };
    setViewportSize(previousSize);
    const observer = new ResizeObserver(() => {
      const bounds = element.getBoundingClientRect();
      if (bounds.width === previousSize.width && bounds.height === previousSize.height) return;
      setViewportSize({ width: bounds.width, height: bounds.height });
      if (!previousSize.width || !previousSize.height || (!current.current.settingsOpen && current.current.view === fittedView.current)) fit();
      else {
        const card = current.current.settingsOpen ? [...element.querySelectorAll<HTMLElement>("[data-bot-id]")]
          .find((node) => node.dataset.botId === current.current.selectedId)?.getBoundingClientRect() : undefined;
        const dx = card ? bounds.width / 2 - (card.left - bounds.left + card.width / 2) : (bounds.width - previousSize.width) / 2;
        const dy = card ? bounds.height / 2 - (card.top - bounds.top + card.height / 2) : (bounds.height - previousSize.height) / 2;
        const shown = current.current.view, next = { ...shown, x: shown.x + dx, y: shown.y + dy };
        const showsWholeMapOnceSettingsClose = shown === fittedView.current;
        if (showsWholeMapOnceSettingsClose) fittedView.current = next;
        current.current.view = next;
        setView(next);
      }
      previousSize = { width: bounds.width, height: bounds.height };
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [fit]);
  const teamSizes = JSON.stringify(tiles.map(({ key, width, height }) => [key, width, height]));
  const measured = viewportSize.width > 0 && viewportSize.height > 0;
  const chainShape = chained ? JSON.stringify(chain) : null;
  useLayoutEffect(() => { fit(); }, [fit, teamSizes, layoutLoaded, ready, measured]);
  useLayoutEffect(() => { if (chainShape !== null) fit(); }, [fit, chainShape]);
  useEffect(() => {
    const open = viewport.current?.querySelector<HTMLDetailsElement>("details[open]");
    const bounds = viewport.current?.getBoundingClientRect();
    if (open && bounds) setMenuAbove(open.getBoundingClientRect().bottom > bounds.bottom - 210 * view.scale
      ? open.closest<HTMLElement>("[data-team-key]")?.dataset.teamKey ?? null : null);
  }, [view, teamSizes]);

  useEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      if ((event.target as HTMLElement).closest("details[open]")) return;
      event.preventDefault();
      if (gesture.current) return;
      const previous = current.current.view;
      const bounds = element.getBoundingClientRect();
      if (event.ctrlKey || event.metaKey) {
        const scale = Math.min(1.5, Math.max(0.3, previous.scale * Math.exp(-event.deltaY * 0.006)));
        setView(zoomAt(previous, scale, { x: event.clientX - bounds.left, y: event.clientY - bounds.top }));
      } else {
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? bounds.height : 1;
        setView({ ...previous, x: previous.x - event.deltaX * unit, y: previous.y - event.deltaY * unit });
      }
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, []);

  const start = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary || gesture.current) return;
    const element = event.target as HTMLElement;
    const leadId = element.closest<HTMLElement>("[data-lead-handle]")?.dataset.leadHandle;
    const botId = leadId ?? element.closest<HTMLElement>("[data-bot-id]")?.dataset.botId;
    const teamKey = element.closest<HTMLElement>("[data-arrange-team]")?.dataset.arrangeTeam;
    const bot = botId ? sections.flatMap((section) => [...section.chiefs, ...section.members]).find((item) => item.id === botId) : undefined;
    if (!bot && teamKey === undefined && element.closest("button, details, a, input, [data-team-key]")) return;
    if (bot && (moving || !layoutLoaded)) return;
    if (teamKey !== undefined && !layoutLoaded) return;
    const common = { id: event.pointerId, start: { x: event.clientX, y: event.clientY }, view, positions: teamKey === undefined ? positions : placedTiles(), moved: false };
    const tile = teamKey === undefined ? undefined : tiles.find((item) => item.key === teamKey);
    gesture.current = bot ? { ...common, kind: leadId ? "lead" : "bot", bot } : tile ? { ...common, kind: "team", key: tile.key, origin: tile } : { ...common, kind: "pan" };
    suppressClick.current = false;
    // Capture only after the drag threshold: capturing earlier retargets a plain click to the canvas.
  };
  const destinationAt = (x: number, y: number) => {
    const section = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-team-key]");
    return section && viewport.current?.contains(section) ? section.dataset.teamKey ?? null : null;
  };
  const insertionAt = (bot: Bot, y: number) => {
    const section = sections.find((item) => item.key === (bot.section?.trim() ?? ""));
    if (!section) return null;
    const lane = orderBots(bot.chiefOfStaff ? section.chiefs : section.members, personalOrder(section.key));
    const remaining = lane.filter((item) => item.id !== bot.id);
    const cards = [...(viewport.current?.querySelectorAll<HTMLElement>("[data-bot-id]") ?? [])];
    const index = remaining.findIndex((item) => {
      const bounds = cards.find((card) => card.dataset.botId === item.id)?.closest("article")?.getBoundingClientRect();
      return bounds ? y < bounds.top + bounds.height / 2 : false;
    });
    return { section, lane, remaining, index: index < 0 ? remaining.length : index };
  };
  const move = (event: ReactPointerEvent<HTMLDivElement>) => {
    const active = gesture.current;
    if (!active || active.id !== event.pointerId) return;
    if (event.buttons === 0) { finish(event, true); return; }
    const dx = event.clientX - active.start.x, dy = event.clientY - active.start.y;
    if (!active.moved && Math.hypot(dx, dy) < 5) return;
    active.moved = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    if (active.kind === "pan") setView({ ...active.view, x: active.view.x + dx, y: active.view.y + dy });
    if (active.kind === "team") setPositions({ ...active.positions, [active.key]: { x: active.origin.x + dx / view.scale, y: active.origin.y + dy / view.scale } });
    if (active.kind === "lead") {
      const bounds = event.currentTarget.getBoundingClientRect(), destination = destinationAt(event.clientX, event.clientY);
      setLeading({ bot: active.bot, from: { x: active.start.x - bounds.left, y: active.start.y - bounds.top }, to: { x: event.clientX - bounds.left, y: event.clientY - bounds.top } });
      setDropKey(destination !== null && canLead(active.bot, destination) ? destination : null);
    }
    if (active.kind === "bot") {
      const bounds = event.currentTarget.getBoundingClientRect();
      setDragged({ bot: active.bot, point: { x: event.clientX - bounds.left, y: event.clientY - bounds.top } });
      const destination = destinationAt(event.clientX, event.clientY);
      const sameTeam = destination === (active.bot.section?.trim() ?? "");
      setDropKey(sameTeam || canManage ? destination : null);
      const position = sameTeam ? insertionAt(active.bot, event.clientY) : null;
      const anchor = position?.remaining[position.index] ?? position?.remaining.at(-1);
      setInsertion(position && anchor ? { botId: anchor.id, after: position.index === position.remaining.length } : null);
    }
  };
  const finish = (event?: ReactPointerEvent<HTMLDivElement>, cancelled = false) => {
    const active = gesture.current;
    if (!active || (event && active.id !== event.pointerId)) return;
    gesture.current = null;
    suppressClick.current = active.moved;
    window.setTimeout(() => { suppressClick.current = false; }, 0);
    setDragged(null);
    setLeading(null);
    setDropKey(null);
    setInsertion(null);
    if (viewport.current?.hasPointerCapture(active.id)) viewport.current.releasePointerCapture(active.id);
    if (cancelled) { setPositions(active.positions); setView(active.view); return; }
    if (!active.moved) return;
    if (active.kind === "team" && event) savePositions({ ...active.positions, [active.key]: {
      x: active.origin.x + (event.clientX - active.start.x) / active.view.scale,
      y: active.origin.y + (event.clientY - active.start.y) / active.view.scale,
    } });
    if (active.kind === "lead" && event) {
      const destination = destinationAt(event.clientX, event.clientY);
      if (destination !== null && canLead(active.bot, destination)) onLead?.(active.bot.id, destination, true);
      return;
    }
    if (active.kind === "bot" && event) {
      const destination = destinationAt(event.clientX, event.clientY);
      if (destination === null) return;
      if (destination === (active.bot.section?.trim() ?? "")) {
        const position = insertionAt(active.bot, event.clientY);
        if (position) saveBotOrder(position.section, position.lane, active.bot, position.index);
        return;
      }
      if (!canManage) return;
      setMoving(active.bot.id);
      setAnnouncement(t("canvas.reviewMove", { name: active.bot.name, team: destination || t("settings.section.general") }));
      void onMove(active.bot, destination).then((moved) => {
        setAnnouncement(moved === false ? t("canvas.moveCancelled") : t("canvas.moved", { name: active.bot.name, team: destination || t("settings.section.general") }));
      }).catch((error: unknown) => {
        setAnnouncement(error instanceof Error ? error.message : String(error));
      }).finally(() => setMoving(null));
    }
  };
  const zoom = (factor: number) => {
    const bounds = viewport.current?.getBoundingClientRect();
    if (bounds) setView(zoomAt(view, Math.max(0.3, Math.min(1.5, view.scale * factor)), { x: bounds.width / 2, y: bounds.height / 2 }));
  };
  const botById = new Map(sections.flatMap((section) => [...section.chiefs, ...section.members]).map((bot) => [bot.id, bot] as const));
  const computerById = new Map(computers.map((computer) => [computer.id, computer] as const));
  const shownState = (computer: MapComputer): MapComputerState => {
    const users = computer.botIds.flatMap((id) => botById.get(id) ?? []);
    if (computer.state === "idle" && users.some((bot) => bot.busy)) return "working";
    if (computer.state !== "working" && users.some((bot) => state.computerStarts[bot.id])) return "starting";
    return computer.state;
  };
  const dropSection = sections.find((section) => section.key === dropKey);
  const dropHint = computerDropKey !== null ? t("canvas.assignComputer", { team: sections.find((section) => section.key === computerDropKey)?.name ?? computerDropKey })
    : leading && dropSection ? t("canvas.lead.drop", { name: leading.bot.name, team: dropSection.name })
    : dragged && dropSection ? (dragged.bot.section?.trim() ?? "") === dropSection.key
      ? t("canvas.arrangeBot", { name: dragged.bot.name, team: dropSection.name }) : t("canvas.moveBot", { name: dragged.bot.name, team: dropSection.name })
      : null;

  return <div ref={viewport} role="region" aria-label={t("canvas.region")} tabIndex={0} data-team-canvas
    className="relative min-h-0 flex-1 touch-none select-none overflow-clip outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/40"
    style={{ backgroundImage: "radial-gradient(circle, color-mix(in srgb, var(--color-ink-secondary) 18%, transparent) 1px, transparent 1px)", backgroundSize: `${24 * view.scale}px ${24 * view.scale}px`, backgroundPosition: `${view.x}px ${view.y}px` }}
    onPointerDown={start} onPointerMove={move} onPointerUp={(event) => finish(event)} onPointerCancel={(event) => finish(event, true)}
    onDragOver={(event) => {
      if (!canManage || !onComputerDrop || !event.dataTransfer.types.includes(COMPUTER_DRAG_TYPE)) return;
      const target = (event.target as HTMLElement).closest<HTMLElement>("[data-team-key]");
      const key = target && event.currentTarget.contains(target) ? target.dataset.teamKey ?? null : null;
      setComputerDropKey(key);
      if (key !== null) { event.preventDefault(); event.dataTransfer.dropEffect = "link"; }
    }}
    onDragLeave={(event) => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setComputerDropKey(null);
    }}
    onDrop={(event) => {
      setComputerDropKey(null);
      if (!canManage || !onComputerDrop || !event.dataTransfer.types.includes(COMPUTER_DRAG_TYPE)) return;
      const target = (event.target as HTMLElement).closest<HTMLElement>("[data-team-key]");
      const key = target && event.currentTarget.contains(target) ? target.dataset.teamKey : undefined;
      const resourceId = event.dataTransfer.getData(COMPUTER_DRAG_TYPE);
      if (key === undefined || !sections.some((section) => section.key === key) || !resourceId) return;
      event.preventDefault();
      onComputerDrop(resourceId, key);
    }}
    onDragEnd={() => setComputerDropKey(null)}
    onPointerDownCapture={(event) => {
      keyboardFocus.current = false;
      if (!(event.target as HTMLElement).closest("details")) event.currentTarget.querySelectorAll("details[open]").forEach((element) => element.removeAttribute("open"));
    }}
    onKeyDownCapture={(event) => { if (event.key === "Tab") keyboardFocus.current = true; }}
    onPointerLeave={() => { if (gesture.current && !gesture.current.moved) finish(undefined, true); }}
    onLostPointerCapture={() => { if (gesture.current) finish(undefined, true); }}
    onFocusCapture={(event) => {
      if (!keyboardFocus.current || !(event.target instanceof HTMLElement) || !event.target.closest("[data-canvas-world]")) return;
      const bounds = event.currentTarget.getBoundingClientRect(), target = event.target.getBoundingClientRect();
      const dx = target.left < bounds.left + 16 ? bounds.left + 16 - target.left : target.right > bounds.right - 16 ? bounds.right - 16 - target.right : 0;
      const dy = target.top < bounds.top + 16 ? bounds.top + 16 - target.top : target.bottom > bounds.bottom - 70 ? bounds.bottom - 70 - target.bottom : 0;
      if (dx || dy) setView((previous) => ({ ...previous, x: previous.x + dx, y: previous.y + dy }));
    }}
    onClickCapture={(event) => { if (suppressClick.current) { suppressClick.current = false; event.preventDefault(); event.stopPropagation(); } }}
    onKeyDown={(event) => {
      if (event.key === "Escape") { finish(undefined, true); event.currentTarget.querySelectorAll("details[open]").forEach((element) => {
        element.querySelector("summary")?.focus({ preventScroll: true });
        element.removeAttribute("open");
      }); }
      if (event.target !== event.currentTarget) return;
      const directions: Record<string, Point> = { ArrowLeft: { x: 60, y: 0 }, ArrowRight: { x: -60, y: 0 }, ArrowUp: { x: 0, y: 60 }, ArrowDown: { x: 0, y: -60 } };
      const delta = directions[event.key];
      if (delta) { event.preventDefault(); setView({ ...view, x: view.x + delta.x, y: view.y + delta.y }); }
      if (event.key === "+" || event.key === "=") { event.preventDefault(); zoom(1.2); }
      if (event.key === "-") { event.preventDefault(); zoom(1 / 1.2); }
      if (event.key === "0") { event.preventDefault(); fit(); }
    }}>
    <div data-canvas-world className="absolute left-0 top-0 origin-top-left" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`, visibility: ready ? undefined : "hidden" }}>
      {sections.map((section, index) => {
        const tile = tiles[index];
        const geometry = geometries[index];
        const hierarchy = section.chiefs.length > 0 && section.members.length > 0;
        const dropping = computerDropKey === section.key || (leading && dropKey === section.key) || (dragged && dropKey === section.key && (dragged.bot.section?.trim() ?? "") !== section.key);
        const computer = Object.hasOwn(teamComputers, section.key) ? teamComputers[section.key] : undefined;
        const renderBot = (bot: Bot) => <div key={bot.id} className="relative">
          {insertion?.botId === bot.id && <div className={cn("pointer-events-none absolute inset-x-1 h-0.5 rounded bg-accent", insertion.after ? "-bottom-[9px]" : "-top-[9px]")} />}
          <BotCard bot={bot} selected={state.selectedId === bot.id && state.settingsOpen} moving={dragged?.bot.id === bot.id || moving === bot.id}
            connected={connectedBotIds.includes(bot.id)} tagged={taggedBotIds.includes(bot.id)} sent={sent?.botIds.includes(bot.id) ? sent.key : undefined} browsing={browsingSiteOf(bot, browsingSites)} onComputer={onComputer} onArrange={layoutLoaded ? arrangeBot : undefined}
            leadable={canManage && onLead !== undefined && sections.length > 1 && bot.chiefOfStaff === true && !botOwner(bot)} />
        </div>;
        return <section key={section.key} data-team-key={section.key} aria-label={t("canvas.teamRegion", { name: section.name })}
          className={cn("absolute rounded-2xl border bg-panel/90 shadow-sm has-[details[open]]:z-20 data-[computer-dropping=true]:border-accent data-[computer-dropping=true]:ring-2 data-[computer-dropping=true]:ring-accent/25", dropping ? "border-accent ring-2 ring-accent/25" : "border-hairline/50")}
          style={{ left: tile.x, top: tile.y, width: tile.width, height: tile.height }}>
          <header className="flex h-16 items-center gap-2 px-5">
            <button data-arrange-team={section.key} disabled={!layoutLoaded} aria-label={t("canvas.arrange", { name: section.name })}
              title={t("canvas.arrangeHint")} className="min-w-0 flex-1 cursor-grab rounded-md py-2 text-left active:cursor-grabbing focus-visible:outline-2 focus-visible:outline-accent"
              onKeyDown={(event) => {
                const delta = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] } as Record<string, number[]>)[event.key];
                if (!delta) return;
                event.preventDefault(); event.stopPropagation();
                const step = event.shiftKey ? 40 : 10;
                savePositions({ ...placedTiles(), [section.key]: { x: tile.x + delta[0] * step, y: tile.y + delta[1] * step } });
              }}>
              <h2 className="truncate text-[13px] font-semibold tracking-tight">{section.name}</h2>
            </button>
            {computer && <button aria-label={t("canvas.teamComputer", { team: section.name, name: computer.name })} title={`${computer.name}${computer.state ? ` · ${computer.state}` : ""}`}
              disabled={!onTeamComputer} onClick={() => onTeamComputer?.(section.key)}
              className="flex min-w-0 max-w-[120px] shrink items-center gap-1.5 rounded-md px-1.5 py-2 text-[10px] text-ink-secondary hover:bg-control hover:text-ink focus-visible:outline-2 focus-visible:outline-accent disabled:pointer-events-none">
              <Monitor size={12} className="shrink-0" /><span className="truncate">{computer.name}</span>
            </button>}
            <span className="text-[11px] tabular-nums text-ink-secondary">{section.chiefs.length + section.members.length}</span>
            {(canManage || (section.key && leads?.(section.key))) && <details className="relative" onToggle={(event) => {
              if (event.currentTarget.open) {
                const bounds = viewport.current?.getBoundingClientRect();
                setMenuAbove(bounds && event.currentTarget.getBoundingClientRect().bottom > bounds.bottom - 210 * view.scale ? section.key : null);
                viewport.current?.querySelectorAll("details[open]").forEach((element) => { if (element !== event.currentTarget) element.removeAttribute("open"); });
              }
            }}>
              <summary aria-label={t("canvas.manageTeam", { name: section.name })} className={cn(iconButton, "cursor-pointer list-none [&::-webkit-details-marker]:hidden")}><MoreHorizontal size={17} /></summary>
              <div className={cn("absolute right-0 z-30 w-[220px] animate-menu-in rounded-xl border border-hairline bg-panel p-1.5 shadow-xl", menuAbove === section.key ? "bottom-10" : "top-10")} onClick={(event) => {
                const menu = event.currentTarget.closest("details");
                menu?.querySelector("summary")?.focus();
                menu?.removeAttribute("open");
              }}>
                <button className={menuButton} onClick={() => onEditTeam(section.key)} aria-label={t("team.moveTo", { name: section.name })}><Users size={14} />{t("team.moveTo", { name: section.name })}</button>
                {section.key && onPeople && <button className={menuButton} onClick={() => onPeople(section.key)} aria-label={t("team.people.menu")}><UserPlus size={14} />{t("team.people.menu")}</button>}
                {section.key && onDefaults && <button className={menuButton} onClick={() => onDefaults(section.key)} aria-label={t("team.defaults.menu")}><SlidersHorizontal size={14} />{t("team.defaults.menu")}</button>}
                <button className={menuButton} onClick={() => onInstructions(section.key, section.name)} aria-label={t("team.instructionsEdit", { name: section.name })}><BookOpen size={14} />{t("team.instructions")}</button>
                {canManage && onMemory && <button className={menuButton} onClick={() => onMemory(section.key, section.name)} aria-label={t("team.memoryFor", { name: section.name })}><Brain size={14} />{t("team.memory")}</button>}
                {canManage && section.key && <button className={menuButton} onClick={() => onEditTeam(section.key, true)} aria-label={t("team.renameAria", { name: section.name })}><Pencil size={14} />{t("team.rename")}</button>}
                {canManage && section.key && <button className={cn(menuButton, "hover:text-danger")} onClick={() => onDeleteTeam(section.key)} aria-label={t("team.deleteAria", { name: section.name })}><Trash2 size={14} />{t("team.delete")}</button>}
              </div>
            </details>}
          </header>
          {dropping && <div className="pointer-events-none absolute -top-7 left-2 z-30 max-w-[calc(100%-16px)] truncate rounded-md bg-accent px-2 py-1 text-[10px] text-white shadow-sm">{dropHint}</div>}
          {geometry ? <>
            <svg aria-hidden className="pointer-events-none absolute inset-0 overflow-visible" width={tile.width} height={tile.height}>
              {geometry.tree.map((line, lineIndex) => <path key={`tree-${lineIndex}`} d={polylinePath(line)} fill="none" strokeWidth={1.5} className="stroke-ink-secondary/25" />)}
              {geometry.links.map((link) => {
                const active = botById.get(link.botId)?.busy === true;
                return <path key={`${link.botId}:${link.computerId}`} d={polylinePath(link.points)} fill="none" strokeLinecap="round" strokeLinejoin="round"
                  strokeWidth={active ? 2.25 : 1.5} strokeDasharray={active ? "7 5" : undefined}
                  className={active ? "animate-link-flow stroke-success/80" : "stroke-ink-secondary/35"} />;
              })}
            </svg>
            {geometry.cards.map((card) => {
              const bot = botById.get(card.botId);
              return bot ? <div key={bot.id} className="absolute" style={{ left: card.x, top: card.y }}>{renderBot(bot)}</div> : null;
            })}
            {geometry.monitors.map((monitor) => {
              const computer = computerById.get(monitor.id);
              if (!computer) return null;
              const users = computer.botIds.flatMap((id) => botById.get(id) ?? []);
              return <ComputerNode key={computer.id} computer={computer} bots={users} x={monitor.x} y={monitor.y}
                frameUrl={Object.hasOwn(computerFrames, computer.id) ? computerFrames[computer.id].url : undefined}
                state={shownState(computer)} activity={currentActivity(users.find((bot) => bot.busy), state.instances)}
                onOpen={onOpenComputer ? () => onOpenComputer(computer) : undefined} />;
            })}
          </> : <div className="flex items-center px-5 pb-5">
            {section.chiefs.length > 0 && <div className="flex flex-col gap-4">{orderBots(section.chiefs, personalOrder(section.key)).map(renderBot)}</div>}
            {hierarchy && <div className="flex w-10 shrink-0 justify-center text-ink-secondary/35" aria-hidden="true"><ArrowRight size={22} strokeWidth={1} /></div>}
            {section.members.length > 0 && <div className="flex flex-col gap-4">{orderBots(section.members, personalOrder(section.key)).map(renderBot)}</div>}
            {section.chiefs.length + section.members.length === 0 && <p className="flex h-[126px] w-[236px] items-center justify-center rounded-xl border border-dashed border-hairline/70 px-6 text-center text-[12px] leading-relaxed text-ink-secondary">{t("canvas.dropHere")}</p>}
          </div>}
        </section>;
      })}
      <TeamCanvasChiefLines lines={chiefPaths} />
      <TeamCanvasDeptLinks lines={deptLinks} live={liveDeptLinks} />
      {handoffs.length > 0 && <div aria-hidden className="pointer-events-none absolute left-0 top-0">
        <svg className="absolute left-0 top-0 overflow-visible" width={1} height={1}>
          {handoffs.map((line) => <path key={line.key} data-handoff-line data-state={line.state} d={line.path} fill="none" strokeLinecap="round"
            strokeWidth={line.state === "connected" ? 1.5 : 2.25} strokeDasharray={line.state === "connected" ? undefined : "7 5"}
            className={line.state === "running" ? "animate-link-flow stroke-success/80" : line.state === "queued" ? "stroke-warning/80" : "stroke-ink-secondary/35"} />)}
          {handoffs.map((line) => line.arrow && <path key={`${line.key}:arrow`} data-handoff-arrow d={line.arrow} className={line.state === "running" ? "fill-success/80" : "fill-warning/80"} />)}
        </svg>
        {handoffs.filter((line) => line.state !== "connected").map((line) => {
          const [sourceBotId = "", targetBotId = ""] = line.key.split(":");
          const cross = crossDepartmentEdge({ sourceBotId, targetBotId, state: line.state }, botById);
          if (cross && linkedPairs.has(departmentPairKey(cross.from, cross.to))) return null;
          const status = t(line.state === "running" ? "canvas.edge.working" : "canvas.edge.queued");
          return <span key={line.key} data-handoff-label data-cross-department={cross ? "true" : undefined} style={{ left: line.label.x, top: line.label.y }}
            className={cn("absolute -translate-x-1/2 -translate-y-1/2 whitespace-nowrap rounded-full bg-panel px-2 py-0.5 text-[11px] font-medium shadow-sm ring-1",
              line.state === "running" ? "text-success ring-success/30" : "text-warning ring-warning/30")}>{cross ? `${cross.from} → ${cross.to} · ${status}` : status}</span>;
        })}
      </div>}
      <TeamCanvasDeptLinkLabels lines={placedDeptLinks} live={liveDeptLinks} />
      <TeamCanvasChiefLabels lines={chiefPaths} departmentName={(key) => sections.find((section) => section.key === key)?.name ?? key} onRemove={removeLead} />
    </div>
    {leading && <svg aria-hidden data-lead-drag className="pointer-events-none absolute inset-0 z-30 size-full">
      <line x1={leading.from.x} y1={leading.from.y} x2={leading.to.x} y2={leading.to.y} strokeWidth={2} strokeLinecap="round" className="stroke-accent" />
      <circle cx={leading.to.x} cy={leading.to.y} r={4} className="fill-accent" />
    </svg>}
    {dragged && <div className="pointer-events-none absolute z-40 rounded-xl border border-accent/40 bg-card px-4 py-3 text-[13px] shadow-lg" style={{ left: dragged.point.x + 16, top: dragged.point.y + 16 }}>
      <span className="flex items-center gap-2"><BotAvatar bot={dragged.bot} size={24} animated={false} />{dragged.bot.name}</span>
      {dropHint && <p className="mt-1 text-[10px] text-ink-secondary">{dropHint}</p>}
    </div>}
    <div className="pointer-events-none absolute inset-x-5 bottom-5 flex items-end justify-between gap-3">
      <div className="min-w-0 rounded-lg bg-app/90 px-2 py-1.5 text-[11px] text-ink-secondary">
        {!bottomInset && <p className="max-sm:hidden">{t("canvas.hint")}</p>}
        <p role="status" aria-live="polite" className="max-w-[440px]">{dropHint ?? announcement}</p>
      </div>
      <div className="pointer-events-auto flex shrink-0 items-center gap-0.5 rounded-xl border border-hairline/60 bg-panel p-1 shadow-sm">
        {chain && !chained && <button className={iconButton} aria-label={t("canvas.lead.arrange")} title={t("canvas.lead.arrange")} onClick={() => savePositions({})}><Network size={15} /></button>}
        <button className={iconButton} aria-label={t("canvas.zoomOut")} onClick={() => zoom(1 / 1.2)}><Minus size={15} /></button>
        <button className="min-w-12 rounded-md px-1 py-2 text-[11px] tabular-nums text-ink-secondary hover:bg-control" aria-label={t("canvas.fit")} title={t("canvas.fitHint")} onClick={fit}>{Math.round(view.scale * 100)}%</button>
        <button className={iconButton} aria-label={t("canvas.zoomIn")} onClick={() => zoom(1.2)}><Plus size={15} /></button>
      </div>
    </div>
  </div>;
}
