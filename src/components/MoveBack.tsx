// A bot that moved from this computer to a server of the person's own, or to My Cloud, brought back here or carried on to
// another of those places, in the desktop app only and behind the same switch as moving one there: the moved row's ⋯ menu
// (and right-click) offers "Move to ›" with this computer and the other places, and the one confirm it opens says what
// main read first at the place the bot is in. Main runs the move (electron/place-move-main.mjs) and decides where the bot
// comes from, by this computer's own line for it.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowRightLeft, Cloud, Laptop, Loader2, MoreHorizontal } from "lucide-react";
import { ipcErrorText } from "@/lib/cloud-send";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { HERE, livesOnKey, MY_CLOUD, placeMoveLine, refreshPlaceMoves, usePlaceMoves, type PlaceMoveFacts, type PlaceMoveTarget } from "@/lib/place-move";
import type { Bot } from "@/state/store";
import { ConfirmDialog } from "./ConfirmDialog";
import { MENU_SHEET } from "./menu-recipe";
import { PlaceIcon } from "./LivesOn";
import { homeLine } from "./MoveToPlace";
import { backRows, moveActions, MoveActionItems, MoveToFlyout, RowMoveNote, useRowMove } from "./MoveTo";

const bridge = () => (!window.ogb?.remoteClient?.active ? window.ogb?.placeMove : undefined);

/** What the confirm says of the bot's code, then what stays behind or stays off, most missed first (Simple shows the two
 * that matter most). */
export function backLines(facts: PlaceMoveFacts | null, names: { bot: string; from: string }, advanced: boolean): string[] {
  const lines = [
    facts?.ai ? t("placeMove.back.ai", { bot: names.bot, ai: facts.ai.name }) : null,
    facts?.webhooks ? t("placeMove.confirm.webhooksOff") : null,
    t("placeMove.confirm.staysThere", { place: names.from }),
  ].filter((line): line is string => line !== null);
  return [...(facts?.code?.lines ?? []), ...(advanced ? lines : lines.slice(0, 2))];
}

/** What the confirm says of a bot this computer carries from one place to another: its code, what stays behind or stays off, most
 * missed first (Simple shows the one that matters most), and always that this computer carries it. */
export function carriedLines(facts: PlaceMoveFacts | null, names: { bot: string; place: string; from: string }, toCloud: boolean, advanced: boolean, kind?: PlaceMoveTarget["kind"]): string[] {
  const lines = [
    facts?.ai ? t("placeMove.confirm.ai", { bot: names.bot, place: names.place, ai: facts.ai.name }) : null,
    !toCloud && facts?.webhooks ? t("placeMove.relay.webhooksOff", { place: names.place }) : null,
    t("placeMove.confirm.staysThere", { place: names.from }),
  ].filter((line): line is string => line !== null);
  return [...(facts?.code?.lines ?? []), ...(advanced ? lines : lines.slice(0, 1)), ...homeLine(kind, names.bot), t("placeMove.relay.carries")];
}

/** "Move to" for a bot that lives on another place of the person's own: this computer, or another of those places,
 * and the one confirm. */
export function useMoveBack() {
  const known = usePlaceMoves();
  const advanced = useAdvancedMode();
  const [asked, setAsked] = useState<{ bot: Bot; from: PlaceMoveTarget; to: { key: string; name: string; kind?: PlaceMoveTarget["kind"] }; facts: PlaceMoveFacts | null } | null>(null);
  const [reading, setReading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The place this bot can come back from now; null while it can't, or is on its way. */
  const source = (bot: Bot): PlaceMoveTarget | null => {
    if (!known.on || known.moves.some((move) => move.bot.id === bot.id && move.state !== "done")) return null;
    const key = livesOnKey(bot);
    return (known.sources ?? []).find((place) => place.key === key && place.state === "ready") ?? null;
  };
  /** The other places this bot can be carried to from there: My Cloud and each server of the person's own but the one it
   * is on, each with whether it can take the bot now. */
  const onward = (bot: Bot): PlaceMoveTarget[] => {
    const from = source(bot);
    if (!from) return [];
    const sources = known.sources ?? [];
    return [...sources.filter((place) => place.key === MY_CLOUD && place.onward !== false), ...known.places].filter((place) => place.key !== from.key);
  };
  /** Main reads the place the bot is in first, so the confirm opens with what it will say. */
  const ask = (bot: Bot, to: { key: string; name: string; kind?: PlaceMoveTarget["kind"] } = { key: HERE, name: t("place.local") }) => {
    const page = bridge(), from = source(bot);
    if (!page || !from || reading) return;
    setError(null);
    setReading(true);
    void page.facts(bot.id, to.key).then((facts) => facts, () => null).then((facts) => { setReading(false); setAsked({ bot, from, to, facts }); });
  };
  const here = asked?.to.key === HERE;
  const names = { bot: asked?.bot.name ?? "", from: asked?.facts?.from?.name ?? asked?.from.name ?? "", place: asked?.to.key === MY_CLOUD ? t("cloudSetup.myCloud") : asked?.facts?.to.name ?? asked?.to.name ?? "" };
  const confirm = () => {
    const page = bridge();
    if (!asked || !page) return;
    setBusy(true);
    setError(null);
    void page.start(asked.bot.id, asked.to.key).then(() => { setAsked(null); refreshPlaceMoves(); },
      (cause: unknown) => setError(ipcErrorText(cause) ?? t(here ? "placeMove.line.failedHere" : "placeMove.line.failedRelay", names)))
      .finally(() => setBusy(false));
  };
  const toCloud = asked?.to.key === MY_CLOUD;
  return {
    on: known.on,
    source, onward, ask,
    dialog: <ConfirmDialog open={asked !== null} tone="neutral" icon={here ? <Laptop size={18} /> : toCloud ? <Cloud size={18} /> : <PlaceIcon place={{ kind: asked?.to.kind ?? "own-server" }} size={18} />}
      title={here ? t("placeMove.back.title", names) : t("placeMove.confirm.title", names)}
      body={<span className="flex flex-col gap-2" {...(here ? { "data-move-back-confirm": asked?.from.key ?? "" } : { "data-move-carried-confirm": asked?.to.key ?? "" })}>
        <span dir="auto">{here ? t("placeMove.back.goes", names) : t("placeMove.confirm.goes", names)}</span>
        {(here ? backLines(asked?.facts ?? null, names, advanced) : carriedLines(asked?.facts ?? null, names, toCloud, advanced, asked?.to.kind))
          .map((line) => <span key={line} dir="auto" data-move-back-line="">{line}</span>)}
        {error && <span role="alert" className="text-danger">{error}</span>}
      </span>}
      confirmLabel={t("cloudSend.botMove.confirm")} pending={busy} onCancel={() => setAsked(null)} onConfirm={confirm} />,
  };
}

/** The row a bot that moved leaves in the sidebar, with its ⋯ menu (and right-click): "Move to ›" with this computer,
 * while the bot can come back now, and Try again or Cancel while it is on its way. While it comes, the row says how far;
 * a move that needs the person says so on a quiet line under it. With nothing to offer, the row is drawn as it is. */
export function MovedRow({ back, bot, label, data, onOpen, disabled }: {
  back: ReturnType<typeof useMoveBack>; bot: Bot; label: string; data: Record<string, string | number>; onOpen(): void; disabled?: boolean;
}) {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const move = useRowMove(bot);
  const going = move && move.state !== "done" ? move : null;
  const actions = moveActions(going);
  const rows = backRows({ bot, back, onPicked: () => setAt(null) });
  useLayoutEffect(() => {
    const element = sheet.current;
    if (!at || !element) return;
    const { width, height } = element.getBoundingClientRect();
    element.style.left = `${Math.max(8, Math.min(at.x, window.innerWidth - width - 8))}px`;
    element.style.top = `${Math.max(8, Math.min(at.y, window.innerHeight - height - 8))}px`;
    element.querySelector<HTMLButtonElement>("button")?.focus();
  }, [at]);
  useEffect(() => {
    if (!at) return;
    const close = () => setAt(null);
    const onDown = (event: MouseEvent) => { if (!(event.target instanceof Element) || !event.target.closest("[data-moved-row-menu]")) close(); };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", close);
    return () => { window.removeEventListener("mousedown", onDown); window.removeEventListener("keydown", onKey); window.removeEventListener("blur", close); };
  }, [at]);
  const sending = going && placeMoveLine(going).kind === "sending" ? placeMoveLine(going).text : null;
  const row = <button type="button" {...data} disabled={disabled} onClick={onOpen}
    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-ink-secondary enabled:hover:bg-menu-hover enabled:hover:text-ink">
    {sending ? <Loader2 size={14} aria-hidden="true" className="shrink-0 animate-spin motion-reduce:animate-none" /> : <ArrowRightLeft size={14} aria-hidden="true" className="shrink-0" />}
    <span className="truncate" dir="auto" title={sending ?? undefined} data-moved-row-text="">{sending ?? label}</span>
  </button>;
  if (!actions.length && !rows.length) return <>{row}<RowMoveNote move={move} /></>;
  const named = t("sidebar.bot.actions", { name: bot.name });
  return <>
    <div className="group relative [&>button:first-child]:pe-9" onContextMenu={(event) => { event.preventDefault(); setAt({ x: event.clientX, y: event.clientY }); }}>
      {row}
      <button type="button" data-moved-row-actions="" aria-label={named} title={named} aria-haspopup="menu"
        onClick={(event) => { const rect = event.currentTarget.getBoundingClientRect(); setAt({ x: rect.left, y: rect.bottom }); }}
        className={cn("absolute end-1 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded text-ink-secondary hover:bg-raised hover:text-ink",
          at ? "opacity-100" : "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 max-md:pointer-events-auto max-md:opacity-70 touch:pointer-events-auto touch:opacity-70")}>
        <MoreHorizontal size={16} />
      </button>
      {at && createPortal(<div ref={sheet} data-moved-row-menu="" data-sidebar="" role="menu" data-look="menu" aria-label={named}
        className={cn(MENU_SHEET, "fixed z-50 min-w-[220px]")} style={{ left: at.x, top: at.y }}>
        <MoveActionItems actions={actions} onClose={() => setAt(null)} />
        <MoveToFlyout rows={rows} marker="data-moved-row-menu" />
      </div>, document.body)}
    </div>
    <RowMoveNote move={move} />
  </>;
}
