// "Move to" for one bot: the places it can move to as rows of one flyout (the bot's
// menu, the row a bot that moved leaves, another place's row in the one list), and the move on the bot's own row while
// it goes: a short second line, a quiet line under the row when it needs the person, and Cancel in the row's menu. The
// moves themselves are the ones that exist (MoveToMyCloud, MoveToPlace, MoveBack), each with its own confirm.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowRightLeft, ChevronRight, Loader2, RotateCw, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import type { LivingPlace, LivingPlaceKind } from "@/lib/lives-on";
import { HERE, moveOfRow, placeMoveLine, refreshPlaceMoves, rowMoveText, targetLine, usePlaceMoves, type PlaceMoveView } from "@/lib/place-move";
import type { Bot } from "@/state/store";
import { PlaceRow } from "./LivesOn";
import { MENU_ITEM, MENU_SHEET } from "./menu-recipe";
import type { useMoveBack } from "./MoveBack";
import type { useMoveToMyCloud } from "./MoveToMyCloud";
import type { useMoveToPlace } from "./MoveToPlace";
import { submenuPosition } from "./SidebarPopoverMenu";

const bridge = () => (!window.ogb?.remoteClient?.active ? window.ogb?.placeMove : undefined);
const placeOf = (key: string, kind: LivingPlaceKind, name: string | null): LivingPlace => ({ key, kind, name, here: false, make: null });
const then = (work: Promise<unknown> | undefined) => { void work?.then(refreshPlaceMoves, refreshPlaceMoves); };

/** The places a bot of this computer can move to: My Cloud, then each server of the person's own, dimmed with why while
 * it can't take the bot. None while the switch is off, for the helper every place has, or for a bot on its way. */
export function moveToRows({ bot, toCloud, toPlace, onPicked }: {
  bot: Bot; toCloud: ReturnType<typeof useMoveToMyCloud>; toPlace: ReturnType<typeof useMoveToPlace>; onPicked(): void;
}): ReactNode[] {
  if (!toPlace.on || bot.defaultBot || bot.movedTo || bot.hidden || toCloud.moving(bot) || toPlace.moving(bot)) return [];
  const rows: ReactNode[] = [];
  if (toCloud.can(bot)) rows.push(<PlaceRow key="cloud" place={placeOf("cloud", "my-cloud", null)} title={t("cloudSetup.myCloud")} detail={t("livesOn.cloud")}
    data={{ "data-move-to": "cloud" }} onClick={() => { onPicked(); toCloud.ask(bot); }} />);
  for (const target of toPlace.places(bot)) {
    rows.push(<PlaceRow key={target.key} place={placeOf(target.key, "own-server", target.name)} title={target.name} busy={toPlace.reading === target.key}
      disabled={bot.chiefOfStaff === true || target.state !== "ready"} detail={bot.chiefOfStaff ? t("placeMove.chiefStays") : targetLine(target) ?? t("livesOn.server")}
      data={{ "data-move-to": target.key, "data-place-move-state": target.state }} onClick={() => { void toPlace.ask(bot, target).then(onPicked); }} />);
  }
  return rows;
}

/** Where a bot that lives on another place of the person's own can go, while it can leave that place now: this computer,
 * then My Cloud and each other server of the person's own (this computer carries it there), dimmed with why while one
 * can't take it. */
export function backRows({ bot, back, onPicked }: { bot: Bot | null; back: ReturnType<typeof useMoveBack>; onPicked(): void }): ReactNode[] {
  if (!bot || !back.source(bot)) return [];
  return [<PlaceRow key={HERE} place={placeOf(HERE, "this-computer", null)} title={t("place.local")} detail={t("livesOn.where")}
    data={{ "data-move-to": HERE }} onClick={() => { onPicked(); back.ask(bot); }} />,
  ...back.onward(bot).map((target) => {
    const cloud = target.key === "cloud";
    return <PlaceRow key={target.key} place={placeOf(target.key, cloud ? "my-cloud" : "own-server", cloud ? null : target.name)} title={cloud ? t("cloudSetup.myCloud") : target.name}
      disabled={target.state !== "ready"} detail={cloud ? t("livesOn.cloud") : targetLine(target) ?? t("livesOn.server")}
      data={{ "data-move-to": target.key, "data-place-move-state": target.state }} onClick={() => { onPicked(); back.ask(bot, target); }} />;
  })];
}

export interface MoveAction { id: "retry" | "cancel"; icon: ReactNode; label: string; run(): void }

/** What a row's menu offers while its bot's move is under way: Try again after a failure, and Cancel until the switch. */
export function moveActions(view: PlaceMoveView | null): MoveAction[] {
  if (!view || view.state === "done") return [];
  const page = bridge();
  return [
    ...(view.state === "failed" ? [{ id: "retry" as const, icon: <RotateCw size={16} className="shrink-0 text-ink-secondary" />, label: t("cloudSend.strip.retry"), run: () => then(page?.retry()) }] : []),
    ...(view.cancel ? [{ id: "cancel" as const, icon: <X size={16} className="shrink-0 text-ink-secondary" />, label: t("placeMove.cancel"), run: () => then(page?.cancel(view.bot.id)) }] : []),
  ];
}

/** Each action as an item of a small menu, closing it first. */
export function MoveActionItems({ actions, onClose }: { actions: readonly MoveAction[]; onClose(): void }) {
  return <>{actions.map((action) => <button key={action.id} type="button" role="menuitem" data-move-action={action.id} className={cn(MENU_ITEM, "text-ink hover:bg-menu-hover")}
    onClick={() => { onClose(); action.run(); }}>{action.icon}<span className="truncate">{action.label}</span></button>)}</>;
}

/** "Move to ›" in a small menu: the places open beside it, on hover, click or the arrow key, as the bot menu's flyouts do. */
export function MoveToFlyout({ rows, marker }: { rows: ReactNode[]; marker: string }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null), sheet = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const out = sheet.current, row = button.current, menu = row?.closest<HTMLElement>('[role="menu"]');
    if (!open || !out || !row || !menu) return;
    const rtl = typeof getComputedStyle === "function" && getComputedStyle(row).direction === "rtl";
    const at = submenuPosition(menu.getBoundingClientRect(), row.getBoundingClientRect(), { width: out.offsetWidth, height: out.offsetHeight }, { width: window.innerWidth, height: window.innerHeight }, rtl);
    out.style.left = `${at.left}px`;
    out.style.top = `${at.top}px`;
  }, [open]);
  // Another item of the menu it sits in closes it, as pointing at another row does in the bot menu.
  useEffect(() => {
    const menu = button.current?.closest<HTMLElement>('[role="menu"]');
    if (!open || !menu) return;
    const over = (event: PointerEvent) => { const item = event.target instanceof Element ? event.target.closest('[role^="menuitem"]') : null; if (item && item !== button.current) setOpen(false); };
    menu.addEventListener("pointerover", over);
    return () => menu.removeEventListener("pointerover", over);
  }, [open]);
  if (!rows.length) return null;
  const show = (focus: boolean) => {
    setOpen(true);
    if (focus) requestAnimationFrame(() => sheet.current?.querySelector<HTMLButtonElement>("button:not([disabled])")?.focus());
  };
  return <>
    <button ref={button} type="button" role="menuitem" aria-haspopup="menu" aria-expanded={open} data-move-to-open=""
      onClick={(event) => (open ? setOpen(false) : show(event.detail === 0))} onPointerEnter={() => show(false)}
      onKeyDown={(event) => { if (event.key === "ArrowRight") { event.preventDefault(); show(true); } }}
      className={cn(MENU_ITEM, "text-ink hover:bg-menu-hover", open && "bg-menu-active")}>
      <ArrowRightLeft size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />
      <span className="flex-1 text-start">{t("placeMove.moveTo")}</span>
      <ChevronRight size={15} aria-hidden="true" className="shrink-0 text-ink-secondary rtl:-scale-x-100" />
    </button>
    {open && createPortal(<div ref={sheet} role="menu" data-look="menu" data-sidebar="" data-move-to-sheet="" {...{ [marker]: "" }} aria-label={t("placeMove.moveTo")}
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        button.current?.focus();
      }}
      className={cn(MENU_SHEET, "fixed z-50 w-max min-w-[220px] max-w-[min(320px,calc(100vw-16px))]")} style={{ left: -9999, top: -9999 }}>
      {rows}
    </div>, document.body)}
  </>;
}

/** The move a sidebar row is about, while one is shown: its own bot's, or (another place's row) its bot coming here. */
export function useRowMove(bot: Bot): PlaceMoveView | null {
  const known = usePlaceMoves();
  return known.on ? moveOfRow(known.moves, bot) : null;
}

/** The row's second line while its move goes: where to, and how far. */
export function RowMoveText({ text }: { text: string }) {
  return <span data-row-move-text="" className="flex min-w-0 items-center gap-1.5 text-ink-secondary">
    <Loader2 size={12} aria-hidden="true" className="shrink-0 animate-spin motion-reduce:animate-none" />
    <span className="min-w-0 truncate" dir="auto" title={text}>{text}</span>
  </span>;
}

function CopyDetail({ text }: { text: string }) {
  const { state, copy } = useCopyFeedback(text);
  return <button type="button" data-row-move-copy="" className="hover:text-ink" onClick={copy}>
    {state === "copied" ? t("serverSetup.copied") : state === "failed" ? t("common.copyFailed") : t("serverSetup.copyDetails")}
  </button>;
}

/** The quiet line under a row when its move needs the person: what stopped it and what to do (Try again, the detail to
 * copy, Cancel), or a bot back here with what stays off. While it goes it says so here only when the row has no second
 * line (`shown`: false). A move that went elsewhere needs nothing: the row it leaves says where the bot lives. `inset`:
 * where the row's own words start, so the line sits under them. */
export function RowMoveNote({ move, shown = true, inset = 32 }: { move: PlaceMoveView | null; shown?: boolean; inset?: number }) {
  if (!move) return null;
  const page = bridge();
  const line = placeMoveLine(move), sending = line.kind === "sending";
  if ((sending && shown) || (move.state === "done" && move.to.key !== HERE)) return null;
  const link = "font-medium text-accent-text underline underline-offset-2 hover:text-ink";
  return <div role="status" data-row-move-note={move.state} data-place-move-bot={move.bot.id}
    style={{ paddingInlineStart: inset }} className={cn("mb-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 pe-3 text-[12px] leading-4", line.kind === "failed" ? "text-ink-secondary" : "text-ink-tertiary")}>
    {sending && <Loader2 size={12} aria-hidden="true" className="shrink-0 animate-spin motion-reduce:animate-none" />}
    <span dir="auto" data-row-move-line="" className="min-w-0">{line.text}</span>
    {line.kind === "done" && (move.offHere?.webhooks.length || move.offHere?.tools.length) ? <span dir="auto" data-row-move-off-here="">{t("placeMove.line.offHere")}</span> : null}
    {line.kind === "done" && move.project && <span dir="auto" data-row-move-project={move.project.how}>{move.project.left ? t("placeMove.line.codeLeft", { left: move.project.left, folder: move.project.folder }) : t(move.project.how === "forward" ? "placeMove.line.codeForward" : "placeMove.line.codeOwn", { folder: move.project.folder })}</span>}
    {move.state === "failed" && <button type="button" className={link} data-row-move-retry="" onClick={() => then(page?.retry())}>{t("cloudSend.strip.retry")}</button>}
    {line.kind === "failed" && move.detail && <CopyDetail text={`${line.text}\n${move.detail}`} />}
    {move.cancel && <button type="button" className="hover:text-ink" data-row-move-cancel="" onClick={() => then(page?.cancel(move.bot.id))}>{t(move.state === "refused" ? "cloudSend.strip.close" : "placeMove.cancel")}</button>}
    {line.kind === "done" && <button type="button" className="hover:text-ink" data-row-move-close="" onClick={() => then(page?.seen(move.bot.id))}>{t("cloudSend.strip.close")}</button>}
  </div>;
}

/** A row's second line: while its bot's move goes, where to and how far; otherwise the row's own line (`children`). */
export function RowMoveLine({ bot, children }: { bot: Bot; children: ReactNode }) {
  const move = useRowMove(bot), text = move ? rowMoveText(move) : null;
  return text ? <RowMoveText text={text} /> : <>{children}</>;
}

/** The quiet line under a sidebar row, for that row's bot. */
export function RowMoveNoteOf({ bot, shown, inset }: { bot: Bot; shown: boolean; inset: number }) {
  return <RowMoveNote move={useRowMove(bot)} shown={shown} inset={inset} />;
}

/** A move that took a bot to another place is over once it is done: the row it leaves says so, so nothing waits to be
 * closed. Drawn once, beside the page's other move lines. */
export function PlaceMovesSettled() {
  const known = usePlaceMoves();
  const settled = known.on ? known.moves.filter((move) => move.state === "done" && move.to.key !== HERE).map((move) => move.bot.id).join("\n") : "";
  useEffect(() => {
    const page = bridge();
    if (!settled || !page) return;
    void Promise.all(settled.split("\n").map((id) => page.seen(id).catch(() => {}))).then(refreshPlaceMoves);
  }, [settled]);
  return null;
}
