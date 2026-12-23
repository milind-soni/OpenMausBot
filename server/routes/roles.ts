import type { AdminActionRow } from "../admin-activity.ts";
import type { RequestAuth } from "../request-auth.ts";
import { isValidRoleName, type RoleStore } from "../roles.ts";
import { PASS, type RouteHandler } from "./pass.ts";

const ONE_ROLE = /^\/api\/roles\/([^/]+)$/;

export interface RoleRouteDeps {
  roles: RoleStore;
  onDeleteRole?(name: string): number;
  recordAdmin?(auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">): void;
}

export function createRoleRoutes(deps: RoleRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (method === "GET" && path === "/api/roles") {
      return json(res, 200, { roles: deps.roles.list() });
    }
    const match = ONE_ROLE.exec(path);
    if (!match) return PASS;
    if (method !== "GET" && method !== "PUT" && method !== "DELETE") return PASS;
    let name: string;
    try {
      name = decodeURIComponent(match[1]!);
    } catch {
      return json(res, 400, { error: "invalid role name encoding" });
    }
    if (!isValidRoleName(name)) {
      return json(res, 400, { error: "role name must match ^[a-z0-9][a-z0-9_-]{0,63}$ and not be a reserved key" });
    }
    if (method === "GET") {
      const role = deps.roles.get(name);
      return role ? json(res, 200, { name, role }) : json(res, 404, { error: `no such role: ${name}` });
    }
    if (method === "PUT") {
      const before = deps.roles.get(name);
      const result = deps.roles.upsert(name, await readBody(req));
      if (!result.ok) return json(res, 400, { error: result.error });
      deps.recordAdmin?.(auth, {
        category: "visibility",
        action: before ? "role.update" : "role.create",
        target: { kind: "role", id: name, name },
        ...(before ? { before: { role: before } } : {}),
        after: { role: result.role },
      });
      return json(res, 200, { name, role: result.role });
    }
    if (method === "DELETE") {
      const before = deps.roles.get(name);
      const result = deps.roles.remove(name);
      if (!result.ok) return json(res, result.status, { error: result.error });
      const revokedSessions = deps.onDeleteRole?.(name) ?? 0;
      deps.recordAdmin?.(auth, {
        category: "visibility",
        action: "role.delete",
        target: { kind: "role", id: name, name },
        ...(before ? { before: { role: before } } : {}),
        after: { revokedSessions },
      });
      return json(res, 200, { ok: true, revokedSessions });
    }
    return PASS;
  };
}
