// Admin-only: none of these paths is in upstream's CLIENT_ALLOW (server/request-auth.ts), so a member session is refused
// before it gets here.
import { PASS, type RouteContext, type RouteHandler } from "../../../server/routes/pass.ts";
import type { AuditRow, DepartmentAccess, Mutation } from "./service.ts";

export const BASE = "/api/growth99/department-access";
const ROLE = /^\/api\/growth99\/department-access\/roles\/([a-z0-9-]{1,64})$/;

export interface DepartmentAccessRouteDeps {
  access: DepartmentAccess | null;
  /** Why it is off on this server (a Team Cloud has its own sharing), or null. */
  offReason: string | null;
  people(): { admins: readonly string[]; members: readonly string[] };
  record(ctx: RouteContext, row: AuditRow): void;
}

export function createDepartmentAccessRoutes(deps: DepartmentAccessRouteDeps): RouteHandler {
  return async (ctx) => {
    const { path, method, res, json } = ctx;
    if (path !== BASE && !path.startsWith(`${BASE}/`)) return PASS;
    const access = deps.access;
    if (!access) return json(res, 409, { error: deps.offReason ?? "department access is off on this server" });

    const answer = <T>(result: Mutation<T>, created = false) => {
      if (!result.ok) return json(res, result.status ?? 400, { error: result.error });
      deps.record(ctx, result.audit);
      return json(res, created ? 201 : 200, { ok: true, value: result.value, ...access.state() });
    };
    const body = async (): Promise<Record<string, unknown> | null> => {
      try {
        const parsed: unknown = await ctx.readBody(ctx.req, 256_000);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    };

    if (path === BASE && method === "GET") {
      const people = deps.people();
      return json(res, 200, { ...access.state(), people: { admins: [...people.admins], members: [...people.members] }, error: access.broken });
    }
    if (path === `${BASE}/roles` && method === "POST") {
      const input = await body();
      if (!input) return json(res, 400, { error: "send a JSON object" });
      return answer(access.createRole(input), true);
    }
    const role = ROLE.exec(path);
    if (role && method === "PATCH") {
      const input = await body();
      if (!input) return json(res, 400, { error: "send a JSON object" });
      return answer(access.updateRole(role[1]!, input));
    }
    if (role && method === "DELETE") return answer(access.deleteRole(role[1]!));
    if (path === `${BASE}/departments` && method === "PUT") {
      const input = await body();
      if (!input) return json(res, 400, { error: "send a JSON object" });
      return answer(access.setDepartment(input));
    }
    return json(res, 404, { error: "not found" });
  };
}
