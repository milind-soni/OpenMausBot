import { useEffect, useState } from "react";

import type { Action } from "@/state/store";
import { takeConnectRequest, type TeamAdminSection } from "./connect-link";
import { useOwnerOrAdmin } from "./use-owner-or-admin";
import { replaceUrl } from "./replace-url";

/** Opens the page a `/?connect=` link asks for, once, and leaves the address clean. A page only an admin is shown opens
 * when this person is known to be one, and never for anyone else. `config`: null until this place has said what it is. */
export function useConnectLink(dispatch: (action: Action) => void, config: { team?: unknown; customers?: true } | null): void {
  const admin = useOwnerOrAdmin();
  const [adminSection, setAdminSection] = useState<TeamAdminSection | "customers" | null>(null);
  useEffect(() => {
    const request = takeConnectRequest(window.location.href);
    if (!request) return;
    replaceUrl(request.rest);
    if ("teamAdminSection" in request) setAdminSection(request.teamAdminSection);
    else if ("customers" in request) setAdminSection("customers");
    else dispatch("section" in request ? { type: "toggleAppSettings", open: true, section: request.section } : { type: "togglePlugins", open: true, surface: request.surface });
  }, [dispatch]);
  const known = config !== null && admin === true;
  const shown = known && Boolean(adminSection === "customers" ? config.customers : config.team);
  useEffect(() => {
    if (!adminSection || !known) return;
    setAdminSection(null);
    if (shown) dispatch({ type: "toggleAppSettings", open: true, section: adminSection });
  }, [adminSection, known, shown, dispatch]);
}
