import { ChevronLeft, Settings } from "lucide-react";
import { cn } from "@/lib/cn";
import type { ComputerPanelView } from "@/lib/computer-panel-view";
import { t } from "@/lib/i18n";
import { roundButtonCls } from "./bot-panel/rows";
import { PANEL_TABS } from "./computer-panel-tabs";

/** Advanced's way from the panel to the bot's settings, at the start of the panel's top row. */
export function PanelBotSettingsButton({ onClick }: { onClick: () => void }) {
  return (
    <button onClick={onClick} title={t("computer.botSettings")}
      className="absolute left-0 top-1/2 -translate-y-1/2 rounded-md p-1 text-ink-secondary hover:bg-control hover:text-ink">
      <Settings size={18} />
    </button>
  );
}

export function SimplePanelHeading({ botName, view, onChoose, onPanel }: {
  botName: string; view: ComputerPanelView; onChoose: (view: ComputerPanelView) => void; onPanel: () => void;
}) {
  const toScreen = view !== "computer";
  const label = t(toScreen ? PANEL_TABS.computer.label : "chat.openBotPanel");
  return (
    <>
      <button type="button" data-computer-panel-back={toScreen ? "screen" : "panel"} onClick={() => (toScreen ? onChoose("computer") : onPanel())}
        aria-label={label} title={label} className={cn(roundButtonCls, "absolute start-0 top-1/2 -translate-y-1/2")}>
        <ChevronLeft size={16} aria-hidden="true" className="pointer-events-none rtl:-scale-x-100" />
      </button>
      <span data-computer-panel-title data-tour="computer-title" className="mx-20 truncate text-[14px] font-medium text-ink">{t("remoteDesktop.title", { name: botName })}</span>
    </>
  );
}
