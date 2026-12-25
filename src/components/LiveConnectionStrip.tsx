import { useEffect, useState, useSyncExternalStore } from "react";
import { CloudOff, Loader2 } from "lucide-react";
import { cloudAsleep, onCloudPower } from "@/lib/cloud-power";
import { cloudWorkLine, useCloudWork, useNow } from "@/lib/cloud-work";
import { t } from "@/lib/i18n";
import { retryLiveEvents } from "@/lib/live-events";
import { noteRefusedRequest } from "@/lib/session-ended";
import { firstSnapshotArriving, onFirstSnapshotArriving } from "@/state/first-snapshot";

export const RECONNECTING_AFTER_MS = 4_000;
export const CONNECTION_HELP_AFTER_MS = 20_000;

/** The live stream is down: replies and other people's messages wait until it is back. A blip shorter than a few
 * seconds says nothing, nor does a first snapshot still coming in; a Cloud asleep has its own strip. While the window
 * says an operation of ours has this Cloud down (an update, a resize, a move: lib/cloud-work.ts), the strip says that
 * instead, calmly and with nothing to press. */
export function LiveConnectionStrip({ connected, hydrated }: { connected: boolean; hydrated: boolean }) {
  const [late, setLate] = useState(false);
  const [help, setHelp] = useState(false);
  const [online, setOnline] = useState(() => typeof navigator === "undefined" || navigator.onLine !== false);
  const [asleep, setAsleep] = useState(cloudAsleep);
  useEffect(() => onCloudPower(setAsleep), []);
  const loading = useSyncExternalStore(onFirstSnapshotArriving, firstSnapshotArriving);
  const down = !connected && !loading;
  useEffect(() => {
    const on = () => setOnline(true), off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);
  useEffect(() => {
    if (connected || asleep || !online) return;
    // The stream is a browser EventSource, so a refused handshake looks like any other drop. Ask the session endpoint
    // once it is late: an ended sign-in then shows the pairing page instead of "Connecting…" forever. Neither a sleeping
    // Cloud nor an offline device is woken just to ask.
    const probes = [RECONNECTING_AFTER_MS, CONNECTION_HELP_AFTER_MS].map((after) => setTimeout(noteRefusedRequest, after));
    return () => probes.forEach(clearTimeout);
  }, [connected, asleep, online]);
  useEffect(() => {
    setLate(false);
    setHelp(false);
    if (!down || asleep || !online) return;
    const timer = setTimeout(() => setLate(true), RECONNECTING_AFTER_MS);
    const helpTimer = setTimeout(() => setHelp(true), CONNECTION_HELP_AFTER_MS);
    return () => { clearTimeout(timer); clearTimeout(helpTimer); };
  }, [down, asleep, online]);
  // Asked only once the drop is long enough to say so (or a send got no answer), then less and less often (lib/cloud-work.ts).
  const work = useCloudWork(!connected && !asleep && online, late);
  const now = useNow(Boolean(work));
  if (asleep) return null;
  const notice = !online ? "offline" : down && work ? "working" : down && late && (hydrated || help) ? "reconnecting" : null;
  if (!notice) return null;
  if (notice === "working" && work) {
    return <div role="status" data-live-connection="working" className="flex flex-wrap items-center justify-center gap-2 border-b border-hairline/40 bg-panel px-3 py-1.5 text-[13px] text-ink-secondary">
      <Loader2 size={14} className="shrink-0 animate-spin" aria-hidden="true" />
      <span>{cloudWorkLine(work, now)}</span>
    </div>;
  }
  return <div role="status" data-live-connection={notice} className="flex flex-wrap items-center justify-center gap-2 border-b border-hairline/40 bg-panel px-3 py-1.5 text-[13px] text-ink-secondary">
    {notice === "offline" ? <CloudOff size={14} className="shrink-0" aria-hidden="true" /> : <Loader2 size={14} className="shrink-0 animate-spin" aria-hidden="true" />}
    <span>{t(notice === "offline" ? "liveConnection.offline" : help ? "liveConnection.help" : "liveConnection.reconnecting")}</span>
    {notice === "reconnecting" && help && <button type="button" onClick={retryLiveEvents} className="shrink-0 rounded px-2 py-1 text-ink underline underline-offset-2 hover:bg-raised focus-visible:outline-2 focus-visible:outline-offset-2">
      {t("liveConnection.retry")}
    </button>}
  </div>;
}
