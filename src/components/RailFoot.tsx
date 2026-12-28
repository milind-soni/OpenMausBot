import { useEffect, useState } from "react";
import { useStoreDispatch } from "@/state/store-select";

import { useAnnouncements } from "./announcements/use-announcements";
import { AboutDialog } from "./lazy-views";
/** On the page beside the window's rail: opens what the rail's foot asks for, and tells the rail when there is news. */
export function RailFootRelay() {
  const dispatch = useStoreDispatch();
  const { unread } = useAnnouncements();
  const [about, setAbout] = useState(false);
  useEffect(() => window.ogb?.rail?.onAct?.((action) => {
    if (action === "team-map") dispatch({ type: "showTeamMap" });
    else if (action === "plan" || action === "usage") dispatch({ type: "toggleAppSettings", open: true, section: action });
    else if (action === "announcements") dispatch({ type: "showAnnouncements" });
    else if (action === "shortcuts") dispatch({ type: "toggleShortcuts", open: true });
    else setAbout(true);
  }), [dispatch]);
  useEffect(() => { void window.ogb?.rail?.setUnread?.(unread)?.catch(() => {}); }, [unread]);
  return about ? <AboutDialog open onClose={() => setAbout(false)} /> : null;
}
