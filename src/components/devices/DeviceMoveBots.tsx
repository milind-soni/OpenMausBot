import { useState } from "react";
import { ArrowRightLeft, House, Loader2 } from "lucide-react";
import { BotAvatar } from "@/components/Avatar";
import type { Device } from "@/lib/devices";
import { t } from "@/lib/i18n";
import { livesOnKey, movesAlone, placeMoveLine, usePlaceMoves, type PlaceMoveTarget } from "@/lib/place-move";
import { useStoreSelector } from "@/state/store-select";
import { MakeHomeConfirm, useHomeOffers } from "../MakeHomeLine";
import { useMoveBack } from "../MoveBack";
import { useMoveToMyCloud } from "../MoveToMyCloud";
import { useMoveToPlace } from "../MoveToPlace";

const matchTarget = (device: Device, places: readonly PlaceMoveTarget[]): PlaceMoveTarget | null => {
  const placeId = device.sources.find((source) => source.type === "place")?.id;
  if (!placeId) return null;
  const byKey = places.find((target) => target.key === placeId);
  if (byKey) return byKey;
  const lowered = device.name.trim().toLowerCase();
  return places.find((target) => target.name.trim().toLowerCase() === lowered) ?? null;
};

/**
 * Direct bot-moving controls inside a device's details (or right after a device connects):
 * move a bot from this computer onto the device, bring a moved bot back here, or make a server home.
 */
export function DeviceMoveControls({ device }: { device: Device }) {
  const bots = useStoreSelector((state) => state.bots);
  const placeMoves = usePlaceMoves();
  const toPlace = useMoveToPlace();
  const toCloud = useMoveToMyCloud();
  const back = useMoveBack();
  const homeOffers = useHomeOffers();
  const [picking, setPicking] = useState(false);
  const [askingHome, setAskingHome] = useState(false);

  const placeId = device.sources.find((source) => source.type === "place")?.id ?? null;
  const isCloud = device.kind === "cloud";
  const target = isCloud ? null : matchTarget(device, placeMoves.places);
  const movableToPlace = target && target.state === "ready" ? bots.filter((bot) => movesAlone(bot) && !toPlace.moving(bot)) : [];
  const movableToCloud = isCloud ? bots.filter((bot) => toCloud.can(bot)) : [];
  const movable = isCloud ? movableToCloud : movableToPlace;

  const targetKey = isCloud ? "cloud" : target?.key ?? null;
  const botsHere = targetKey ? bots.filter((bot) => livesOnKey(bot) === targetKey && back.source(bot) !== null) : [];
  const activeMoves = targetKey ? placeMoves.moves.filter((move) => move.state !== "done" && (move.to.key === targetKey || move.from?.key === targetKey)) : [];
  const canMakeHome = Boolean(placeId && !isCloud && homeOffers.includes(placeId));

  if (!movable.length && !botsHere.length && !activeMoves.length && !canMakeHome) return null;

  const pickBot = (bot: (typeof bots)[number]) => {
    setPicking(false);
    if (isCloud) toCloud.ask(bot);
    else if (target) void toPlace.ask(bot, target);
  };

  return (
    <div data-device-move-bots="" className="flex flex-col gap-2.5">
      {activeMoves.map((move) => {
        const line = placeMoveLine(move);
        return (
          <div key={move.bot.id} role="status" className="flex items-center gap-2 text-[12px] leading-4 text-ink-secondary">
            {line.kind === "sending" && <Loader2 size={12} aria-hidden="true" className="shrink-0 motion-safe:animate-spin" />}
            <span>{line.text}</span>
          </div>
        );
      })}
      {botsHere.length > 0 && (
        <ul data-device-moved-back-list="" className="flex flex-col gap-1.5">
          {botsHere.map((bot) => (
            <li key={bot.id} className="flex items-center justify-between gap-2 rounded-lg bg-ink/[0.04] px-2.5 py-1.5">
              <span className="flex min-w-0 items-center gap-2 text-[13px] leading-[18px] text-ink">
                <BotAvatar bot={bot} size={18} />
                <span className="truncate">{bot.name}</span>
              </span>
              <button type="button" data-device-move-back={bot.id} onClick={() => back.ask(bot)} className="settings-quiet shrink-0 cursor-pointer">
                {t("devicesPage.moveBot.back")}
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {movable.length > 0 && (
          <button
            type="button"
            data-device-move-bot=""
            aria-expanded={picking}
            onClick={() => (movable.length === 1 ? pickBot(movable[0]!) : setPicking((was) => !was))}
            className="ui-button ui-button-sm inline-flex items-center gap-1.5"
          >
            <ArrowRightLeft size={13} aria-hidden="true" />
            {t("devicesPage.moveBot.button")}
          </button>
        )}
        {canMakeHome && placeId && (
          <button
            type="button"
            data-device-make-home={placeId}
            onClick={() => setAskingHome(true)}
            className="ui-button ui-button-sm inline-flex items-center gap-1.5"
          >
            <House size={13} aria-hidden="true" />
            {t("rail.makeHome", { name: device.name })}
          </button>
        )}
      </div>
      {picking && movable.length > 1 && (
        <div data-device-move-picker="" className="flex flex-col gap-1 rounded-xl bg-ink/[0.04] p-2">
          <span className="px-1.5 py-0.5 text-[12px] leading-4 text-ink-tertiary">
            {t("devicesPage.moveBot.pick", { name: device.name })}
          </span>
          {movable.map((bot) => (
            <button
              key={bot.id}
              type="button"
              data-device-move-choice={bot.id}
              onClick={() => pickBot(bot)}
              className="flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-start text-[13px] leading-[18px] text-ink transition-colors duration-[120ms] hover:bg-ink/[0.06] motion-reduce:transition-none"
            >
              <BotAvatar bot={bot} size={18} />
              <span className="truncate">{bot.name}</span>
            </button>
          ))}
        </div>
      )}
      {toPlace.dialog}
      {toCloud.dialog}
      {back.dialog}
      {placeId && (
        <MakeHomeConfirm
          id={placeId}
          name={device.name}
          open={askingHome}
          onCancel={() => setAskingHome(false)}
          onStarted={() => setAskingHome(false)}
        />
      )}
    </div>
  );
}
