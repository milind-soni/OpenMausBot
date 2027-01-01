// GET /api/connectors/catalog    the apps the Apps page lists
// GET /api/connectors/connected  which of them are connected
import type { AppConfig } from "../config.ts";
import type * as Composio from "../composio.ts";
import type { ConnectorServiceState } from "../composio.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface ConnectorListingDeps {
  cfg(): AppConfig;
  composio: Pick<typeof Composio, "listToolkits" | "configured" | "connectionMode" | "connectorSetup" | "connectorAvailability" | "sharedConnectedInventory">;
  /** The desktop app or a Cloud home: a host the managed service comes with. */
  managedHost: boolean;
  /** Someone opened the apps: a host still registering with the managed service tries again now. */
  wanted(): void;
  /** On a Team Cloud, the asking person's own apps in place of the team's for the apps that are each person's. */
  own?(auth: RequestAuth, services: Record<string, ConnectorServiceState>): Promise<{ services: Record<string, unknown>; ownApps?: true }>;
}

export function createConnectorListingRoutes(deps: ConnectorListingDeps): RouteHandler {
  const { composio } = deps;
  return async ({ req, res, path, method, auth, json }) => {
    if (method !== "GET") return PASS;
    if (path === "/api/connectors/catalog") {
      deps.wanted();
      const cfg = deps.cfg();
      const { cards, source, pagination } = await composio.listToolkits(cfg);
      return json(res, 200, {
        configured: composio.configured(cfg),
        mode: composio.connectionMode(cfg),
        setup: composio.connectorSetup(cfg, deps.managedHost),
        source,
        cards,
        ...(pagination ? { pagination } : {}),
      });
    }
    if (path === "/api/connectors/connected") {
      const cfg = deps.cfg();
      const availability = composio.connectorAvailability(cfg);
      if (availability !== "configured") {
        return json(res, 200, {
          configured: false,
          credentialStore: availability === "unreadable" ? "unavailable" : "ok",
          services: {},
        });
      }
      // The page's Refresh asks with no-cache; every other reader shares one read.
      const inventory = await composio.sharedConnectedInventory(cfg, { fresh: req.headers["cache-control"] === "no-cache" });
      return json(res, 200, {
        configured: true,
        credentialStore: "ok",
        inventoryComplete: inventory.complete,
        ...(deps.own ? await deps.own(auth, inventory.services) : { services: inventory.services }),
      });
    }
    return PASS;
  };
}
