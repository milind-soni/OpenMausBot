// The side panels of a bot of another place opened in place here: its whole bot panel, the one every bot has, read and
// changed at its place (src/lib/place-panel.ts), and its computer's screen. The screen here is a still the place takes
// on request, refreshed while it is shown: a live view and taking over open only from the place's own machine, so they
// stay on the place's own page, which a link here opens at that bot.
import { useCallback, useEffect, useRef, useState } from "react";
import { ExternalLink, Loader2, RefreshCw, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { openPlacedBotThere, placedWords } from "@/lib/place-chat";
import { placeEditorRequest, readPlaceRoutines, usePlacePanelSource } from "@/lib/place-panel";
import { api } from "@/state/api";
import type { Bot } from "@/state/store";
import { StoreSourceContext } from "@/state/store-context";
import { useStoreDispatch, useStoreSelector, useStoreSourceOver } from "@/state/store-select";
// Lazy, as every bot's panel is: the launch bundle leaves the bot panel out (lazy-screens.test.ts).
import { BotSettingsDialog } from "./lazy-screens";
import { BotEditorContext } from "./bot-settings/BotEditorContext";
import { sidePanelCls } from "./bot-panel/side-panel";
import { useCaptionChrome } from "./DesktopCapabilities";

/** How often the still of the screen is taken again while it is shown. */
const STILL_MS = 30_000;

export function PlacedBotPanel({ bot, overlay = false }: { bot: Bot; overlay?: boolean }) {
  const settingsOpen = useStoreSelector((state) => state.settingsOpen), computerOpen = useStoreSelector((state) => state.computerOpen);
  const dispatch = useStoreDispatch();
  const showError = useCallback((error: unknown) => dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) }), [dispatch]);
  const source = usePlacePanelSource(useStoreSourceOver(), bot.id, showError);
  const [editor] = useState(() => {
    const request = placeEditorRequest(bot.id);
    // A picture is kept on this computer when uploaded: it would never reach the place. Asking for it says so.
    return { request, uploadAvatar: () => request("/api/attachments", { method: "POST" }) as Promise<string> };
  });
  useEffect(() => { void readPlaceRoutines(bot.id); }, [bot.id]);
  return <StoreSourceContext value={source}>
    <BotEditorContext value={editor}>
      {settingsOpen && <BotSettingsDialog bot={bot} overlay={overlay} />}
      {computerOpen && <PlacedScreen bot={bot} overlay={overlay} />}
    </BotEditorContext>
  </StoreSourceContext>;
}

/** A still of the bot's screen at its place, and the way to its live view there. */
function PlacedScreen({ bot, overlay }: { bot: Bot; overlay: boolean }) {
  const dispatch = useStoreDispatch();
  const { dragProps } = useCaptionChrome();
  const [frame, setFrame] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const latest = useRef(0);
  const shoot = useCallback(async (background: boolean) => {
    const mine = ++latest.current;
    setBusy(true);
    try {
      const { png, format } = await api<{ png?: unknown; format?: unknown }>(`/api/bots/${encodeURIComponent(bot.id)}/computer/screenshot?threadId=${encodeURIComponent(bot.threadId)}`,
        { method: "POST", body: "{}", background, timeoutMs: 90_000 });
      if (mine !== latest.current) return;
      if (typeof png !== "string" || !png) throw new Error(t("computer.err.emptyFrame"));
      setFrame(`data:${format === "jpeg" ? "image/jpeg" : "image/png"};base64,${png}`);
      setFailed(null);
    } catch (error) {
      if (mine === latest.current) setFailed(error instanceof Error ? error.message : String(error));
    } finally {
      if (mine === latest.current) setBusy(false);
    }
  }, [bot.id, bot.threadId]);
  // The first still is the person's own ask; the ones after it are background work, which never wakes a sleeping place.
  useEffect(() => {
    void shoot(false);
    const timer = setInterval(() => void shoot(true), STILL_MS);
    return () => { clearInterval(timer); latest.current += 1; };
  }, [shoot]);
  const close = () => dispatch({ type: "toggleComputer", open: false });
  const title = t("computer.screenOf", { name: bot.name });
  return <aside role="dialog" aria-label={title} data-placed-screen="" data-csd-overlay={overlay ? "" : undefined} className={sidePanelCls(overlay, "bot")}>
    <div {...dragProps} className="flex shrink-0 items-center justify-between gap-2 px-4 py-3">
      <span className="truncate text-[15px] font-semibold text-ink">{title}</span>
      <div className="flex items-center gap-1">
        <button type="button" onClick={() => void shoot(false)} disabled={busy} aria-label={t("computer.preview.retry")} title={t("computer.preview.retry")}
          className="rounded-md p-1 text-ink-secondary hover:bg-control hover:text-ink disabled:opacity-50">
          {busy ? <Loader2 size={16} className="animate-spin" /> : <RefreshCw size={16} />}
        </button>
        <button type="button" onClick={close} aria-label={t("computer.close")} className="rounded-md p-1 text-ink-secondary hover:bg-control hover:text-ink"><X size={18} className="pointer-events-none" /></button>
      </div>
    </div>
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pb-4">
      {frame
        ? <img src={frame} alt={title} className="w-full rounded-lg border border-hairline/40" />
        : <div className={cn("flex aspect-video items-center justify-center rounded-lg bg-raised text-[13px] text-ink-secondary", failed && "px-4 text-center")}>
          {failed ?? <Loader2 size={18} className="animate-spin" aria-label={t("computer.preview.connectingScreen")} />}
        </div>}
      {frame && failed && <p className="text-[13px] text-ink-secondary">{failed}</p>}
      <button type="button" data-placed-live="" onClick={() => { close(); openPlacedBotThere(bot.id); }}
        className="flex h-9 items-center justify-center gap-2 self-start rounded-full bg-raised px-3.5 text-[13px] font-medium text-ink hover:bg-raised-hover">
        <ExternalLink size={14} aria-hidden="true" />{placedWords(bot.id, "liveThere")}
      </button>
    </div>
  </aside>;
}
