// The usage caps as the owner sets them: GET /api/usage/caps answers with the saved caps, what the environment sets
// and each cap's use now; PUT replaces the saved caps, PATCH changes only the ones it names (0 removes one).
// /api/usage/caps/customers holds the SDK customers' own: GET lists them with their use, PUT replaces one customer's.
// Admin scope only: on a self-hosted server that is its owner.
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { CAP_FIELDS, customerCapsSchema, usageCapsSchema, type CapLimits, type CustomerCapsConfig, type UsageCapsConfig } from "../usage-caps.ts";
import type { CustomerCapView, UsageCapView } from "../host/usage-cap-gate.ts";
import { schemaIssue } from "../schema.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

export interface UsageCapRouteDeps {
  view(): UsageCapView;
  botExists(botId: string): boolean;
  /** Every SDK customer with caps of its own. */
  customers(): CustomerCapView[];
  /** Whether a bot here is installed for this tenant. */
  customerExists(tenant: string): boolean;
  /** Writes one of the two sections, and starts what waited for a cap. */
  save(caps: { usageCaps: UsageCapsConfig } | { customerCaps: CustomerCapsConfig }): void;
}

const OWNER_ONLY = "Only the owner of this server can see or change its usage caps.";
const CUSTOMERS_PATH = "/api/usage/caps/customers";
const INVALID_LIMITS = "Send tenant and limits: dailyUsd, monthlyUsd, dailyTokens or monthlyTokens, each a number above 0, or null to remove them all.";
const customerChange = z.strictObject({ tenant: z.string(), limits: z.unknown() });

/** Zero and empty mean no cap, so neither is kept. */
function setLimits(limits: CapLimits | undefined): CapLimits {
  const kept: CapLimits = {};
  for (const { field } of CAP_FIELDS) {
    const value = limits?.[field];
    if (typeof value === "number" && value > 0) kept[field] = value;
  }
  return kept;
}

/** The customer and its new limits as sent; `limits` null removes them. Null when a limit is missing, 0 or not a number: 0 could
 * mean "none" as well as "nothing at all". */
function customerLimits(body: unknown): { tenant: string; limits: CapLimits | null } | null {
  const change = customerChange.safeParse(body).data;
  const parsed = change && customerCapsSchema.safeParse({ [change.tenant]: change.limits ?? {} });
  if (!change || !parsed?.success) return null;
  if (change.limits === null) return { tenant: change.tenant, limits: null };
  const limits = parsed.data[change.tenant] ?? {}, values = Object.values(limits);
  return values.length && values.every((value) => value > 0) ? { tenant: change.tenant, limits } : null;
}

export function createUsageCapRoutes(deps: UsageCapRouteDeps): RouteHandler {
  async function customers({ req, res, method, json, readBody }: RouteContext): Promise<void> {
    if (method === "GET") return void json(res, 200, { customers: deps.customers() });
    const change = customerLimits(await readBody(req, 65_536).catch(() => null));
    if (!change) return void json(res, 400, { error: "invalid_limits", message: INVALID_LIMITS });
    const { tenant, limits } = change;
    // Read once the body is here, so two changes at once keep each other's.
    const saved = new Map(deps.customers().map((customer) => [customer.tenant, customer.limits]));
    if (limits && !saved.has(tenant) && !deps.customerExists(tenant)) return void json(res, 404, { error: "unknown_tenant", message: `No bot on this server is installed for ${tenant}.` });
    if (limits) saved.set(tenant, limits);
    else saved.delete(tenant);
    deps.save({ customerCaps: Object.fromEntries(saved) });
    json(res, 200, { customer: deps.customers().find((customer) => customer.tenant === tenant) ?? null });
  }

  return async (ctx) => {
    const { req, res, path, method, auth, json, readBody } = ctx;
    const ofCustomers = path === CUSTOMERS_PATH;
    if ((!ofCustomers && path !== "/api/usage/caps") || (method !== "GET" && method !== "PUT" && (method !== "PATCH" || ofCustomers))) return PASS;
    if (!auth.scopes.includes("admin")) return void json(res, 403, { error: OWNER_ONLY });
    res.setHeader("cache-control", "no-store");
    if (ofCustomers) return customers(ctx);
    if (method === "GET") return void json(res, 200, deps.view());
    const parsed = usageCapsSchema.safeParse(await readBody(req, 65_536).catch(() => null));
    if (!parsed.success) return void json(res, 400, { error: schemaIssue(parsed.error, "Send stops (unattended or everything), server and bots, each cap a number of dollars or tokens.") });
    let savedBots: UsageCapView["bots"] | undefined;
    for (const [botId, limits] of Object.entries(parsed.data.bots ?? {})) {
      if (deps.botExists(botId)) continue;
      if (method === "PUT") {
        savedBots ??= deps.view().bots;
        if (Object.hasOwn(savedBots, botId) && isDeepStrictEqual(savedBots[botId], limits)) continue;
      }
      return void json(res, 404, { error: `No such bot: ${botId}` });
    }
    const kept: Pick<UsageCapView, "savedStops" | "server" | "bots"> = method === "PATCH" ? deps.view() : { savedStops: "unattended", server: {}, bots: {} };
    const named = Object.entries(parsed.data.bots ?? {}).map(([botId, limits]) => [botId, { ...kept.bots[botId], ...limits }] as const);
    const bots = Object.fromEntries(Object.entries({ ...kept.bots, ...Object.fromEntries(named) }).map(([botId, limits]) => [botId, setLimits(limits)] as const).filter(([, limits]) => Object.keys(limits).length));
    deps.save({ usageCaps: { stops: parsed.data.stops ?? kept.savedStops, server: setLimits({ ...kept.server, ...parsed.data.server }), bots } });
    json(res, 200, deps.view());
  };
}
