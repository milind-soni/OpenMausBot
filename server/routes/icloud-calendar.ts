// Owner/admin routes for the person's iCloud Calendar. A client session never reaches these: request-auth denies any route
// not on its allow-list. No answer ever carries the password.
import { z } from "zod";

import type { ICloudCalendarService } from "../icloud-calendar/service.ts";
import { userError } from "../user-errors.ts";
import { PASS, type RouteHandler } from "./table.ts";

const body = z.object({
  appleId: z.string().trim().min(3).max(320),
  password: z.string().min(1).max(4_096),
}).strict();

export function createICloudCalendarRoutes(deps: { service: ICloudCalendarService }): RouteHandler {
  const { service } = deps;
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== "/api/icloud-calendar") return PASS;
    if (!auth.scopes.includes("admin")) return json(res, 403, userError("serverError.mailbox.adminOnly"));
    res.setHeader("Cache-Control", "no-store");
    if (method === "GET") return json(res, 200, service.status());
    if (method === "DELETE") return json(res, 200, service.disconnect());
    if (method !== "POST") return json(res, 405, { error: "method not allowed" });
    // JSON only, so a form posted from another page can't connect a calendar.
    if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return json(res, 415, { error: "content-type must be application/json" });
    const parsed = body.safeParse(await readBody(req, 8_192));
    if (!parsed.success) return json(res, 400, { error: "An Apple ID and an app-specific password are needed." });
    return json(res, 200, await service.connect(parsed.data));
  };
}
