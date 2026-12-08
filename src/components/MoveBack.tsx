// A bot that moved from this computer to a server of the person's own, or to My Cloud, brought back here, in the desktop
// app only and behind the same switch as moving one there: the moved row's ⋯ menu (and right-click) offers "Move to this
// computer", and the one confirm it opens says what main read first at the place the bot is in. Main runs the move
// (electron/place-move-main.mjs) and decides where the bot comes from, by this computer's own line for it.
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Laptop, MoreHorizontal } from "lucide-react";
import { ipcErrorText } from "@/lib/cloud-send";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { HERE, livesOnKey, refreshPlaceMoves, usePlaceMoves, type PlaceMoveFacts, type PlaceMoveTarget } from "@/lib/place-move";
import type { Bot } from "@/state/store";
import { ConfirmDialog } from "./ConfirmDialog";
import { MENU_ITEM, MENU_SHEET } from "./menu-recipe";

const bridge = () => (!window.ogb?.remoteClient?.active ? window.ogb?.placeMove : undefined);

/** What the confirm says stays behind or stays off, most missed first. Simple shows the two that matter most. */
export function backLines(facts: PlaceMoveFacts | null, names: { bot: string; from: string }, advanced: boolean): string[] {
  const lines = [
    facts?.ai ? t("placeMove.back.ai", { bot: names.bot, ai: facts.ai.name }) : null,
    facts?.webhooks ? t("placeMove.confirm.webhooksOff") : null,
    t("placeMove.confirm.staysThere", { place: names.from }),
  ].filter((line): line is string => line !== null);
  return advanced ? lines : lines.slice(0, 2);
}

/** "Move to this computer" for a bot that lives on another place of the person's own, and the one confirm. */
export function useMoveBack() {
  const known = usePlaceMoves();
  const advanced = useAdvancedMode();
  const [asked, setAsked] = useState<{ bot: Bot; from: PlaceMoveTarget; facts: PlaceMoveFacts | null } | null>(null);
  const [reading, setReading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The place this bot can come back from now; null while it can't, or is on its way. */
  const source = (bot: Bot): PlaceMoveTarget | null => {
    if (!known.on || known.moves.some((move) => move.bot.id === bot.id && move.state !== "done")) return null;
    const key = livesOnKey(bot);
    return (known.sources ?? []).find((place) => place.key === key && place.state === "ready") ?? null;
  };
  /** Main reads the place the bot is in first, so the confirm opens with what it will say. */
  const ask = (bot: Bot) => {
    const page = bridge(), from = source(bot);
    if (!page || !from || reading) return;
    setError(null);
    setReading(true);
    void page.facts(bot.id, HERE).then((facts) => facts, () => null).then((facts) => { setReading(false); setAsked({ bot, from, facts }); });
  };
  const confirm = () => {
    const page = bridge();
    if (!asked || !page) return;
    setBusy(true);
    setError(null);
    void page.start(asked.bot.id, HERE).then(() => { setAsked(null); refreshPlaceMoves(); },
      (cause: unknown) => setError(ipcErrorText(cause) ?? t("placeMove.line.failedBack", { bot: asked.bot.name, place: t("rail.thisComputer"), from: asked.from.name })))
      .finally(() => setBusy(false));
  };
  const names = { bot: asked?.bot.name ?? "", from: asked?.facts?.from?.name ?? asked?.from.name ?? "" };
  return {
    source, ask,
    dialog: <ConfirmDialog open={asked !== null} tone="neutral" icon={<Laptop size={18} />} title={t("placeMove.back.title", names)}
      body={<span className="flex flex-col gap-2" data-move-back-confirm={asked?.from.key ?? ""}>
        <span dir="auto">{t("placeMove.back.goes", names)}</span>
        {backLines(asked?.facts ?? null, names, advanced).map((line) => <span key={line} dir="auto" data-move-back-line="">{line}</span>)}
        {error && <span role="alert" className="text-danger">{error}</span>}
      </span>}
      confirmLabel={t("cloudSend.botMove.confirm")} pending={busy} onCancel={() => setAsked(null)} onConfirm={confirm} />,
  };
}

/** A moved row of the sidebar with its ⋯ menu: "Move to this computer" for each of its bots that can come back now.
 * Without any, the row is drawn as it is. */
export function MovedRow({ back, bots, children }: { back: ReturnType<typeof useMoveBack>; bots: readonly Bot[]; children: ReactNode }) {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const coming = bots.filter((bot) => back.source(bot) !== null);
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
  if (!coming.length) return <>{children}</>;
  const label = t("sidebar.bot.actions", { name: bots.length === 1 ? bots[0]!.name : bots.map((bot) => bot.name).join(", ") });
  return <div className="group relative [&>button:first-child]:pe-9" onContextMenu={(event) => { event.preventDefault(); setAt({ x: event.clientX, y: event.clientY }); }}>
    {children}
    <button type="button" data-moved-row-actions="" aria-label={label} title={label} aria-haspopup="menu"
      onClick={(event) => { const rect = event.currentTarget.getBoundingClientRect(); setAt({ x: rect.left, y: rect.bottom }); }}
      className={cn("absolute end-1 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded text-ink-secondary hover:bg-raised hover:text-ink",
        at ? "opacity-100" : "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 max-md:pointer-events-auto max-md:opacity-70 touch:pointer-events-auto touch:opacity-70")}>
      <MoreHorizontal size={16} />
    </button>
    {at && createPortal(<div ref={sheet} data-moved-row-menu="" data-sidebar="" role="menu" data-look="menu" aria-label={label}
      className={cn(MENU_SHEET, "fixed z-50 min-w-[220px]")} style={{ left: at.x, top: at.y }}>
      {coming.map((bot) => <button key={bot.id} type="button" role="menuitem" data-move-back={bot.id} className={cn(MENU_ITEM, "hover:bg-menu-hover")}
        onClick={() => { setAt(null); back.ask(bot); }}>
        <Laptop size={16} className="shrink-0 text-ink-secondary" aria-hidden="true" />
        <span className="truncate" dir="auto">{bots.length === 1 ? t("placeMove.back.menu") : t("placeMove.back.menuBot", { bot: bot.name })}</span>
      </button>)}
    </div>, document.body)}
  </div>;
}
