// One bot moved from this computer to a server of the person's own, in the desktop app only: "Move to {server}" in the
// bot's menu and under Lives on · Change, the one confirm it opens (built from what main read of both places first),
// and the row a bot that moved leaves in the sidebar. How the move goes is on the bot's own row (MoveTo.tsx). Main runs
// the move (electron/place-move-main.mjs).
import { useState, type ReactNode } from "react";
import { ipcErrorText } from "@/lib/cloud-send";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { movedToPlace, moveOfRow, movesAlone, refreshPlaceMoves, targetKind, usePlaceMoves, type PlaceMoveFacts, type PlaceMoveTarget, type PlaceMoveView } from "@/lib/place-move";
import type { Bot } from "@/state/store";
import { ConfirmDialog } from "./ConfirmDialog";
import { PlaceIcon } from "./LivesOn";
import { useOtherPlaceBots } from "@/lib/place-rows";
import { MovedRow, useMoveBack } from "./MoveBack";

type MenuItem = (icon: ReactNode, label: string, onClick?: () => void, opts?: { disabled?: boolean; hint?: string }) => ReactNode;

const bridge = () => (!window.ogb?.remoteClient?.active ? window.ogb?.placeMove : undefined);

/** What the confirm says won't travel, most missed first. Simple shows the two that matter most, the code's own lines as one. */
export function confirmLines(facts: PlaceMoveFacts | null, names: { bot: string; place: string }, advanced: boolean, kind?: PlaceMoveTarget["kind"]): string[] {
  const lines = [
    facts?.ai ? [t("placeMove.confirm.ai", { ...names, ai: facts.ai.name })] : [],
    facts?.code?.lines ?? (facts?.folder ? [t("placeMove.confirm.folder", { folder: facts.folder })] : []),
    [t("placeMove.confirm.stays")],
  ].filter((said) => said.length);
  return [...(advanced ? lines : lines.slice(0, 2)).flat(), ...homeLine(kind, names.bot)];
}

/** Another computer can sleep or be shut down: the bot works there only while it is on. */
export const homeLine = (kind: PlaceMoveTarget["kind"], bot: string): string[] => (kind === "home-computer" ? [t("placeMove.confirm.homeComputer", { bot })] : []);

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
      return places(bot).filter((place) => place.state === "ready").map((place) => item(<PlaceIcon place={{ kind: targetKind(place) }} className="text-ink-secondary" />, t("placeMove.menu", { place: place.name }), () => { void ask(bot, place); }));
    },
    dialog: <ConfirmDialog open={asked !== null} tone="neutral" icon={<PlaceIcon place={{ kind: asked ? targetKind(asked.place) : "own-server" }} size={18} />} title={t("placeMove.confirm.title", names)}
      body={<span className="flex flex-col gap-2" data-place-move-confirm={asked?.place.key ?? ""}>
        <span dir="auto">{t("placeMove.confirm.goes", names)}</span>
        {confirmLines(asked?.facts ?? null, names, advanced, asked?.place.kind).map((line) => <span key={line} dir="auto" data-place-move-stays="">{line}</span>)}
        {error && <span role="alert" className="text-danger">{error}</span>}
      </span>}
      confirmLabel={t("cloudSend.botMove.confirm")} pending={busy} onCancel={() => setAsked(null)} onConfirm={confirm} />,
  };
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
