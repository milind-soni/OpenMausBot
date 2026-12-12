import type { MouseEvent, ReactNode } from "react";
import { Monitor } from "lucide-react";
import type { Message } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { rememberComputerPanelOpen } from "@/lib/computer-panel-focus";
import { writeComputerPanelView } from "@/lib/computer-panel-view";
import { liveScreenPlace, type EffectivePlace } from "@/lib/place";
import { COMPACT_BUBBLE } from "@/lib/compact-chip";
import { cn } from "@/lib/cn";
import { ELEVATED_FLOAT, ELEVATED_HOVER } from "./elevated";
import { t } from "@/lib/i18n";

/** The screen a running tool call is using while the Screen panel is closed, and the click that opens the panel on it. */
export function useWatchScreen(botId: string, messages: readonly Message[], liveTools: ReadonlySet<string>, place: EffectivePlace) {
  const computerOpen = useStoreSelector((state) => state.computerOpen);
  const dispatch = useStoreDispatch();
  const screen = computerOpen ? null : liveScreenPlace(messages, liveTools, place);
  const watch = (event: MouseEvent<HTMLElement>) => { writeComputerPanelView(botId, screen === "browser" ? "browser" : "computer"); rememberComputerPanelOpen({ botId, opener: event.currentTarget, tabs: event.detail === 0, browser: screen === "browser" }); dispatch({ type: "toggleComputer", open: true }); };
  return { screen, watch };
}

/** A "Watch" pill in the chat header while a running tool call is using the bot's screen and the Screen panel is
 * closed, so the person can see what the bot is doing without hunting for the monitor button. It opens the panel on
 * the tab that shows that tool (Browser or Screen), not the tab last viewed. */
export function WatchScreenButton({ botId, messages, liveTools, place, idle }: { botId: string; messages: readonly Message[]; liveTools: ReadonlySet<string>; place: EffectivePlace;
  /** Simple's header has one round monitor button beside the model: this one while a screen is live, `idle` (the computer toggle) otherwise. */
  idle?: ReactNode }) {
  const { screen, watch } = useWatchScreen(botId, messages, liveTools, place);
  if (!screen) return idle ?? null;
  const round = idle !== undefined;
  return (
    <button
      data-testid="watch-screen"
      onClick={watch}
      data-tour={round ? "computer" : undefined}
      className={cn("flex items-center rounded-full text-ink-secondary hover:text-ink", ELEVATED_FLOAT, ELEVATED_HOVER, round ? "relative size-9 justify-center" : cn("h-9 gap-1.5 px-3 text-[13px]", COMPACT_BUBBLE))}
      title={t("chat.watchScreenHint")} aria-label={t("chat.watchScreen")}
    >
      <Monitor size={round ? 16 : 13} aria-hidden="true" />
      {round ? <span aria-hidden="true" className="absolute end-1 top-1 size-1.5 animate-pulse motion-reduce:animate-none rounded-full bg-success" /> : <span>{t("chat.watchScreen")}</span>}
    </button>
  );
}
