import { useState } from "react";

import { cn } from "@/lib/cn";
import { askComputerPanelView } from "@/lib/computer-panel-focus";
import type { ComputerPanelView } from "@/lib/computer-panel-view";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import type { Place } from "@/lib/place";
import { placeHasIssue, worksOnSimpleLabel } from "@/lib/place-view";
import { placeOfBot } from "@/lib/place-models";
import { ownServerName } from "@/lib/places-together";
import type { Bot } from "@/state/store";
import { BotAvatar } from "../Avatar";
import { useDesktopCapabilities } from "../DesktopCapabilities";
import { LocalComputerAutoWarning } from "../LocalComputerAutoWarning";
import { usePlaceViews } from "../PlaceChip";
import { screenFramePreview } from "../ScreenFrame";
import { CloudPreference } from "../bot-settings/AccessSection";
import type { BotPatch, useBotSettingsDerived } from "../bot-settings/useBotSettingsDerived";
import { Card, ListHeading, panelCardSurfaceCls, RadioRow, rowCls, RowText } from "./rows";
import { holdSidePanelForHandoff } from "./side-panel";
import { sameFields, useStoreDispatch, useStoreSelector } from "@/state/store-select";

type Derived = ReturnType<typeof useBotSettingsDerived>;
type PlaceChoice = "auto" | Place | "off";

interface PlaceOption {
  value: PlaceChoice;
  label: string;
  hint?: string;
  disabled?: boolean;
}

const OFF_LABEL = () => t("place.off");

export function useOpenComputer(bot: Pick<Bot, "id">) {
  const dispatch = useStoreDispatch();
  const computerOpen = useStoreSelector((s) => s.computerOpen);
  return (view: ComputerPanelView = "computer") => {
    askComputerPanelView(bot.id, view);
    if (!computerOpen) holdSidePanelForHandoff();
    dispatch({ type: "toggleSettings", open: false });
    dispatch({ type: "toggleComputer", open: true });
  };
}

export function usePlaceChoices(bot: Bot) {
  const state = useStoreSelector((s) => ({ config: s.config }), sameFields);
  const { capabilities } = useDesktopCapabilities();
  const platform = capabilities.host?.platform ?? "other";
  const placeViews = usePlaceViews(bot);
  const current: PlaceChoice = bot.computer ?? "auto";
  const myChrome = state.config?.browserEngine?.myChrome === true
    && (state.config?.browserProfiles ?? []).some((profile) => profile.id === bot.browserProfile && profile.browser === "chrome");
  const placeLabel = (place: Place) => (place === "browser" && myChrome ? t("settings.profiles.myChrome") : worksOnSimpleLabel(place, platform));
  const choice = (place: Place): PlaceOption => {
    const { view, reachable } = placeViews[place];
    return { value: place, label: placeLabel(place), disabled: !reachable, hint: !reachable || placeHasIssue(view) ? view.line : undefined };
  };
  const options: PlaceOption[] = [
    { value: "auto", label: t("computer.simple.dest.letItChoose") },
    ...(placeViews.local.policy ? [choice("local")] : []),
    ...(placeViews.browser.policy || current === "browser" ? [choice("browser")] : []),
    ...(placeViews.cloud.policy ? [choice("cloud")] : []),
    // Offered as in the Screen panel and the composer, so a bot can be kept on the private desktop from here too.
    ...(placeViews.vm.policy || current === "vm" ? [choice("vm")] : []),
    ...(current === "off" ? [{ value: current, label: OFF_LABEL(), disabled: true }] : []),
  ];
  const liveSurface = bot.tasks?.find((task) => task.threadId === bot.threadId)?.surface;
  const placed = placedPlaceChoices(bot, current);
  if (placed) return { options: placed.options, current, usingNow: liveSurface && liveSurface !== current ? placed.label(liveSurface) : null };
  const usingNow = liveSurface && liveSurface !== current ? placeLabel(liveSurface) : null;
  return { options, current, usingNow };
}

/** Where a bot of another place open in place may work, said without anything of this computer's: a browser, or letting
 * it choose. Any other place it works now shows, and is changed on its place's page, which knows what that place has. */
function placedPlaceChoices(bot: Bot, current: PlaceChoice): { options: PlaceOption[]; label: (place: Place) => string } | null {
  const where = placeOfBot(bot.id, ownServerName(bot.id));
  if (!where) return null;
  const label = (place: Place) => (place === "local" ? t("together.inPlace.ownComputer", { place: where.title }) : worksOnSimpleLabel(place, "other"));
  const offered: Place[] = ["browser"];
  return { label, options: [
    { value: "auto", label: t("computer.simple.dest.letItChoose") },
    ...offered.map((place) => ({ value: place, label: label(place) })),
    ...(current !== "auto" && !offered.includes(current as Place) ? [{ value: current, label: label(current as Place), disabled: true }] : []),
  ] };
}

/** Choosing where the bot works; `warning` is the question asked before this computer is handed over unasked. */
export function usePlaceChooser(bot: Bot, { patch, approvalMode }: Derived) {
  const dispatch = useStoreDispatch();
  const { options, current, usingNow } = usePlaceChoices(bot);
  const [localAutoWarning, setLocalAutoWarning] = useState<{ botId: string; patch: BotPatch } | null>(null);
  const choosePlace = (value: PlaceChoice) => {
    if (value === current || value === "off") return;
    if (value === "local" && approvalMode === "auto") {
      setLocalAutoWarning({ botId: bot.id, patch: { computer: "local", acknowledgeLocalAuto: true } });
      return;
    }
    patch(value === "browser" ? { computer: "browser", browser: true } : { computer: value === "auto" ? null : value });
  };
  const warning = (
    <LocalComputerAutoWarning
      open={localAutoWarning !== null}
      onCancel={() => setLocalAutoWarning(null)}
      onConfirm={() => {
        const target = localAutoWarning;
        setLocalAutoWarning(null);
        if (!target) return;
        dispatch({ type: "updateBot", botId: target.botId, patch: target.patch });
      }}
    />
  );
  return { options, current, usingNow, choosePlace, warning };
}

export function WherePage({ bot, derived }: { bot: Bot; derived: Derived }) {
  const { options, current, usingNow, choosePlace, warning } = usePlaceChooser(bot, derived);
  return (
    <>
      <Card>
        <div role="radiogroup" aria-label={t("computer.simple.whereWorks", { name: bot.name })} className="flex flex-col divide-y divide-ink/[0.05]">
          {options.map((option) => (
            <RadioRow
              key={option.value}
              data-panel-choice={option.value}
              title={option.label}
              hint={option.hint}
              checked={current === option.value}
              disabled={option.disabled}
              onClick={() => choosePlace(option.value)}
            />
          ))}
        </div>
      </Card>
      <CloudPreference bot={bot} patch={derived.patch} />
      {usingNow && <p data-panel-using-now className="mx-1 text-[13px] text-ink-secondary">{t("computer.simple.usingNow", { place: usingNow })}</p>}
      {warning}
    </>
  );
}

function useLatestScreen(bot: Bot): string | null {
  const screen = [...bot.messages].reverse().find((message) => message.kind === "screen" && (message.hasImage || message.png));
  return screen ? screenFramePreview({ threadId: bot.threadId, messageId: screen.id }, screen.mime).src : null;
}

export function ComputerCard({ bot }: { bot: Bot }) {
  const openComputer = useOpenComputer(bot);
  const screenSrc = useLatestScreen(bot);
  const screenOf = t("computer.screenOf", { name: bot.name });
  const state = t(bot.busy ? "mapComputer.state.working" : "mapComputer.state.asleep");
  const advanced = useAdvancedMode();
  const title = t("botPanel.tab.computer");
  return (
    <section data-panel-card="computer" aria-label={title}>
      <ListHeading>{title}</ListHeading>
      <div data-panel-card-surface="" className={panelCardSurfaceCls(advanced)}>
      <button
        type="button"
        data-panel-action="open-computer"
        aria-label={`${t("place.action.watch")}: ${screenOf}`}
        onClick={() => openComputer()}
        className={cn(rowCls, "w-full text-start hover:bg-ink/[0.03] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-border")}
      >
        <RowText title={t("remoteDesktop.title", { name: bot.name })} hint={state} />
        <span className="relative flex h-10 w-16 shrink-0 items-center justify-center overflow-hidden rounded-md bg-inset ring-1 ring-inset ring-ink/[0.06]">
          {screenSrc
            ? <img src={screenSrc} alt="" className="absolute inset-0 size-full object-cover" />
            : <span className="opacity-60"><BotAvatar bot={bot} size={24} state={bot.busy ? undefined : "sleeping"} animated={false} /></span>}
        </span>
      </button>
      </div>
    </section>
  );
}
