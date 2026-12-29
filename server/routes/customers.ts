// Settings → Customers: an admin of a server that uses the SDK sees its tenants, adds one, and stops, reopens or removes
// one. Provisioning is the SDK's own `bots.provision`, run in this process against this server's routes.
//
// Security: reading is an admin's; every change asks platform/app-admin.ts first, because it can hand out a tenant's keys
// or end its access, and none is taken while a bot in someone's Chrome could have pressed it. New keys are in one answer
// and nowhere else: never a log, an event, an address or a file.
import { randomUUID } from "node:crypto";
import { z } from "zod";

import { AdminError, createAdminClient, TenantLimitError } from "../../packages/mausbot-sdk/src/admin.ts";
import { BOT_PROFILE_LIMITS, fitsOnOneLine } from "../../shared/bot-profile.ts";
import type { Customer, CustomerChanged, CustomersView, CustomerTest } from "../../shared/customers.ts";
import type { PlatformKeys } from "../../shared/platform-keys.ts";
import { redactSecretsInText } from "../../shared/redact.ts";
import type { createBotApiHost } from "../bot-api-host.ts";
import { tenantAllowance, tenantsInUse, tenantsUsedHere } from "../license-tenants.ts";
import { PlatformError, refuse } from "../platform/actions.ts";
import { APP_CHANGE_REFUSALS, appChangeRefusal } from "../platform/app-admin.ts";
import type { RequestAuth } from "../request-auth.ts";
import { dispatchRoutes, PASS, type RouteContext, type RouteHandler } from "./pass.ts";

const PATH = "/api/customers";
const WEEK_MS = 7 * 86_400_000;
const TEST_KEPT_MS = 15 * 60_000;
const TESTS_KEPT = 64;
const TESTS_A_MINUTE = 5;
const BOT_ON_PAGE = "A bot was using one of these pages in a connected Chrome, so nothing was changed. Take that tab back or close it, then try again in a minute.";

const customerId = z.string().regex(/^[A-Za-z0-9_-]{1,96}$/);
const botId = z.string().regex(/^[\w-]{1,128}$/);
const addSchema = z.strictObject({
  customer: customerId,
  name: z.string().trim().min(1).max(BOT_PROFILE_LIMITS.name).refine(fitsOnOneLine),
  instructions: z.string().trim().optional(),
  modelSelection: z.strictObject({ instanceId: z.string().min(1).max(128), model: z.string().min(1).max(256) }),
});
const changeSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.enum(["pause", "resume"]), customer: customerId }),
  z.strictObject({ action: z.literal("keys"), customer: customerId, botId }),
  z.strictObject({ action: z.literal("remove"), customer: customerId, confirm: z.string().max(96) }),
]);
const testSchema = z.strictObject({ customer: customerId, botId, message: z.string().trim().min(1).max(2000) });

/** A refusal with what the screen says beside its code. */
class Refused extends Error {
  readonly status: number;
  readonly more: Readonly<Record<string, unknown>>;
  constructor(status: number, code: string, more: Record<string, unknown>) {
    super(code);
    this.status = status;
    this.more = more;
  }
}

function codeOf(error: unknown): string {
  if (error instanceof PlatformError) return error.message;
  return (error instanceof AdminError ? error.code : undefined) ?? "platform_unavailable";
}

export interface CustomersRouteDeps {
  botApi: Pick<ReturnType<typeof createBotApiHost>, "installation" | "overview" | "sendTest">;
  botName(botId: string): string | undefined;
  /** The AIs of this server that run a turn with no shell and no tools. */
  engines(): string[];
  /** This server's own routes: the SDK's provisioning calls them here. */
  routes(): readonly RouteHandler[];
  /** The command that makes a sign-in link on this server's own machine; undefined where it takes none from there. */
  signInCommand(): string | undefined;
  /** Whether a bot's command runs in the bots' sandbox here, or not at all. */
  sandboxed(): boolean;
  ownAddress(url: string): boolean;
  /** False once this person signed out, or was. */
  signedIn(auth: RequestAuth): boolean;
  /** Whether a bot in someone's Chrome could have pressed this change on this server's page there
   * (browser/extension/own-pages.ts). May take a few seconds. */
  botAtOwnPage(): Promise<boolean>;
  now?: () => number;
}

export function createCustomersRoutes(deps: CustomersRouteDeps): RouteHandler {
  const now = deps.now ?? Date.now;
  const adding = new Set<string>();
  const tests = new Map<string, { state: ReturnType<CustomersRouteDeps["botApi"]["sendTest"]>; at: number }>();
  const testedAt = new Map<string, number[]>();

  const installed = () => deps.botApi.overview(now() - WEEK_MS).installations;
  type Installed = ReturnType<typeof installed>[number];

  /** Asks again who sent the body once it is here: a sign-out stops a change already on its way. */
  async function asked<T>(ctx: RouteContext, schema: z.ZodType<T>): Promise<T> {
    const body: unknown = await ctx.readBody(ctx.req);
    if (!deps.signedIn(ctx.auth)) refuse(401, "session_ended");
    return schema.parse(body);
  }

  function view(ctx: Pick<RouteContext, "req" | "auth">): CustomersView {
    if (!tenantsUsedHere()) return { shown: false };
    const { installations, backupAt } = deps.botApi.overview(now() - WEEK_MS);
    const customers = new Map<string, Customer>();
    for (const { bot, tenant, nameLost, executing: _executing, ...did } of installations) {
      const place = tenant ? "id:" + tenant : nameLost ? "lost" : "unnamed";
      const customer = customers.get(place) ?? { id: tenant ?? null, ...(nameLost ? { nameLost } : {}), bots: [] };
      customers.set(place, customer);
      customer.bots.push({ botId: bot, name: deps.botName(bot) ?? bot, ...did });
    }
    const refusal = appChangeRefusal(ctx.req, ctx.auth, { ownAddress: deps.ownAddress, reading: true });
    const { limit, licensed } = tenantAllowance(now());
    const command = refusal === "confirm_on_server" || refusal === "forbidden" || refusal === "admin_origin_required" ? deps.signInCommand() : undefined;
    return {
      shown: true, locked: refusal === "forbidden" ? "confirm_on_server" : refusal, ...(refusal === "admin_origin_required" ? { adminOrigin: process.env.OMB_PLATFORM_ADMIN_ORIGIN?.trim() } : {}), ...(command ? { command } : {}), limit, licensed, used: tenantsInUse() ?? customers.size,
      customers: [...customers.values()].sort((a, b) => a.id === null ? 1 : b.id === null ? -1 : a.id.localeCompare(b.id)),
      engines: deps.engines(), ...(backupAt === undefined ? {} : { backupAt }), ...(deps.sandboxed() ? {} : { sandboxOff: true }),
    };
  }

  /** The installations of `customer` this route may change. */
  function botsOf(customer: string) {
    const bots = installed().filter(one => one.tenant === customer);
    return bots.length ? bots : refuse(404, "no_such_customer");
  }

  function change(ctx: RouteContext, { bot, tenant }: Installed, action: "rotate" | "recover" | "pause" | "resume"): Record<string, unknown> {
    const { status, body } = deps.botApi.installation(ctx.auth, bot, { action, tenant });
    if (status !== 200) throw new PlatformError(status, typeof body.error === "string" ? body.error : "platform_unavailable");
    return body;
  }

  /** The SDK's management client, answered by this server's own routes as the signed-in admin instead of over HTTP. The
   * installation is changed directly: its route refuses a request from outside, and `appChangeRefusal` has settled this
   * one. One on hold can be removed too. `said`: the last refusal's own words. */
  function sdk(ctx: RouteContext) {
    const said: { words?: string } = {};
    const client = createAdminClient({ endpoint: "http://127.0.0.1", local: true, fetch: async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      let answer: { status: number; body: unknown } | undefined;
      const platform = /^\/api\/bots\/([\w-]+)\/bot-api\/platform$/.exec(url.pathname);
      if (platform && method === "POST") answer = deps.botApi.installation(ctx.auth, platform[1]!, body, true);
      else {
        try { await dispatchRoutes(deps.routes(), { ...ctx, url, path: url.pathname, method, readBody: async () => body, json: (_res, status, sent) => { answer = { status, body: sent }; } }); }
        catch (error) {
          const status = (error as { status?: unknown }).status;
          answer = { status: typeof status === "number" ? status : 500, body: { error: redactSecretsInText(error instanceof Error ? error.message : String(error)) } };
        }
      }
      const { status, body: sent } = answer ?? { status: 404, body: { error: "not found" } };
      if (status >= 400) said.words = z.object({ error: z.string() }).safeParse(sent).data?.error;
      return Response.json(sent, { status });
    } });
    return { client, said };
  }

  async function add(ctx: RouteContext): Promise<CustomerChanged & { bot: { id: string; name: string } }> {
    const { customer, name, instructions, modelSelection } = await asked(ctx, addSchema);
    if (instructions && Buffer.byteLength(instructions) > BOT_PROFILE_LIMITS.soul) refuse(400, "instructions_too_long");
    if (adding.has(customer) || installed().some(one => one.tenant === customer)) refuse(409, "customer_exists");
    if (!deps.engines().includes(modelSelection.instanceId)) refuse(409, "engine_cannot");
    adding.add(customer);
    const { client, said } = sdk(ctx);
    try {
      const { bot, installation } = await client.bots.provision({ id: randomUUID(), tenant: customer, name, modelSelection, ...(instructions ? { instructions } : {}) });
      return { bot: { id: bot.id, name: bot.name }, view: view(ctx), keys: [{ ...installation, botId: bot.id }], failed: [] };
    } catch (error) {
      if (error instanceof AdminError && error.leftBehind) throw new Refused(502, "left_behind", { bot: name });
      if (error instanceof TenantLimitError) throw new Refused(error.status, error.code, { limit: error.limit, used: error.used });
      if (error instanceof AdminError) throw new Refused(error.status || 502, error.code ?? "refused", error.code ? {} : { words: said.words });
      throw error;
    } finally { adding.delete(customer); }
  }

  async function changed(ctx: RouteContext): Promise<CustomerChanged> {
    const input = await asked(ctx, changeSchema);
    const bots = botsOf(input.customer);
    const keys: PlatformKeys[] = [];
    const failed: CustomerChanged["failed"] = [];
    /** Tries every bot: one that fails must not leave the customer's others unchanged. */
    async function each(due: Installed[], apply: (bot: Installed) => unknown) {
      for (const one of due) {
        try { await apply(one); } catch (error) { failed.push({ botId: one.bot, error: codeOf(error) }); }
      }
    }
    /** New keys, whichever way the bot's state needs. True when it is still stopped with them. */
    function renew(bot: Installed): boolean {
      const issued = change(ctx, bot, bot.blocked && bot.blocked !== "credential_mismatch" ? "recover" : "rotate");
      keys.push({ ...issued, botId: bot.bot } as unknown as PlatformKeys);
      return issued.paused === true;
    }
    const detached = bots.some(one => one.detached);
    if (input.action === "keys") {
      const bot = bots.find(one => one.bot === input.botId) ?? refuse(404, "no_such_customer");
      if (bot.detached) refuse(409, "server_only");
      renew(bot);
    } else if (input.action === "remove") {
      if (input.confirm !== input.customer) refuse(400, "confirm_mismatch");
      // Settled for all of them first, so a customer is never left half removed.
      if (detached) refuse(409, "delete_bot_first");
      if (bots.some(one => one.executing)) refuse(409, "reconcile_before_disable");
      const { client } = sdk(ctx);
      await each(bots, ({ bot }) => client.bots.disable(bot, input.customer));
    } else if (input.action === "pause") {
      const due = bots.filter(one => !one.paused && !one.detached);
      if (!due.length) refuse(409, "nothing_to_change");
      await each(due, bot => change(ctx, bot, "pause"));
    } else {
      const due = bots.filter(one => one.state !== "on" && !one.detached);
      if (!due.length) refuse(409, detached ? "server_only" : "nothing_to_change");
      await each(due, bot => { if (bot.state !== "hold" || renew(bot)) change(ctx, bot, "resume"); });
    }
    return { view: view(ctx), keys, failed };
  }

  async function startTest(ctx: RouteContext) {
    const input = await asked(ctx, testSchema);
    const bot = botsOf(input.customer).find(one => one.bot === input.botId) ?? refuse(404, "no_such_customer");
    if (bot.state !== "on") refuse(409, "customer_off");
    const lately = (testedAt.get(bot.bot) ?? []).filter(at => at > now() - 60_000);
    if (lately.length >= TESTS_A_MINUTE) refuse(429, "too_many_tests");
    testedAt.set(bot.bot, [...lately, now()]);
    const state = deps.botApi.sendTest(ctx.auth, input.botId, input.message);
    for (const [id, kept] of tests) if (tests.size >= TESTS_KEPT || kept.at < now() - TEST_KEPT_MS) tests.delete(id);
    const id = randomUUID();
    tests.set(id, { state, at: now() });
    return { id };
  }

  function testState(id: string): CustomerTest {
    const { status, reply, failure } = (tests.get(id) ?? refuse(404, "no_such_test")).state();
    // Stopped while it waited for its turn.
    if (status === "cancelled") refuse(409, "customer_off");
    if (status === "completed") return { status: "answered", reply: reply ?? "" };
    if (status === "operator_required") return { status: "needs_approval" };
    return status === "failed" ? { status: "failed", reason: failure ?? "internal" } : { status: "running" };
  }

  return async (ctx) => {
    const { req, res, path, method, auth, json } = ctx;
    if (path !== PATH && !path.startsWith(PATH + "/")) return PASS;
    res.setHeader("Cache-Control", "no-store");
    if (!auth.scopes.includes("admin")) return json(res, 403, { error: "forbidden" });
    try {
      if (method === "GET" && path === PATH) return json(res, 200, view(ctx));
      const refusal = appChangeRefusal(req, auth, { ownAddress: deps.ownAddress, reading: method === "GET" });
      if (refusal) return json(res, 403, { error: refusal, message: APP_CHANGE_REFUSALS[refusal] });
      if (!tenantsUsedHere()) return json(res, 404, { error: "not_used_here" });
      const test = /^\/api\/customers\/test\/([0-9a-f-]{36})$/.exec(path);
      if (method === "GET" && test) return json(res, 200, testState(test[1]!));
      if (method !== "POST") return json(res, 405, { error: "method_not_allowed" });
      if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) return json(res, 415, { error: "expected_json" });
      if (await deps.botAtOwnPage()) return json(res, 409, { error: "bot_on_page", message: BOT_ON_PAGE });
      if (path === PATH) return json(res, 201, await add(ctx));
      if (path === PATH + "/change") return json(res, 200, await changed(ctx));
      if (path === PATH + "/test") return json(res, 202, await startTest(ctx));
      return json(res, 404, { error: "not_found" });
    } catch (error) {
      if (error instanceof z.ZodError) return json(res, 400, { error: "invalid_request" });
      if (error instanceof Refused) return json(res, error.status, { error: error.message, ...error.more });
      if (error instanceof PlatformError) return json(res, error.status, { error: error.message, ...error.detail });
      const { status } = error as { status?: unknown };
      if (status === 400 || status === 413) return json(res, status, { error: status === 400 ? "invalid_request" : "body_too_large" });
      console.error("Customers: a change could not be made");
      return json(res, 500, { error: "platform_unavailable" });
    }
  };
}
