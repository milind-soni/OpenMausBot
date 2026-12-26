import { useEffect, useState } from "react";

import type { ConfigStatus } from "@/state/config-status";
import { teamLayoutEnabled } from "./feature-flags";
import { useAdvancedMode } from "./interface-mode";
import { useReady } from "./once-ready";
import { rememberedTeamSignIn } from "./session";

/** How long a team's page waits for its settings before it is drawn without them. */
export const LAYOUT_WAIT_MS = 2_000;
const SWITCHED_OFF_KEY = "omb.team-layout-off";

function wasSwitchedOff(): boolean {
  try { return globalThis.localStorage?.getItem(SWITCHED_OFF_KEY) === "1"; } catch { return false; }
}
function rememberSwitch(off: boolean): void {
  try {
    if (off) globalThis.localStorage?.setItem(SWITCHED_OFF_KEY, "1");
    else globalThis.localStorage?.removeItem(SWITCHED_OFF_KEY);
  } catch {}
}

/** Whether the page can tell which layout it wears. A team's settings arrive after its bots, and what is drawn in between
 * would show the team's chats in the other layout first. */
export function useLayoutKnown(config: Pick<ConfigStatus, "team" | "features"> | null): boolean {
  const advanced = useAdvancedMode();
  const [teamPage] = useState(() => rememberedTeamSignIn() !== null && !wasSwitchedOff());
  const read = config !== null, off = Boolean(config?.team) && !teamLayoutEnabled(config);
  useEffect(() => { if (read) rememberSwitch(off); }, [read, off]);
  return useReady(read || advanced || !teamPage, LAYOUT_WAIT_MS);
}
