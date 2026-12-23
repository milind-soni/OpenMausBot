import { ChevronLeft, ChevronRight, Settings } from "lucide-react";
import { cn } from "@/lib/cn";
import { tabOfView, type ComputerPanelView } from "@/lib/computer-panel-view";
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
  const toScreen = tabOfView(view) !== "computer";
  const label = t(toScreen ? PANEL_TABS.computer.label : "chat.openBotPanel");
  const heading = t("remoteDesktop.title", { name: botName });
  return (
    <>
      <button type="button" data-computer-panel-back={toScreen ? "screen" : "panel"} onClick={() => (toScreen ? onChoose("computer") : onPanel())}
        aria-label={label} title={label} className={cn(roundButtonCls, "absolute start-0 top-1/2 -translate-y-1/2")}>
        <ChevronLeft size={16} aria-hidden="true" className="pointer-events-none rtl:-scale-x-100" />
      </button>
      <span data-computer-panel-title data-tour="computer-title" title={heading} className="mx-11 truncate text-[14px] font-medium text-ink">{heading}</span>
    </>
  );
}

export function SimplePanelLinks({ views, onChoose }: { views: ComputerPanelView[]; onChoose: (view: ComputerPanelView) => void }) {
  if (views.length === 0) return null;
  return (
    <div data-computer-panel-links="" className="mt-3 divide-y divide-ink/[0.05] overflow-hidden rounded-xl bg-card">
      {views.map((view) => {
        if (view === "remote") return null;
        const { Icon, label } = PANEL_TABS[view];
        return (
          <button key={view} type="button" data-computer-panel-link={view} onClick={() => onChoose(view)}
            className="flex w-full items-center gap-2.5 px-4 py-3 text-start text-[14px] text-ink transition-colors duration-[120ms] hover:bg-ink/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus active:bg-ink/[0.08] motion-reduce:transition-none">
            <Icon size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />
            <span className="min-w-0 flex-1 truncate">{t(label)}</span>
            <ChevronRight size={12} aria-hidden="true" className="shrink-0 text-ink-secondary rtl:-scale-x-100" />
          </button>
        );
      })}
    </div>
  );
}
