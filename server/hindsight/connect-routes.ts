// Where "Connect with Hindsight" is offered and its four routes. Only this computer's own owner may use them: the key
// Hindsight hands back is meant for the app on this computer, never for a page reached from another device.
import type { IncomingMessage } from "node:http";

import { fromPairedDevice, type RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "../routes/table.ts";
import type { HindsightConnect, HindsightConnectStatus } from "./connect.ts";

export const HINDSIGHT_CONNECT_PATH = "/api/hindsight/connect";

export interface HindsightConnectRoutesDeps {
  connect: HindsightConnect;
  /** False on a Cloud home or hosted workspace, where Hindsight is set up for everyone and this computer is not the person's. */
  offered: boolean;
}

const localOwner = (req: IncomingMessage, auth: RequestAuth): boolean =>
  auth.kind === "loopback" && auth.trust !== "service" && !fromPairedDevice(req, auth);

export function createHindsightConnectRoutes(deps: HindsightConnectRoutesDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json }) => {
    if (path !== HINDSIGHT_CONNECT_PATH && !path.startsWith(`${HINDSIGHT_CONNECT_PATH}/`)) return PASS;
    if (!deps.offered || !localOwner(req, auth)) return json(res, 403, { error: "Connect with Hindsight from the desktop app on this computer; elsewhere, paste a Hindsight key." });
    if (method === "POST" && path === `${HINDSIGHT_CONNECT_PATH}/start`) {
      try {
        return json(res, 200, await deps.connect.start());
      } catch {
        return json(res, 503, { error: "Connecting with Hindsight is not available here." });
      }
    }
    if (method === "POST" && path === `${HINDSIGHT_CONNECT_PATH}/cancel`) {
      deps.connect.cancel();
      return json(res, 200, { ok: true });
    }
    if (method === "GET" && path === `${HINDSIGHT_CONNECT_PATH}/status`) return json(res, 200, deps.connect.status() satisfies HindsightConnectStatus);
    if (method === "POST" && path === `${HINDSIGHT_CONNECT_PATH}/claim`) {
      const key = deps.connect.claim();
      return key ? json(res, 200, { key }) : json(res, 409, { error: "There is no Hindsight key waiting. Connect again." });
    }
    return json(res, 404, { error: "not found" });
  };
}
