import { z } from "zod";

import type { SharedComputerControl } from "../shared-computer-control.ts";
import { PASS, type RouteHandler } from "./pass.ts";

const leaseBodySchema = z.object({
  id: z.string().uuid(),
  action: z.enum(["acquire", "release", "renew"]),
});

export interface SharedComputerControlRouteDeps {
  enabled(): boolean;
  computerRefusal(): string | null | undefined;
  control: Pick<SharedComputerControl, "acquire" | "release" | "renew">;
}

/** Coordinates local bot screen leases with lent remote screen actions so they do not use the screen at once. */
export function createSharedComputerControlRoutes(deps: SharedComputerControlRouteDeps): RouteHandler {
  const { enabled, computerRefusal, control } = deps;
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (method !== "POST" || path !== "/api/desktop/shared-computer-control" || !enabled()) return PASS;
    if (auth.kind !== "loopback") return json(res, 403, { error: "Local desktop only" });
    const body = await readBody(req, 1024);
    if (!enabled()) return json(res, 404, { error: `no route: ${method} ${path}` });
    const parsed = leaseBodySchema.safeParse(body);
    if (!parsed.success) return json(res, 400, { error: "Invalid computer lease" });
    if (parsed.data.action === "release") {
      control.release(parsed.data.id);
    } else if (parsed.data.action === "renew") {
      control.renew(parsed.data.id);
    } else {
      const refusal = computerRefusal();
      if (refusal) return json(res, 403, { error: refusal, code: "managed_policy" });
      const busy = control.acquire(parsed.data.id);
      if (busy) return json(res, 409, { error: busy, code: "bot" });
    }
    return json(res, 200, { ok: true });
  };
}
