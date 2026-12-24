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
export type IssuedKeys = Installation & { key: string; workerKey: string; monitorKey: string };
export type Workspace = {
  slug: string; host: string; status: string; live: string;
  usage: { month: string; turns: number | null; costUsd: number | null; billableUsd: number | null; unavailable?: boolean };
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

export class AdminError extends Error {
  readonly status: number;
  constructor(status: number, message = "MausBot management request failed (" + status + ")") {
    super(message);
    this.status = status;
  }
}

/** The server refused an installation for a tenant it does not have yet: the tenants it allows are in use. Tenants already
 * on the server keep working. `tenant_licence_required`: one tenant is free and more need a licence that allows them;
 * `tenant_limit`: the licence's tenants are all in use. */
export class TenantLimitError extends AdminError {
  readonly code: "tenant_licence_required" | "tenant_limit";
  readonly limit: number;
  readonly used: number;
  /** Set by `provision` when the bot it made for the refused tenant could not be removed: it is still on the server. */
  leftBehind?: { botId: string; error: unknown };
  constructor(status: number, code: TenantLimitError["code"], limit: number, used: number) {
    super(status, code === "tenant_licence_required"
      ? "This server allows one tenant without a licence. To add another tenant, add a licence key that allows more."
      : "This server's licence allows " + limit + (limit === 1 ? " tenant" : " tenants") + ", and " + used +
        " already have installations. Remove a tenant's installations or use a licence that allows more tenants.");
    this.name = "TenantLimitError";
    this.code = code;
    this.limit = limit;
    this.used = used;
  }
}

async function refusal(response: Response) {
  const body = await response.json().catch(() => null) as { error?: unknown; limit?: unknown; used?: unknown } | null;
  const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if ((body?.error === "tenant_licence_required" || body?.error === "tenant_limit") && count(body.limit) && count(body.used)) {
    return new TenantLimitError(response.status, body.error, body.limit as number, body.used as number);
  }
  return new AdminError(response.status);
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
  const token = connection.token;
  if (connection.local === true ? !local || token !== undefined : !token?.trim() || /^(omp|oms|omw|ommon)_/.test(token)) {
    throw new TypeError("Use a workspace admin token or opt in to local loopback");
  }
  const request = connection.fetch ?? globalThis.fetch;
  return async <T>(path: string, method = "GET", data?: object, signal?: AbortSignal) => {
    const headers = new Headers({ "content-type": "application/json" });
    if (token) headers.set("authorization", "Bearer " + token);
    const timeout = AbortSignal.timeout(180_000);
    const response = await request(url.origin + "/api" + path, {
      headers, method, body: data === undefined ? undefined : JSON.stringify(data),
      redirect: "error", credentials: "omit", cache: "no-store", signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    if (!response.ok) throw await refusal(response);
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
      throw new Error("No new keys issued. Check the installation before rotating.");
    }
    return result as IssuedKeys;
  };
  async function install(id: string, tenant: string) {
    part(tenant);
    const path = botPath(id) + "/bot-api";
    if (tenant.length > 96) throw new TypeError("Invalid tenant");
    const status = await call<{ enabled: boolean; actsAsOwner: boolean; canTakeCalls: boolean; included: boolean }>(path);
    if (status.actsAsOwner || !status.canTakeCalls || !status.included) throw new Error("A confined, eligible bot is required");
    if (!status.enabled) await call(path, "POST", { enabled: true });
    return configure(id, tenant, "enable");
  }
  return {
    create, install,
    async provision(input: BotProfile & { id: string; tenant: string }) {
      if (!input.id || !/^[\w-]{8,128}$/.test(input.id) || !/^[\w-]{1,96}$/.test(part(input.tenant))) throw new TypeError("Invalid bot or tenant ID");
      const bot = await create({ ...input, computer: "off" });
      try {
        return { bot, installation: await install(bot.id, input.tenant) };
      } catch (error) {
        // A tenant the server cannot take: the bot made for it goes again, but only once its API is off, so a bot someone
        // else installed meanwhile is never deleted. What stops that is reported on the error.
        if (error instanceof TenantLimitError) {
          try {
            await call(botPath(bot.id) + "/bot-api", "POST", { enabled: false });
            await call(botPath(bot.id), "DELETE");
          } catch (cleanup) { error.leftBehind = { botId: bot.id, error: cleanup }; }
        }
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
    bots: botAdmin(call), connections: connections(call), tasks: tasks(call), computers,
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
