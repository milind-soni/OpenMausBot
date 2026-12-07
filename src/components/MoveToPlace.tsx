// One bot moved from this computer to a server of the person's own, in the desktop app only: "Move to {server}" in the
// bot's menu and under Lives on · Change, the one confirm it opens (built from what main read of both places first),
// the quiet line that says how the move goes with its Cancel, and the row a bot that moved leaves in the sidebar. Main
// runs the move (electron/place-move-main.mjs).
import { useState, type ReactNode } from "react";
import { ArrowRightLeft, Loader2, Server } from "lucide-react";
import { ipcErrorText } from "@/lib/cloud-send";
import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { HERE, movedToPlace, moveOfRow, movesAlone, placeMoveLine, refreshPlaceMoves, usePlaceMoves, type PlaceMoveFacts, type PlaceMoveTarget, type PlaceMoveView } from "@/lib/place-move";
import type { Bot } from "@/state/store";
import { ConfirmDialog } from "./ConfirmDialog";
import { useOtherPlaceBots } from "@/lib/place-rows";
import { MovedRow, useMoveBack } from "./MoveBack";

type MenuItem = (icon: ReactNode, label: string, onClick?: () => void, opts?: { disabled?: boolean; hint?: string }) => ReactNode;

const bridge = () => (!window.ogb?.remoteClient?.active ? window.ogb?.placeMove : undefined);

/** What the confirm says won't travel, most missed first. Simple shows the two that matter most. */
export function confirmLines(facts: PlaceMoveFacts | null, names: { bot: string; place: string }, advanced: boolean): string[] {
  const lines = [
    facts?.ai ? t("placeMove.confirm.ai", { ...names, ai: facts.ai.name }) : null,
    facts?.folder ? t("placeMove.confirm.folder", { folder: facts.folder }) : null,
    t("placeMove.confirm.stays"),
  ].filter((line): line is string => line !== null);
  return advanced ? lines : lines.slice(0, 2);
}

/** A bot's own "Move to {server}", for each server of the person's own that takes one bot, and the one confirm. */
export function useMoveToPlace() {
  const known = usePlaceMoves();
  const advanced = useAdvancedMode();
  const [asked, setAsked] = useState<{ bot: Bot; place: PlaceMoveTarget; facts: PlaceMoveFacts | null } | null>(null);
  const [reading, setReading] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const moving = (bot: Bot) => known.moves.some((move) => move.bot.id === bot.id && move.state !== "done");
  /** The servers this bot's Change lists: every one main names, while the bot is one that moves alone or is the Chief
   * (whose rows say why it stays). */
  const places = (bot: Bot): PlaceMoveTarget[] => (known.on && !bot.defaultBot && !bot.movedTo && !bot.hidden && !moving(bot) ? known.places : []);
  const can = (bot: Bot) => movesAlone(bot) && places(bot).some((place) => place.state === "ready");
  /** Main reads both places first, so the confirm opens with what it will say. */
  const ask = (bot: Bot, place: PlaceMoveTarget) => {
    const page = bridge();
    if (!page || reading) return Promise.resolve();
    setError(null);
    setReading(place.key);
    return page.facts(bot.id, place.key).then((facts) => facts, () => null).then((facts) => { setReading(null); setAsked({ bot, place, facts }); });
  };
  const confirm = () => {
    const page = bridge();
    if (!asked || !page) return;
    setBusy(true);
    setError(null);
    void page.start(asked.bot.id, asked.place.key).then(() => { setAsked(null); refreshPlaceMoves(); }, (cause: unknown) => setError(ipcErrorText(cause) ?? t("placeMove.line.failed", { bot: asked.bot.name, place: asked.place.name })))
      .finally(() => setBusy(false));
  };
  const names = { bot: asked?.bot.name ?? "", place: asked?.place.name ?? "" };
  return {
    /** The switch, as main last said. */
    on: known.on,
    can, ask, places, reading, moving,
    /** This bot's move as the page knows it, while one is shown. */
    move: (bot: Bot): PlaceMoveView | null => (known.on ? moveOfRow(known.moves, bot) : null),
    items(bot: Bot, item: MenuItem): ReactNode[] {
      if (!movesAlone(bot)) return [];
      return places(bot).filter((place) => place.state === "ready").map((place) => item(<Server size={16} className="text-ink-secondary" />, t("placeMove.menu", { place: place.name }), () => { void ask(bot, place); }));
    },
    dialog: <ConfirmDialog open={asked !== null} tone="neutral" icon={<Server size={18} />} title={t("placeMove.confirm.title", names)}
      body={<span className="flex flex-col gap-2" data-place-move-confirm={asked?.place.key ?? ""}>
        <span dir="auto">{t("placeMove.confirm.goes", names)}</span>
        {confirmLines(asked?.facts ?? null, names, advanced).map((line) => <span key={line} dir="auto" data-place-move-stays="">{line}</span>)}
        {error && <span role="alert" className="text-danger">{error}</span>}
      </span>}
      confirmLabel={t("cloudSend.botMove.confirm")} pending={busy} onCancel={() => setAsked(null)} onConfirm={confirm} />,
  };
}

function CopyDetail({ text }: { text: string }) {
  const { state, copy } = useCopyFeedback(text);
  return <button type="button" data-place-move-copy="" className="hover:text-ink" onClick={copy}>
    {state === "copied" ? t("serverSetup.copied") : state === "failed" ? t("common.copyFailed") : t("serverSetup.copyDetails")}
  </button>;
}

/** How one move goes: on its way (with Cancel until its switch), what stopped it and what to do, or done. */
export function PlaceMoveLine({ move }: { move: PlaceMoveView }) {
  const page = bridge();
  const line = placeMoveLine(move);
  const link = "font-medium text-accent-text underline underline-offset-2 hover:text-ink";
  const then = (work: Promise<unknown> | undefined) => { void work?.then(refreshPlaceMoves, refreshPlaceMoves); };
  return <div role="status" data-place-move-line={move.state} data-place-move-bot={move.bot.id} className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 border-b border-hairline/40 bg-panel px-3 py-1.5 text-[13px] text-ink-secondary">
    {line.kind === "sending" ? <Loader2 size={14} aria-hidden="true" className="animate-spin motion-reduce:animate-none" /> : <ArrowRightLeft size={14} aria-hidden="true" />}
    <span dir="auto" data-place-move-text="">{line.text}</span>
    {line.kind === "done" && (move.offHere?.webhooks.length || move.offHere?.tools.length) ? <span dir="auto" data-place-move-off-here="">{t("placeMove.line.offHere")}</span> : null}
    {line.kind === "done" && move.to.key !== HERE && <button type="button" className={link} onClick={() => { void page?.open(move.to.key).catch(() => {}); }}>{t("placeMove.open", { place: move.to.name })}</button>}
    {move.state === "failed" && <button type="button" className={link} data-place-move-retry="" onClick={() => then(page?.retry())}>{t("cloudSend.strip.retry")}</button>}
    {line.kind === "failed" && move.detail && <CopyDetail text={`${line.text}\n${move.detail}`} />}
    {move.cancel && <button type="button" className="hover:text-ink" data-place-move-cancel="" onClick={() => then(page?.cancel(move.bot.id))}>{t(move.state === "refused" ? "cloudSend.strip.close" : "placeMove.cancel")}</button>}
    {line.kind === "done" && <button type="button" className="hover:text-ink" data-place-move-close="" onClick={() => then(page?.seen(move.bot.id))}>{t("cloudSend.strip.close")}</button>}
  </div>;
}

/** Every move not closed yet, one quiet line each. Nothing off this computer's page or with the switch off. */
export function PlaceMoveLines() {
  const known = usePlaceMoves();
  if (!known.on || !known.moves.length) return null;
  return <>{known.moves.map((move) => <PlaceMoveLine key={move.bot.id} move={move} />)}</>;
}

/** The rows the bots that moved to a server leave in the sidebar: each says where it lives, and opens that place; its
 * menu brings the bot back to this computer. A bot that server's own rows list already (every place in one list) is not
 * said twice. */
export function MovedToPlaceRows({ bots }: { bots: readonly Bot[] }) {
  const back = useMoveBack();
  const listed = useOtherPlaceBots("");
  const moved = bots.flatMap((bot) => { const place = movedToPlace(bot); return place && !listed.some((row) => row.id === `${place.key}:${bot.id}`) ? [{ bot, place }] : []; });
  if (!moved.length) return null;
  const page = bridge();
  return <div className="flex flex-col px-2 pb-1">
    {moved.map(({ bot, place }) => <MovedRow key={bot.id} back={back} bot={bot} label={t("placeMove.movedOne", { bot: bot.name, place: place.name })}
      data={{ "data-moved-to-place": place.key }} disabled={!page} onOpen={() => { void page?.open(place.key).catch(() => {}); }} />)}
    {back.dialog}
  </div>;
}
