import { Crown, Loader2, Phone } from "lucide-react";
import { memo, useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useLiveMedia } from "@/lib/live-call-media";
import { insertPinnedCircle, PINNED_CIRCLE_DRAG_TYPE, pinnedCircleDropPlace } from "@/lib/pinned-circle-order";
import { BOT_ROW_DRAG_TYPE } from "@/lib/sidebar-bot-drop";
import { setPinnedCircleOrder } from "@/lib/sidebar-preferences";
import { stateForBot } from "@/lib/mascot";
import { useShowThreads } from "@/lib/thread-preferences";
import { api, openBotRow, type Bot } from "@/state/store";

import { BotAvatar } from "./Avatar"; import { useMotionBeat } from "./mascot-beat";
import { botTooltip } from "./BotModelBadge";
import { liveBadgeFor } from "./LiveCallPill";
import { pinnedCircleDragClass, pinnedCircleDragHandlers, usePinnedCircleDrag, type PinnedCircleDragProps } from "./PinnedCircleThreads";
import { RenameTitle } from "./RenameTitle";
import { withSidebarMove } from "./sidebar-move";
import { openBotContextMenu, useVisibleMessages, type BotRowProps } from "./Sidebar";
import { sidebarBotStatus } from "./SidebarBotActivity";
import { SIMPLE_ROW_FOCUS } from "./SidebarSimpleTop";
import { useBotUnread } from "./unread-notice";

const RING = "ring-2 ring-[var(--tile)]";

type TileProps = BotRowProps & PinnedCircleDragProps & { primary?: boolean };

export const SidebarBotTile = memo(function SidebarBotTile({ primary = false, drag, dragging, drop, prevId, nextId, ...row }: TileProps) {
  const { bot, selected, deleting, mascotMotion, pendingQueued, instances, liveCall, dispatch, onMenu, renameRequest } = row;
  const showThreads = useShowThreads();
  const liveMedia = useLiveMedia();
  const remoteClient = typeof window !== "undefined" && window.ogb?.remoteClient?.active === true;
  const [renaming, setRenaming] = useState(false);
  const visible = useVisibleMessages(bot);
  const { waiting, working, failed, teammateWait, queued } = sidebarBotStatus(bot, pendingQueued, visible);
  const { unread, noticing } = useBotUnread(bot); const beat = useMotionBeat(mascotMotion?.kind, mascotMotion?.nonce ?? 0);
  const onLiveCall = liveBadgeFor(bot.id, liveMedia, liveCall);
  const tooltip = botTooltip(bot, instances);
  const status = waiting ? t("sidebar.preview.waiting") : working ? t("chat.activity.working") : failed ? t("sidebar.preview.failed") : teammateWait ? t("sidebar.preview.waitingOnTeammate") : queued ? t("task.queued") : "";
  const label = [bot.name, bot.chiefOfStaff ? t("sidebar.bot.chiefOfStaff") : "", onLiveCall ? t("call.live.badge") : "", status, unread ? t("task.unread") : ""].filter(Boolean).join(" · ");
  const reorder = pinnedCircleDragHandlers(bot.id, { drag, dragging, prevId, nextId });
  const open = () => openBotRow(dispatch, bot, showThreads, selected);
  const rename = (name: string) => {
    if (!remoteClient) return dispatch({ type: "updateBot", botId: bot.id, patch: { name } });
    void api(`/api/bots/${bot.id}/profile`, { method: "PATCH", body: JSON.stringify({ name }) })
      .then(({ bot: updated }) => dispatch({ type: "botPatched", bot: updated }))
      .catch((cause) => dispatch({ type: "error", message: cause instanceof Error ? cause.message : String(cause) }));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (renaming) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      open();
    } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      onMenu({ botId: bot.id, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
    } else {
      reorder.onKeyDown?.(event);
    }
  };
  const dot = (testId: string, tone: string) => <span data-testid={testId} aria-hidden="true" className={cn("absolute -right-0.5 -top-0.5 size-3 rounded-full", tone, RING)} />;
  return (
    <div
      role={renaming ? undefined : "button"}
      tabIndex={renaming ? undefined : 0}
      data-sidebar-bot-row={bot.id}
      data-sidebar-tile={primary ? "primary" : "pinned"}
      draggable={Boolean(drag) && !renaming} data-look="sidebar-bot"
      aria-label={renaming ? undefined : label}
      aria-current={selected && !renaming ? "page" : undefined}
      aria-busy={deleting || undefined}
      aria-keyshortcuts={drag ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
      title={tooltip}
      {...reorder}
      onClick={(event: MouseEvent) => { if (!renaming && !(event.target instanceof HTMLInputElement)) open(); }}
      onKeyDown={onKeyDown}
      onContextMenu={(event) => openBotContextMenu(onMenu, bot.id, event)}
      className={cn(
        "flex h-[92px] w-[95px] shrink-0 cursor-pointer flex-col items-center rounded-xl bg-[var(--tile)] px-2 pb-1 pt-1.5 transition-colors duration-150", SIMPLE_ROW_FOCUS,
        selected ? "[--tile:var(--color-raised)]" : "[--tile:var(--color-panel)] hover:[--tile:color-mix(in_srgb,var(--color-ink)_6%,var(--color-panel))]",
        pinnedCircleDragClass({ drag, dragging, drop }),
      )}
    >
      <span className="relative flex">
        <BotAvatar
          bot={bot}
          state={stateForBot({ ...bot, messages: visible })}
          size={60}
          motion={(beat && mascotMotion?.kind) || "none"}
          motionKey={mascotMotion?.nonce ?? 0}
          animated={beat || working || noticing}
        />
        {primary && bot.chiefOfStaff && (
          <span data-testid="chief-badge" className={cn("absolute -bottom-px -right-px flex size-4 items-center justify-center rounded-full bg-[#E8993A] text-white", RING)}>
            <Crown size={10} strokeWidth={1.5} fill="currentColor" aria-hidden="true" />
          </span>
        )}
        {onLiveCall ? (
          <span data-testid="live-call-badge" className={cn("absolute -right-1 -top-1 flex size-4 items-center justify-center rounded-full bg-success", RING)}>
            <Phone size={9} strokeWidth={2.5} aria-hidden="true" />
          </span>
        ) : waiting ? (
          <span data-testid="waiting-dot" aria-hidden="true" className={cn("absolute -right-1 -top-1 flex size-4 items-center justify-center rounded-full bg-warning text-[11px] font-black leading-none text-panel", RING)}>!</span>
        ) : working ? dot("working-dot", "bg-success")
          : failed ? dot("failed-dot", "bg-danger")
          : teammateWait ? dot("teammate-wait-dot", "bg-accent")
          : queued ? dot("queued-dot", "bg-ink-tertiary")
          : unread ? dot("unread-dot", "bg-accent")
          : null}
        {deleting && (
          <span className="absolute inset-0 flex items-center justify-center rounded-full bg-panel/60 text-ink-secondary">
            <Loader2 size={16} className="animate-spin" aria-hidden="true" />
          </span>
        )}
      </span>
      <span className="mt-1.5 flex w-full min-w-0 justify-center">
        <RenameTitle
          value={bot.name}
          editRequest={renameRequest}
          title={tooltip}
          onCommit={rename}
          onEditingChange={setRenaming}
          className="min-w-0 truncate text-center text-[12px] leading-4 text-ink"
          inputClassName="w-full rounded bg-inset px-1 text-center text-[12px] leading-4"
        />
      </span>
    </div>
  );
});

/** How much of the grid's right end Search and New take in a framed window's corner (Sidebar's corner row). */
const CORNER_CLEAR = 60;

/** Whether the tiles' first row, as laid out, ends before the corner's buttons: the sidebar's width and the number of
 * tiles decide it. */
export function tilesClearCorner(tiles: { top: number; right: number }[], gridRight: number): boolean {
  if (!tiles.length) return false;
  const top = tiles[0]!.top;
  return Math.max(...tiles.filter((tile) => Math.abs(tile.top - top) < 1).map((tile) => tile.right)) <= gridRight - CORNER_CLEAR;
}

/** While the tiles clear the corner they rise beside its buttons (styles.css); else they start under them. */
function useBesideCorner(corner: boolean, count: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [beside, setBeside] = useState(false);
  useLayoutEffect(() => {
    const grid = ref.current;
    if (!corner || !grid) { setBeside(false); return; }
    const measure = () => {
      const tiles = [...grid.querySelectorAll<HTMLElement>("[data-sidebar-tile]")].map((tile) => tile.getBoundingClientRect());
      setBeside(tilesClearCorner(tiles, grid.getBoundingClientRect().right));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(grid);
    return () => observer.disconnect();
  }, [corner, count]);
  return { ref, beside };
}

const carries = (event: DragEvent<HTMLElement>, type: string) => event.dataTransfer.types.includes(type);

/** A list row dropped on the tiles is pinned where it lands. */
function useRowPinDrop(saved: string[], shown: Bot[], lead: string | undefined, row: (bot: Bot) => BotRowProps) {
  const [over, setOver] = useState(false);
  return {
    over,
    props: {
      onDragOver: (event: DragEvent<HTMLElement>) => {
        if (!carries(event, BOT_ROW_DRAG_TYPE)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setOver(true);
      },
      onDragLeave: (event: DragEvent<HTMLElement>) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setOver(false);
      },
      onDrop: (event: DragEvent<HTMLElement>) => {
        if (!carries(event, BOT_ROW_DRAG_TYPE)) return;
        event.preventDefault();
        setOver(false);
        const botId = event.dataTransfer.getData(BOT_ROW_DRAG_TYPE);
        if (!botId || shown.some((bot) => bot.id === botId)) return;
        const tile = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-sidebar-tile]") : null;
        const target = tile?.getAttribute("data-sidebar-bot-row") ?? null;
        const place = tile ? pinnedCircleDropPlace(event.clientX, event.clientY, tile.getBoundingClientRect(), document.documentElement.dir === "rtl").place : "after";
        setPinnedCircleOrder(insertPinnedCircle(saved, shown.map((bot) => bot.id), botId, target, place, lead));
        const { dispatch } = row(shown[0]!);
        withSidebarMove(() => dispatch({ type: "updateBot", botId, patch: { pinned: true } }));
      },
    },
  };
}

/** A tile dropped on the list below is unpinned. */
export function useTileUnpinDrop(enabled: boolean, dispatch: BotRowProps["dispatch"]) {
  const [over, setOver] = useState(false);
  if (!enabled) return { over: false, props: {} };
  return {
    over,
    props: {
      onDragOver: (event: DragEvent<HTMLElement>) => {
        if (!carries(event, PINNED_CIRCLE_DRAG_TYPE)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setOver(true);
      },
      onDragLeave: (event: DragEvent<HTMLElement>) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setOver(false);
      },
      onDrop: (event: DragEvent<HTMLElement>) => {
        if (!carries(event, PINNED_CIRCLE_DRAG_TYPE)) return;
        event.preventDefault();
        setOver(false);
        const botId = event.dataTransfer.getData(PINNED_CIRCLE_DRAG_TYPE);
        if (botId) withSidebarMove(() => dispatch({ type: "updateBot", botId, patch: { pinned: false } }));
      },
    },
  };
}

export function SidebarTileGrid({ primary, pinned, row, corner = false }: { primary: Bot | null; pinned: Bot[]; row: (bot: Bot) => BotRowProps; corner?: boolean }) {
  const order = usePinnedCircleDrag(primary ? [primary, ...pinned] : pinned, primary?.id, 1);
  const pin = useRowPinDrop(order.saved, order.ranked, primary?.id, row);
  const besideCorner = useBesideCorner(corner, order.ranked.length);
  if (order.ranked.length === 0) return null;
  return (
    <div ref={besideCorner.ref} data-sidebar-tiles="" data-beside-corner={besideCorner.beside ? "" : undefined} data-pin-drop={pin.over ? "" : undefined}
      className={cn("flex max-h-[40vh] flex-wrap justify-center gap-x-1 gap-y-3 overflow-y-auto rounded-2xl px-3 pb-4 pt-2.5 transition-colors duration-150", pin.over && "bg-ink/[0.04]")}
      onDragOver={(event) => { order.frameProps.onDragOver(event); pin.props.onDragOver(event); }}
      onDragLeave={(event) => { order.frameProps.onDragLeave(event); pin.props.onDragLeave(event); }}
      onDrop={(event) => { order.frameProps.onDrop(event); pin.props.onDrop(event); }}>
      {order.ranked.map((bot) => <SidebarBotTile key={bot.id} {...row(bot)} primary={bot.id === primary?.id} {...order.dragProps(bot)} />)}
      <span role="status" className="sr-only">{order.moved}</span>
    </div>
  );
}
