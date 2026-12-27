import { useEffect, useState } from "react";
import { CloudOff, Loader2 } from "lucide-react";
import { cloudAsleep, onCloudPower } from "@/lib/cloud-power";
import { cloudWorkLine, useCloudWork, useNow } from "@/lib/cloud-work";
import { t } from "@/lib/i18n";
import { retryLiveEvents } from "@/lib/live-events";
import { noteRefusedRequest } from "@/lib/session-ended";
import { useOnline } from "@/lib/use-online";

export const RECONNECTING_AFTER_MS = 4_000;
export const CONNECTION_HELP_AFTER_MS = 20_000;

/** The live stream is down: replies and other people's messages wait until it is back. A blip shorter than a few
 * seconds says nothing; a Cloud asleep has its own strip. While the window says an operation of ours has this Cloud down (an
 * update, a resize, a move: lib/cloud-work.ts), the strip says that instead, calmly and with nothing to press. `brief`: in
 * a few words, for a strip that is one line high on a phone too. */
export function LiveConnectionStrip({ connected, hydrated, brief = false }: { connected: boolean; hydrated: boolean; brief?: boolean }) {
  const [late, setLate] = useState(false);
  const [lateWithChats, setLateWithChats] = useState(false);
  const [help, setHelp] = useState(false);
  const online = useOnline();
  const [asleep, setAsleep] = useState(cloudAsleep);
  useEffect(() => onCloudPower(setAsleep), []);
  useEffect(() => {
    setLate(false);
    setHelp(false);
    if (connected || asleep || !online) return;
    // The stream is a browser EventSource, so a refused handshake looks like any other drop. Ask the session endpoint
    // once it is late: an ended sign-in then shows the pairing page instead of "Connecting…" forever. Neither a sleeping
    // Cloud nor an offline device is woken just to ask.
    const probe = setTimeout(() => noteRefusedRequest(), RECONNECTING_AFTER_MS);
    const timer = setTimeout(() => setLate(true), RECONNECTING_AFTER_MS);
    const helpTimer = setTimeout(() => { setHelp(true); noteRefusedRequest(); }, CONNECTION_HELP_AFTER_MS);
    return () => { clearTimeout(probe); clearTimeout(timer); clearTimeout(helpTimer); };
  }, [connected, asleep, online]);
  // Counts again from the first chats: a slow device busy drawing them reads the stream's answer only afterwards.
  useEffect(() => {
    setLateWithChats(false);
    if (connected || asleep || !online || !hydrated) return;
    const timer = setTimeout(() => setLateWithChats(true), RECONNECTING_AFTER_MS);
    return () => clearTimeout(timer);
  }, [connected, asleep, online, hydrated]);
  // Asked only once the drop is long enough to say so (or a send got no answer), then less and less often (lib/cloud-work.ts).
  const work = useCloudWork(!connected && !asleep && online, late);
  const now = useNow(Boolean(work));
  if (asleep) return null;
  const notice = !online ? "offline" : !connected && work ? "working" : !connected && (lateWithChats || help) ? "reconnecting" : null;
  if (!notice) return null;
  if (notice === "working" && work) {
    return <div role="status" data-live-connection="working" className="flex flex-wrap items-center justify-center gap-2 border-b border-hairline/40 bg-panel px-3 py-1.5 text-[13px] text-ink-secondary">
      <Loader2 size={14} className="shrink-0 animate-spin" aria-hidden="true" />
      <span>{cloudWorkLine(work, now)}</span>
    </div>;
  }
  const words = notice === "offline" ? "liveConnection.offline" : help ? "liveConnection.help" : "liveConnection.reconnecting";
  const few = notice === "offline" ? "liveConnection.offlineBrief" : help ? "liveConnection.helpBrief" : "places.switch.place.reconnecting";
  return <div role="status" data-live-connection={notice} className="flex flex-wrap items-center justify-center gap-2 border-b border-hairline/40 bg-panel px-3 py-1.5 text-[13px] text-ink-secondary">
    {notice === "offline" ? <CloudOff size={14} className="shrink-0" aria-hidden="true" /> : <Loader2 size={14} className="shrink-0 animate-spin" aria-hidden="true" />}
    <span title={brief ? t(words) : undefined}>{t(brief ? few : words)}</span>
    {notice === "reconnecting" && help && <button type="button" onClick={retryLiveEvents} className="shrink-0 rounded px-2 py-1 text-ink underline underline-offset-2 hover:bg-raised focus-visible:outline-2 focus-visible:outline-offset-2">
      {t(brief ? "common.tryAgain" : "liveConnection.retry")}
    </button>}
  </div>;
}
