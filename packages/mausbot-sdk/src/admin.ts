// `.ts`, because the server runs this file as it is; the build writes `.js` into the package.
import { sendable } from "./token.ts";
import type { Handler } from "./workflow.js";

export type AdminConnection = { endpoint: string; fetch?: typeof fetch } &
  ({ token: string; local?: never } | { local: true; token?: never });
export type BotProfile = {
  name: string; title?: string; description?: string; instructions?: string; section?: string;
  modelSelection?: { instanceId: string; model: string };
};
export type BotSummary = Pick<BotProfile, "name" | "title" | "description" | "section"> & {
  id: string; computer?: string; browser?: boolean; cloudBackend?: string;
};
export type Installation = { id: string; endpoint: string; tenant: string };
/** `paused`: this bot is paused, as its tenant was, so its new keys work once it is resumed. */
export type IssuedKeys = Installation & { key: string; workerKey: string; monitorKey: string; paused?: true };
export type Workspace = {
  slug: string; host: string; status: string; live: string;
  usage: { month: string; turns: number | null; costUsd: number | null; billableUsd: number | null; unavailable?: boolean };
};
/** What one tenant's bots used, the work they handed to other bots included. */
export type TenantUsage = {
  /** `null`: work for no tenant, such as your team's own bots, and all work from before the server kept the tenant. */
  tenant: string | null;
  turns: number; inputTokens: number; cachedInputTokens: number; outputTokens: number;
  /** What the AI cost in US dollars, as it reported it or as the server estimated it; `null` when no turn has a known cost. */
  costUsd: number | null;
  /** The part of `costUsd` that is an estimate. */
  estimatedUsd: number;
  /** The part of `costUsd` nobody bills you for, because it ran on a subscription or a local model. */
  notBilledUsd: number;
  /** Turns with no known cost. While this is above 0, the tenant may have cost you more than `costUsd` says. */
  unpricedTurns: number;
  /** The same work at your own prices, in `currency`; `null` when the server has none that cover it. */
  billable: number | null;
  /** Turns `billable` leaves out: your prices have none for the model, or the AI didn't say how much the turn used. */
  unbillableTurns: number;
};
/** `currency` is the one `billable` is in; `null` when the server has no prices of its own. */
export type TenantUsageReport = { from: string; to: string; currency: string | null; tenants: TenantUsage[] };
/** What a tenant may use in a UTC day and in a UTC month, in US dollars by the server's own figures and in tokens, new input
 * plus output. Leave out what you don't limit; a limit is above 0. */
export type TenantLimits = { dailyUsd?: number; monthlyUsd?: number; dailyTokens?: number; monthlyTokens?: number };
export type TenantLimitUse = {
  tenant: string;
  limits: TenantLimits;
  /** What the tenant has used in this UTC day and month. */
  used: Required<TenantLimits>;
  /** While `true`, the tenant's messages fail with `usage_limit`. */
  reached: boolean;
  /** With `reached`: when its bots answer again, in milliseconds since 1970, unless you raise the limit sooner. */
  resetsAt?: number;
};
export type Job = {
  threadId: string; since: number; version: string;
  state: "running" | "needs-input" | "completed" | "failed" | "stalled" | "idle";
  reason: string; counts: Record<string, number>;
};
type Computer = "off" | "browser" | "boat" | "vm";
type SignIn = { flowId: string; phase: string; authorizationUrl: string | null; expiresAt: string; pasteBack?: boolean };
type NativeAccess = { apps: Record<string, "read" | "write">; accounts?: Record<string, string[]>; mcpServers: string[] };
type Request = <T>(path: string, method?: string, data?: object, signal?: AbortSignal) => Promise<T>;

/** `code` is the server's machine-readable reason, such as `admin_origin_required`, when it sent one. */
export class AdminError extends Error {
  readonly status: number;
  readonly code?: string;
  /** Set when a refused `provision` could not take back the bot it made: the bot is still on the server, with this reason. */
  leftBehind?: { botId: string; error: unknown };
  constructor(status: number, message = "MausBot management request failed (" + status + ")", code?: string) {
    super(message);
    this.name = "AdminError";
    this.status = status;
    if (code) this.code = code;
  }
}

/** The server refused an installation for a tenant it does not have yet: the tenants it allows are in use. Tenants already
 * on the server keep working. `tenant_licence_required`: one tenant is free and more need a licence that allows them;
 * `tenant_limit`: the licence's tenants are all in use. */
export class TenantLimitError extends AdminError {
  readonly code: "tenant_licence_required" | "tenant_limit";
  readonly limit: number;
  readonly used: number;
  constructor(status: number, code: TenantLimitError["code"], limit: number, used: number) {
    super(status, code === "tenant_licence_required"
      ? "This server allows one tenant without an SDK licence. For more, get the MausBot SDK plan (https://mausbot.com/enterprise). If you have it, its licence is missing or out of date on this server."
      : "This server's licence allows " + limit + (limit === 1 ? " tenant" : " tenants") + ", and " + used +
        " already have installations. Remove a tenant's installations, or ask us for a licence that allows more: https://mausbot.com/enterprise", code);
    this.name = "TenantLimitError";
    this.code = code;
    this.limit = limit;
    this.used = used;
  }
}

const PLATFORM_ROUTE = /\/bot-api\/platform$/;
const ADMIN_ORIGIN = "this server takes tenant installation calls only on its own machine or on the private admin origin " +
  "named by OMB_PLATFORM_ADMIN_ORIGIN. On the server, run: openmausbot platform (docs/platform-operators.md)";

/** What the server said, as far as it is safe to repeat: a JSON `error` code or one short line, never another body. The body
 * is read once. */
async function refusal(response: Response, path: string): Promise<AdminError> {
  const text = await response.text().catch(() => "");
  let body: { error?: unknown; message?: unknown; limit?: unknown; used?: unknown } = {};
  try { body = JSON.parse(text) ?? {}; } catch { /* not JSON: the status alone */ }
  const { error, message, limit, used } = body;
  const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if ((error === "tenant_licence_required" || error === "tenant_limit") && count(limit) && count(used)) {
    return new TenantLimitError(response.status, error, limit, used);
  }
  const line = (value: unknown) => typeof value === "string" && value.length <= 300 && ![...value].some((c) => c < " ") ? value : undefined;
  const code = typeof error === "string" && /^[a-z][a-z_]{0,63}$/.test(error) ? error : undefined;
  const words = (code: string | undefined, detail: string | undefined) =>
    "MausBot management request failed (" + response.status + (code ? ", " + code : "") + ")" + (detail ? ": " + detail : "");
  // The installer's edge answers this route with a bare 404 before the server can say why.
  if (code === "admin_origin_required" || (response.status === 404 && !text.trim() && PLATFORM_ROUTE.test(path))) {
    return new AdminError(response.status, words("admin_origin_required", ADMIN_ORIGIN), "admin_origin_required");
  }
  return new AdminError(response.status, words(code, line(message) ?? (code ? undefined : line(error))), code);
}

function part(id: string) {
  if (typeof id !== "string" || !/^[\w-]{1,128}$/.test(id)) throw new TypeError("Invalid management ID");
  return id;
}

function secureUrl(value: string) {
  const url = new URL(value);
  if (url.username || url.password || url.protocol !== "https:") throw new TypeError("HTTPS required");
  return url.href;
}

function management(connection: AdminConnection): Request {
  const url = new URL(connection.endpoint);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
    !(url.protocol === "https:" || (local && url.protocol === "http:"))) throw new TypeError("Expected an HTTPS server origin without a path");
  const token = connection.token?.trim();
  if (connection.local === true ? !local || token !== undefined : !token || /^(omp|oms|omw|ommon)_/.test(token)) {
    throw new TypeError("Use a workspace admin token or opt in to local loopback");
  }
  const authorization = token && "Bearer " + sendable(token);
  const request = connection.fetch ?? globalThis.fetch;
  return async <T>(path: string, method = "GET", data?: object, signal?: AbortSignal) => {
    const headers = new Headers({ "content-type": "application/json" });
    if (authorization) headers.set("authorization", authorization);
    const timeout = AbortSignal.timeout(180_000);
    const response = await request(url.origin + "/api" + path, {
      headers, method, body: data === undefined ? undefined : JSON.stringify(data),
      redirect: "error", credentials: "omit", cache: "no-store", signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    if (!response.ok) throw await refusal(response, path);
    return response.json() as Promise<T>;
  };
}

const botPath = (id: string) => "/bots/" + part(id);
const workspacePath = (slug: string) => "/fleet/workspaces/" + part(slug);
const mcpPath = (name: string) => "/mcp/servers/" + part(name);

function summary({ id, name, title, description, section, computer, browser, cloudBackend }: BotSummary): BotSummary {
  return { id, name, title, description, section, computer, browser, cloudBackend };
}

function profile({ name, title, description, instructions, section, modelSelection }: Partial<BotProfile>) {
  return { name, title, description, soul: instructions, section,
    modelSelection: modelSelection && { instanceId: modelSelection.instanceId, model: modelSelection.model } };
}

function placement(computer: Computer) {
  if (!["off", "browser", "boat", "vm"].includes(computer)) throw new TypeError("Unsupported computer");
  return { computer: computer === "boat" ? "cloud" : computer, browser: computer === "browser",
    ...(computer === "boat" && { cloudBackend: "box" }) };
}

/** A refused `provision` whose bot could not be taken back: the refusal, as an AdminError that names the bot left behind. */
function leftBehind(error: unknown, botId: string, cleanup: unknown): AdminError {
  const typed = error instanceof AdminError ? error
    : new AdminError(0, "MausBot management request failed: " + (error instanceof Error ? error.message : String(error)));
  if (typed !== error) typed.cause = error;
  typed.leftBehind = { botId, error: cleanup };
  return typed;
}

function botAdmin(call: Request) {
  const create = async (input: BotProfile & { id?: string; computer?: Computer }) => {
    if (!input.name?.trim()) throw new TypeError("Bot name required");
    const result = await call<{ bot: BotSummary }>("/bots", "POST", {
      id: input.id === undefined ? undefined : part(input.id), visibility: "admins", useDefaults: false,
      settings: { ...profile(input), ...placement(input.computer ?? "off"), approvalMode: "ask", composio: false, mcpServers: [] },
    });
    return summary(result.bot);
  };
  const configure = async (id: string, tenant: string, action: "enable" | "rotate" | "recover") => {
    const result = await call<Partial<IssuedKeys>>(botPath(id) + "/bot-api/platform", "POST", { tenant: part(tenant), action });
    if (result.tenant !== tenant || !result.id || !result.endpoint || !result.key || !result.workerKey || !result.monitorKey) {
      throw new AdminError(409, "No new keys issued. Check the installation before rotating.", "no_new_keys");
    }
    return result as IssuedKeys;
  };
  /** `stuck` hears what stopped the Bot API from being switched off again after a refused installation. */
  async function install(id: string, tenant: string, stuck?: (cleanup: unknown) => void) {
    part(tenant);
    const path = botPath(id) + "/bot-api";
    if (tenant.length > 96) throw new TypeError("Invalid tenant");
    const status = await call<{ enabled: boolean; actsAsOwner: boolean; canTakeCalls: boolean; included: boolean }>(path);
    if (!status.included) throw new Error("This server's plan does not include the Bot API, which the platform needs");
    if (status.actsAsOwner) throw new Error("This bot's Bot API key acts as its owner: turn Acts as me off before installing it");
    if (!status.canTakeCalls) throw new Error("This bot's AI can't take platform calls. Choose another AI for this bot (Claude, Codex or an API-key AI)");
    // A refused installation leaves the Bot API as it found it, so the call can be made again.
    if (status.enabled) return configure(id, tenant, "enable");
    // Only a switch that this call made issues a key: a Bot API someone else switched on meanwhile is left on.
    const switched = await call<{ key?: string }>(path, "POST", { enabled: true });
    try {
      return await configure(id, tenant, "enable");
    } catch (error) {
      if (switched.key) await call(path, "POST", { enabled: false }).catch((cleanup: unknown) => stuck ? stuck(cleanup) : undefined);
      else stuck?.(new Error("The Bot API was switched on by someone else meanwhile, so it was left on"));
      throw error;
    }
  }
  return {
    create, install: (id: string, tenant: string) => install(id, tenant),
    /** Creates the bot and installs it for the tenant, or, when the installation is refused, removes the bot again. */
    async provision(input: BotProfile & { id: string; tenant: string }) {
      if (!input.id || !/^[\w-]{8,128}$/.test(input.id) || !/^[\w-]{1,96}$/.test(part(input.tenant))) throw new TypeError("Invalid bot or tenant ID");
      const bot = await create({ ...input, computer: "off" });
      let stuck: { error: unknown } | undefined;
      try {
        return { bot, installation: await install(bot.id, input.tenant, (error) => { stuck = { error }; }) };
      } catch (error) {
        // The bot made for the refused installation goes again, but only once its API is off, so a bot someone else
        // installed meanwhile is never deleted. When that cannot be done, the error says which bot is left and why.
        if (!stuck) await call(botPath(bot.id), "DELETE").catch((cleanup: unknown) => { stuck = { error: cleanup }; });
        if (stuck) throw leftBehind(error, bot.id, stuck.error);
        throw error;
      }
    },
    async list() { return (await call<{ bots: BotSummary[] }>("/bots?messages=0")).bots.map(summary); },
    async update(id: string, patch: Partial<BotProfile>) {
      return summary((await call<{ bot: BotSummary }>(botPath(id), "PATCH", profile(patch))).bot);
    },
    rotate: (id: string, tenant: string) => configure(id, tenant, "rotate"),
    recover: (id: string, tenant: string) => configure(id, tenant, "recover"),
    async disable(id: string, tenant: string) {
      const path = botPath(id) + "/bot-api";
      await call(path + "/platform", "POST", { tenant: part(tenant), action: "disable" });
      await call(path, "POST", { enabled: false });
    },
    async remove(id: string) {
      const status = await call<{ enabled: boolean }>(botPath(id) + "/bot-api");
      if (status.enabled) throw new Error("Decommission API access before removing this bot");
      await call(botPath(id), "DELETE");
    },
  };
}

function connections(call: Request) {
  async function oauth(name: string, method: string, flow?: string, data?: object) {
    const path = mcpPath(name) + "/sign-in" + (flow === undefined ? "" : "/" + part(flow));
    const { auth } = await call<{ auth: SignIn }>(path, method, data);
    const { flowId, phase, expiresAt, pasteBack, authorizationUrl } = auth;
    return { flowId, phase, expiresAt, pasteBack, authorizationUrl: authorizationUrl ? secureUrl(authorizationUrl) : null };
  }
  return {
    async apps() {
      type Account = { id: string; alias?: string; status?: string };
      type Service = { connected: boolean; accounts?: Account[] };
      const { configured, services } = await call<{ configured: boolean; services: Record<string, Service> }>("/connectors/connected");
      return { configured, apps: Object.entries(services).map(([name, service]) => ({
        name, connected: service.connected,
        accounts: service.accounts?.map(({ id, alias, status }) => ({ id, alias, status })) ?? [],
      })) };
    },
    async authorize(app: string, alias?: string) {
      const response = await call<{ url: string }>("/connectors/" + part(app) + "/authorize", "POST", { alias });
      return secureUrl(response.url);
    },
    disconnect: (app: string, account: string) => call("/connectors/" + part(app) + "/accounts/" + part(account), "DELETE"),
    async mcp(id: string) {
      const { servers } = await call<{ servers: { name: string; enabled: boolean; on: boolean }[] }>(botPath(id) + "/mcp-servers");
      return servers.map(({ name, enabled, on }) => ({ name, enabled, on }));
    },
    async addMcp(name: string, url: string) {
      const target = new URL(secureUrl(url));
      if (target.search || target.hash) throw new TypeError("Use an MCP endpoint without credentials or query parameters");
      await call("/mcp/servers", "POST", { name: part(name), type: "http", url: target.href, enabled: false });
    },
    async setMcpEnabled(name: string, enabled: boolean) {
      await call(mcpPath(name), "PATCH", { enabled });
    },
    startMcpLogin: (name: string) => oauth(name, "POST", undefined, {}),
    checkMcpLogin: (name: string, flow: string) => oauth(name, "GET", flow),
    finishMcpLogin: (name: string, flow: string, callbackUrl: string) => oauth(name, "POST", flow, { callbackUrl }),
    signOutMcp: (name: string) => call(mcpPath(name) + "/sign-out", "POST", {}),
    async setAccess(id: string, access: NativeAccess) {
      if (!Array.isArray(access.mcpServers) || !access.apps || Array.isArray(access.apps)) throw new TypeError("Explicit app and MCP lists required");
      await call(botPath(id), "PATCH", { connectorScopes: { apps: access.apps, accounts: access.accounts },
        composio: Object.keys(access.apps).length > 0, mcpServers: access.mcpServers.map(part) });
    },
  };
}

function usage(call: Request) {
  type Group = { label: string; turns: number; input: number; cachedInput: number; output: number; unpriced: number; unbillable?: number;
    costUsd: number | null; estimatedUsd: number | null; notBilledUsd?: number; billableUsd: number | null };
  return {
    /** Every tenant's use between two UTC days, `YYYY-MM-DD`, both included and at most a year apart. A tenant with no turn in
     * them is not listed; one since removed is. */
    async tenants({ from, to }: { from: string; to: string }): Promise<TenantUsageReport> {
      const report = await call<{ from: string; to: string; billing: { currency: string } | null; groups: Group[] }>(
        "/usage?" + new URLSearchParams({ from, to, groupBy: "customer" }));
      return { from: report.from, to: report.to, currency: report.billing?.currency ?? null, tenants: report.groups.map((group) => ({
        tenant: group.label || null, turns: group.turns, inputTokens: group.input, cachedInputTokens: group.cachedInput, outputTokens: group.output,
        costUsd: group.costUsd, estimatedUsd: group.estimatedUsd ?? 0, notBilledUsd: group.notBilledUsd ?? 0, unpricedTurns: group.unpriced,
        billable: group.billableUsd, unbillableTurns: group.unbillable ?? 0,
      })) };
    },
    /** Every tenant with limits of its own, and what it has used of them. */
    limits: async () => (await call<{ customers: TenantLimitUse[] }>("/usage/caps/customers")).customers,
    /** Replaces a tenant's limits, or removes them with `null`. Once one is reached, messages to any of the tenant's bots end
     * as `failed` with `usage_limit`. */
    setLimits: async (tenant: string, limits: TenantLimits | null) =>
      (await call<{ customer: TenantLimitUse | null }>("/usage/caps/customers", "PUT", { tenant: part(tenant), limits })).customer,
  };
}

function validateSend(text: string, id: string) {
  if (typeof id !== "string" || !/^[\w-]{16,80}$/.test(id) || !text.trim()) throw new TypeError("Provide a 16–80 character request ID and text");
}

function tasks(call: Request) {
  const job = (thread: string, previous?: Job, signal?: AbortSignal) => {
    if (previous && previous.threadId !== thread) throw new TypeError("Job belongs to another thread");
    const params = previous ? new URLSearchParams({ since: String(previous.since), version: previous.version, wait: "20000" }) : "";
    return call<Job>("/threads/" + part(thread) + "/job" + (params ? "?" + params : ""), "GET", undefined, signal);
  };
  return {
    job,
    async start(bot: string, text: string, options: { requestId: string; title?: string; signal?: AbortSignal }) {
      const { requestId: sendId, signal, title } = options;
      validateSend(text, sendId);
      const path = botPath(bot);
      const { task } = await call<{ task: { threadId: string; creationKey?: string } }>(path + "/tasks", "POST", { title, sendId }, signal);
      if (!task.creationKey) throw new Error("Server does not support replay-safe task creation");
      const threadId = part(task.threadId);
      await call(path + "/messages", "POST", { text, sendId, threadId }, signal);
      return { threadId };
    },
    async wait(threadId: string, signal: AbortSignal) {
      let current = await job(threadId, undefined, signal);
      while (current.state === "running") current = await job(threadId, current, signal);
      return current;
    },
    messages: (threadId: string) => call<{ messages: { id: string; role: string; text?: string }[] }>("/threads/" + part(threadId) + "/messages?limit=50"),
    interrupt: (bot: string, threadId: string) => call(botPath(bot) + "/interrupt", "POST", { threadId: part(threadId) }),
  };
}

/** Private operator process only. The credential manages the entire workspace. */
export function createAdminClient(connection: AdminConnection) {
  const call = management(connection);
  const computers = {
    async attach(id: string, computer: Computer) {
      return summary((await call<{ bot: BotSummary }>(botPath(id), "PATCH", placement(computer))).bot);
    },
    status: (id: string) => call<{ configured: boolean; backend: string; box?: { boxId: string; state: string } | null }>(botPath(id) + "/computer"),
    boatAction({ botId, command, authorize, lookup }: Pick<Handler, "authorize" | "lookup"> & { botId: string; command: string }): Handler {
      if (typeof command !== "string" || !command.trim()) throw new TypeError("A fixed Boat command is required");
      const path = botPath(botId) + "/computer";
      return {
        authorize, lookup,
        async execute(ctx) {
          const machine = await call<{ backend: string; box?: { boxId: string } }>(path, "GET", undefined, ctx.signal);
          if (machine.backend !== "box" || "teamComputer" in machine || !machine.box?.boxId) throw new Error("No dedicated Boat computer");
          const result = await call<{ exitCode: number }>(path + "/exec", "POST", { command }, ctx.signal);
          if (!Number.isInteger(result.exitCode)) throw new Error("Unknown Boat outcome");
          return { outcome: result.exitCode === 0 ? "completed" : "failed", receipt: "boat:" + ctx.idempotencyKey };
        },
      };
    },
    async provisionBoat(id: string) {
      const machine = await computers.status(id);
      if (machine.backend !== "box" || !machine.configured || "teamComputer" in machine) throw new Error("A dedicated Boat account is required");
      const { boxId, state, reused } = await call<{ boxId: string; state: string; reused: boolean }>(botPath(id) + "/computer/provision", "POST", {});
      return { boxId, state, reused };
    },
    sleep: (id: string) => call(botPath(id) + "/computer/sleep", "POST", {}),
  };
  return {
    bots: botAdmin(call), connections: connections(call), tasks: tasks(call), computers, usage: usage(call),
    workspaces: {
      list: () => call<{ domain: string; workspaces: Workspace[] }>("/fleet"),
      create: ({ slug, admins, members, cap, memory }: { slug: string; admins: string[]; members?: string[]; cap?: number; memory?: string }) =>
        call("/fleet/workspaces", "POST", { slug: part(slug), admins, members, cap, memory }),
      membership: (slug: string, email: string, action: "add" | "remove", chatOnly = true) =>
        call(workspacePath(slug) + "/users", "POST", { action, email, chatOnly }),
      suspend: (slug: string) => call(workspacePath(slug) + "/suspend", "POST", {}),
      resume: (slug: string) => call(workspacePath(slug) + "/resume", "POST", {}),
      retire: (slug: string) => call(workspacePath(slug), "DELETE", { keepData: true }),
    },
    teams: {
      async createRoom(name: string, members: string[], section?: string) {
        const memberIds = [...new Set(members.map(part))];
        if (memberIds.length < 2) throw new TypeError("A bot room needs two distinct bots");
        const { group } = await call<{ group: { id: string; threadId: string } }>("/groups", "POST", {
          name, section, memberIds, setup: { bulletin: "", defaultResponder: { kind: "member", botId: memberIds[0] } },
        });
        return { id: group.id, threadId: group.threadId };
      },
      async send(room: { id: string; threadId: string }, text: string, requestId: string, mentions?: string[]) {
        validateSend(text, requestId);
        return call("/groups/" + part(room.id) + "/messages", "POST", { threadId: part(room.threadId), text, sendId: requestId, mentions: mentions?.map(part) });
      },
    },
    routines: {
      schedule: (bot: string, name: string, prompt: string, expression: string, timeZone: string) =>
        call<{ routine: { id: string } }>("/routines", "POST", { target: "bot", botId: part(bot), name, prompt,
          schedule: { type: "cron", expression, timeZone }, overlap: "skip", enabled: false }),
      setEnabled: (id: string, enabled: boolean) => call("/routines/" + part(id), "PATCH", { enabled }),
      remove: (id: string) => call("/routines/" + part(id), "DELETE"),
    },
  };
}
