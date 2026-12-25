import { useCallback, useEffect, useRef, useState } from "react";

import type { McpServerListing } from "@/components/mcp-draft";
import type { ToolkitCard } from "@/components/ServiceIcon";
import { loadAppCatalog, type AppCatalog } from "@/lib/app-catalog-cache";
import { preloadConnectedApps } from "@/lib/connected-apps";
import type { ConnectorStatus } from "@/lib/connector-status";
import { updateMcpServers } from "@/lib/mcp-servers";
import { readMemberConnections, readMyConnections, readOwnCatalog, type MyConnections } from "@/lib/team-apps";
import { useTeamRule } from "@/lib/team-rules";
import { api } from "@/state/store";

/** What only an owner or admin is told: the team's own connections as they stand. */
export interface TeamConnections {
  services: Record<string, ConnectorStatus>;
  /** False while the server could not read them, so nothing may be concluded from an app not being listed. */
  complete: boolean;
  servers: McpServerListing[];
}

/** The connections on the Apps page: a person's own for everyone, the team's for its admins alone (`admin` null: not
 * known yet). Read again when the person comes back, as a sign-in ends in another tab, and when the team's rule changes. */
export function useTeamConnections(admin: boolean | null) {
  const [mine, setMine] = useState<MyConnections | null>(null);
  const [team, setTeam] = useState<TeamConnections | null>(null);
  const [failed, setFailed] = useState(false);
  const reads = useRef(0);
  const mayConnect = useTeamRule("connectApps");

  const reload = useCallback(async (fresh = false) => {
    const read = ++reads.current;
    const [own, shared] = await Promise.allSettled([
      admin ? readMyConnections() : readMemberConnections(),
      admin ? Promise.all([preloadConnectedApps(fresh), api<{ servers?: McpServerListing[] }>("/api/mcp/servers")]) : null,
    ]);
    if (read !== reads.current) return;
    setFailed(own.status === "rejected" || shared.status === "rejected");
    if (own.status === "fulfilled") setMine(own.value);
    if (shared.status === "fulfilled" && shared.value) {
      const [inventory, { servers = [] }] = shared.value;
      updateMcpServers(servers);
      setTeam({ services: inventory.services, complete: inventory.authoritative, servers });
    }
  }, [admin]);

  useEffect(() => {
    if (admin === null) return;
    void reload();
    const back = () => { void reload(); };
    window.addEventListener("focus", back);
    return () => { reads.current += 1; window.removeEventListener("focus", back); };
  }, [admin, mayConnect, reload]);

  return { mine, team, failed, reload };
}

export interface Catalog { cards: ToolkitCard[]; setup: AppCatalog["setup"] }

/** The apps this person could add, read once they ask: an admin's whole catalog, a member's own share of it. */
export function useAddableApps(admin: boolean): Catalog | "failed" | null {
  const [catalog, setCatalog] = useState<Catalog | "failed" | null>(null);
  useEffect(() => {
    let live = true;
    const read = admin ? loadAppCatalog().then(({ cards, setup }) => ({ cards: setup && setup !== "ready" ? [] : cards, setup })) : readOwnCatalog().then((cards) => ({ cards, setup: "ready" as const }));
    void read.then((next) => { if (live) setCatalog(next); }, () => { if (live) setCatalog("failed"); });
    return () => { live = false; };
  }, [admin]);
  return catalog;
}
