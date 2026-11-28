import { useCallback, useState } from "react";
import { Settings } from "lucide-react";
import { DashboardPhotoBackground, PhotoFrameConfiguration } from "../dashboard/PhotoFramePlugin";
import type { WidgetSetup } from "../dashboard/widget";

export function PhotoFramePage({ botId }: { botId: string }) {
  const [view, setView] = useState<"presentation" | "configuration" | null>(null);
  const [setup, setSetup] = useState<WidgetSetup>("checking");
  const currentView = view ?? "presentation";
  const reportSetup = useCallback((status: WidgetSetup) => {
    setSetup(status);
    if (status !== "checking") setView((current) => current ?? (status === "ready" ? "presentation" : "configuration"));
  }, []);

  return <div data-ui-interface-layout="plugin:google-photos" aria-label="Google Photos photo frame" className="relative isolate h-full min-h-0 w-full">
    {currentView === "presentation" && <DashboardPhotoBackground botId={botId} onSetupChange={reportSetup} />}
    {currentView === "presentation" && setup === "checking" && <p role="status" className="relative z-10 p-4 pt-16 text-sm text-ink-secondary">Loading photo frame…</p>}
    {currentView === "configuration" && <div className="relative z-10 h-full overflow-y-auto overscroll-contain p-4 pt-16 pb-16">
      <div className="mx-auto max-w-2xl"><PhotoFrameConfiguration botId={botId} onShowFrame={() => setView("presentation")} /></div>
    </div>}
    <button type="button" aria-label="Configure photo frame" aria-pressed={currentView === "configuration"} title="Configure photo frame" className="ui-icon-button absolute bottom-3 end-3 z-10 size-10 rounded-full bg-card" onClick={() => setView(currentView === "configuration" ? "presentation" : "configuration")}>
      <Settings aria-hidden="true" size={18} />
    </button>
  </div>;
}
