import { Monitor } from "lucide-react";
import type { Message } from "@/state/store";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { rememberComputerPanelOpen } from "@/lib/computer-panel-focus";
import { writeComputerPanelView } from "@/lib/computer-panel-view";
import { liveScreenPlace, type EffectivePlace } from "@/lib/place";
import { COMPACT_BUBBLE } from "@/lib/compact-chip";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";

/** A "Watch" pill in the chat header while a running tool call is using the bot's screen and the Screen panel is
 * closed, so the person can see what the bot is doing without hunting for the monitor button. It opens the panel on
 * the tab that shows that tool (Browser or Screen), not the tab last viewed. */
export function WatchScreenButton({ botId, messages, liveTools, place }: { botId: string; messages: readonly Message[]; liveTools: ReadonlySet<string>; place: EffectivePlace }) {
  const computerOpen = useStoreSelector((state) => state.computerOpen);
  const dispatch = useStoreDispatch();
  const screen = computerOpen ? null : liveScreenPlace(messages, liveTools, place);
  if (!screen) return null;
  return (
    <button
      data-testid="watch-screen"
      onClick={(event) => { writeComputerPanelView(botId, screen === "browser" ? "browser" : "computer"); rememberComputerPanelOpen({ botId, opener: event.currentTarget, tabs: event.detail === 0, browser: screen === "browser" }); dispatch({ type: "toggleComputer", open: true }); }}
      className={cn("flex items-center gap-1.5 rounded-full border border-hairline/40 bg-raised/60 h-9 px-3 text-[13px] text-ink-secondary hover:bg-raised hover:text-ink", COMPACT_BUBBLE)}
      title={t("chat.watchScreenHint")}
    >
      <Monitor size={13} aria-hidden="true" />
      <span>{t("chat.watchScreen")}</span>
    </button>
  );
}
