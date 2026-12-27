// POST /api/live/ring/:id: a rung phone answers (docs/phone-push.md "Rings"). Keyed by the phone that authenticated (a
// Cloud session, or the device the companion vouched for), never the body; another phone's ring is not found.
import { z } from "zod";

import { PHONE_RING_ROUTE, RING_ANSWERS } from "../../shared/phone-push.ts";
import type { PhoneRings } from "../phone-ring.ts";
import type { RequestAuth } from "../request-auth.ts";
import { phoneKey } from "./phones.ts";
import { PASS, type RouteHandler } from "./table.ts";

const answerBody = z.object({ answer: z.enum(RING_ANSWERS) }).strict();

export interface LiveRingRouteDeps {
  rings: Pick<PhoneRings, "answer">;
  live: (auth: RequestAuth) => boolean;
}

export function createLiveRingRoutes(deps: LiveRingRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const match = PHONE_RING_ROUTE.exec(path);
    if (!match) return PASS;
    if (method !== "POST") return json(res, 405, { error: "Method not allowed" });
    if (!deps.live(auth)) return json(res, 401, { error: "Session expired" });
    const key = phoneKey(auth);
    if (!key) return json(res, 403, { error: "Only the phone that was rung can answer it." });
    const parsed = answerBody.safeParse(await readBody(req, 1_024).catch(() => undefined));
    if (!parsed.success) return json(res, 400, { error: "Send { answer: answered | declined | missed }." });
    const id = match[1]!;
    if (!deps.rings.answer(key, id, parsed.data.answer)) return json(res, 404, { error: "That ring is over or was not for this phone." });
    return json(res, 200, { id, answer: parsed.data.answer });
  };
}
