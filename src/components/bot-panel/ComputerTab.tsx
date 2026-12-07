import { useEffect, useState, type ReactNode } from "react";
import { KeyRound, Monitor } from "lucide-react";

import { cn } from "@/lib/cn";
import { writeComputerPanelView, type ComputerPanelView } from "@/lib/computer-panel-view";
import { t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import type { Place } from "@/lib/place";
import { placeHasIssue, worksOnSimpleLabel } from "@/lib/place-view";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { api, type Bot } from "@/state/store";
import { BotAvatar } from "../Avatar";
import { useDesktopCapabilities } from "../DesktopCapabilities";
import { LocalComputerAutoWarning } from "../LocalComputerAutoWarning";
import { usePlaceViews } from "../PlaceChip";
import { screenFramePreview } from "../ScreenFrame";
import { CloudPreference } from "../bot-settings/AccessSection";
import type { BotPatch, useBotSettingsDerived } from "../bot-settings/useBotSettingsDerived";
import type { SimplePageId } from "./page-registry";
import { Card, ListHeading, NavRow, panelCardSurfaceCls, panelTabStackCls, RadioRow, rowCls, RowText } from "./rows";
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
    writeComputerPanelView(bot.id, view);
    if (!computerOpen) holdSidePanelForHandoff();
    dispatch({ type: "toggleSettings", open: false });
    dispatch({ type: "toggleComputer", open: true });
  };
}

/** How many sites the bot's own browser is signed in to; null until read, and never asked for by a non-owner. */
function useSignedInCount(bot: Pick<Bot, "id">, enabled: boolean): number | null {
  const [count, setCount] = useState<{ botId: string; count: number } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void api(`/api/browser-sites?bot=${encodeURIComponent(bot.id)}`)
      .then((answer: { sites?: unknown[] }) => { if (!cancelled) setCount({ botId: bot.id, count: answer.sites?.length ?? 0 }); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [bot.id, enabled]);
  return count?.botId === bot.id ? count.count : null;
}

function usePlaceChoices(bot: Bot) {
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
  const usingNow = liveSurface && liveSurface !== current ? placeLabel(liveSurface) : null;
  const currentLabel = options.find((option) => option.value === current)?.label
    ?? (current === "auto" || current === "off" ? undefined : placeLabel(current));
  return { options, current, currentLabel, usingNow };
}

export function WherePage({ bot, derived }: { bot: Bot; derived: Derived }) {
  const dispatch = useStoreDispatch();
  const { options, current, usingNow } = usePlaceChoices(bot);
  const [localAutoWarning, setLocalAutoWarning] = useState<{ botId: string; patch: BotPatch } | null>(null);
  const { patch, approvalMode } = derived;
  const choosePlace = (value: PlaceChoice) => {
    if (value === current || value === "off") return;
    if (value === "local" && approvalMode === "auto") {
      setLocalAutoWarning({ botId: bot.id, patch: { computer: "local", acknowledgeLocalAuto: true } });
      return;
    }
    patch(value === "browser" ? { computer: "browser", browser: true } : { computer: value === "auto" ? null : value });
  };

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
      <CloudPreference bot={bot} patch={patch} />
      {usingNow && <p data-panel-using-now className="mx-1 text-[13px] text-ink-secondary">{t("computer.simple.usingNow", { place: usingNow })}</p>}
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

export function ComputerTab({ bot, derived, onOpen, screen: showScreen = true, label }: { bot: Bot; derived: Derived; onOpen: (page: SimplePageId) => void; screen?: boolean; label?: ReactNode }) {
  const openComputer = useOpenComputer(bot);
  const ownerOrAdmin = useOwnerOrAdmin();
  const { browserEnabled } = derived;
  const signedIn = useSignedInCount(bot, browserEnabled && bot.computer !== "off" && ownerOrAdmin !== false);
  const { currentLabel, usingNow } = usePlaceChoices(bot);
  const screenOf = t("computer.screenOf", { name: bot.name });
  const screenSrc = useLatestScreen(bot);
  const where = (
    <Card anchor="where" label={label}>
      <NavRow
        data-panel-page="where"
        icon={Monitor}
        title={t("computer.simple.whereWorks", { name: bot.name })}
        hint={usingNow ? t("computer.simple.usingNow", { place: usingNow }) : undefined}
        value={currentLabel}
        onClick={() => onOpen("where")}
      />
      <NavRow
        data-panel-page="browser"
        icon={KeyRound}
        title={t("settings.sites.title")}
        value={signedIn ?? undefined}
        onClick={() => onOpen("browser")}
      />
    </Card>
  );
  if (!showScreen) return where;

  return (
    <div data-panel-tabpanel="computer" className={panelTabStackCls}>
      <div className="flex flex-col gap-1.5">
        <button
          type="button"
          data-panel-action="open-computer"
          aria-label={`${t("place.action.watch")}: ${screenOf}`}
          onClick={() => openComputer()}
          className="group relative flex aspect-[16/10] w-full flex-col items-center justify-center gap-2 overflow-hidden rounded-xl bg-composer ring-1 ring-inset ring-ink/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-border"
        >
          {screenSrc ? (
            <img src={screenSrc} alt="" className="absolute inset-0 size-full object-cover" />
          ) : bot.busy ? (
            <>
              <span className="opacity-55"><BotAvatar bot={bot} size={52} animated={false} /></span>
              <span className="max-w-[80%] text-center text-[13px] text-ink-secondary">{t("botPanel.screen.working")}</span>
            </>
          ) : (
            <>
              <span className="opacity-60"><BotAvatar bot={bot} size={44} state="sleeping" animated={false} /></span>
              <span className="max-w-[80%] text-center text-[13px] font-medium text-ink">{t("botPanel.screen.resting")}</span>
            </>
          )}
          <span
            aria-hidden="true"
            className="absolute bottom-2.5 right-2.5 flex h-7 items-center gap-1.5 rounded-full border border-ink/10 bg-panel/80 px-2.5 text-[12px] text-ink opacity-0 backdrop-blur-sm transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 touch:opacity-100"
          >
            <Monitor size={13} aria-hidden="true" />
            {t("place.action.watch")}
          </span>
        </button>
        <div className="text-center text-[13px] text-ink-tertiary">{screenOf}</div>
      </div>
      {where}
    </div>
  );
}
