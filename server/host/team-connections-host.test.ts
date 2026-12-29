import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Audience } from "../audience.ts";
import type { AppConfig } from "../config.ts";
import type { McpServerSpec } from "../contracts.ts";
import { McpOAuthManager } from "../mcp-oauth.ts";
import { personKey } from "../person-key.ts";
import { excludedWorkspaceAuthPath } from "../workspace-backup-policy.ts";
import { appsFromCreator } from "../inherited-apps.ts";
import { ConnectionScopes } from "../team-connections.ts";
import { APP_TOOLS_ENV } from "../connector-app-tools.ts";
import { createTeamConnectionsHost } from "./team-connections-host.ts";

const ADA = personKey({ id: "", email: "ada@acme.test" });
const BEN = personKey({ id: "", email: "ben@acme.test" });
const CLEO = personKey({ id: "", email: "cleo@acme.test" });
const OLIVE = personKey({ id: "", email: "olive@acme.test" });
const ADA_ACCESS = { url: "https://broker.test", token: "a".repeat(64) };
const CLEO_ACCESS = { url: "https://broker.test", token: "c".repeat(64) };

/** Ada's private chat, Cleo's, Olive's, a group chat, the bot's main chat and a thread a bot opened for work handed on. Who each
 * turn acts for is acting-person.ts's answer (the `requester`); "" is a turn that acts for nobody, as a routine's. */
const AUDIENCES: Record<string, Audience> = {
  "ada-chat": `member:${ADA}`, "cleo-chat": `member:${CLEO}`, "olive-chat": `member:${OLIVE}`, "room-chat": "room:launch", "main-chat": "team", "work-chat": "team",
  // Work her own request handed on, opened in the receiving bot's chat with her (handOnFor); Cleo's likewise.
  "ada-work": `member:${ADA}`, "cleo-work": `member:${CLEO}`,
};

/** The members the Admin paired: Olive owns the team, Ben is an admin, Ada and Cleo are Users. */
const ROSTER = [
  { person: OLIVE, email: "olive@acme.test", role: "owner" as const }, { person: BEN, email: "ben@acme.test", role: "admin" as const },
  { person: ADA, email: "ada@acme.test", role: "member" as const }, { person: CLEO, email: "cleo@acme.test", role: "member" as const },
];

function setup(options: { team?: boolean; requester?: Record<string, string>; servers?: Record<string, unknown>; roster?: typeof ROSTER; fullAccess?: (botId: string, threadId: string) => boolean; rule?: () => boolean } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-team-connections-"));
  const requester = { "ada-chat": ADA, "cleo-chat": CLEO, "room-chat": ADA, "main-chat": ADA, "work-chat": ADA, "ada-work": ADA, "cleo-work": CLEO, ...options.requester };
  const cfg = { mcpServers: options.servers ?? {
    mail: { type: "http", url: "https://mail.example/mcp", headers: { Authorization: "Bearer team-mail-key" }, enabled: true },
    console: { type: "http", url: "https://console.example/mcp", headers: { Authorization: "Bearer team-console-key" }, enabled: true },
  } } as unknown as AppConfig;
  const minted: Array<{ threadId: string; connectorsFor?: string }> = [];
  const composio = {
    configured: () => true,
    mcpIntegration: vi.fn(async (_cfg: AppConfig, context: { commsToken: string; as?: unknown }) => ({ command: "node", args: ["bridge"], env: { TOKEN: context.commsToken, AS: context.as ? "own" : "team" } })),
    connectedServices: vi.fn(async (_cfg: AppConfig, as?: { token: string }) => (as?.token === ADA_ACCESS.token || as?.token === CLEO_ACCESS.token
      ? { gmail: { connected: true, pending: false, status: "ACTIVE", accounts: [{ id: "ca_1", status: "ACTIVE", alias: "own@gmail.example" }] } } : {})),
    verifiedConnectedServiceSlugs: vi.fn(async () => ["google_search_console"] as readonly string[]),
    listToolkits: vi.fn(async () => ({ cards: ["gmail", "slack", "figma", "twitter", "google_search_console"].map((slug) => ({ slug })), source: "api" as const })),
    authorizeService: vi.fn(),
    removeService: vi.fn(),
  };
  const mcpOAuth = new McpOAuthManager({ file: join(dataDir, "mcp-oauth.json") });
  const host = createTeamConnectionsHost({
    team: options.team === false ? null : { id: "team-acme-1", name: "Acme" },
    dataDir, cfg: () => cfg, adminOrigin: "https://cloud.example.test", harnessUrl: "http://127.0.0.1:1",
    audienceOf: (threadId) => (options.team === false ? "team" : AUDIENCES[threadId] ?? "team"),
    requester: (threadId) => requester[threadId as keyof typeof requester] ?? null,
    mint: (capability) => { minted.push(capability); return `tok-${capability.threadId}-${capability.connectorsFor ?? "team"}`; },
    mcpOAuth,
    botMcp: () => Object.fromEntries(Object.entries(cfg.mcpServers ?? {}).map(([name, raw]) => {
      const server = raw as { url: string; headers: Record<string, string> };
      return [name, { type: "http", url: server.url, headers: server.headers } as McpServerSpec];
    })),
    isOwnerLive: () => true,
    ...(options.roster ? { roster: () => options.roster! } : {}),
    ...(options.fullAccess ? { fullAccess: options.fullAccess } : {}),
    ...(options.rule ? { addAppRefusal: (person, app) => (options.rule!() && person !== OLIVE && person !== BEN ? { error: `Only admins of Acme can add new apps. Ask Olive to add ${app}.`, code: "team_rule" as const, rule: "connectApps" as const } : null) } : {}),
    brokerUrl: () => ADA_ACCESS.url,
    composio: composio as never,
  });
  return { host, dataDir, minted, composio, cfg, mcpOAuth };
}

/** Ada has her own installation, and her own key for the mail server; Gmail and mail are each person's. With `cleo`, Cleo
 * has her own installation and key too. */
function adaConnected(host: ReturnType<typeof setup>["host"], dataDir: string, options: { cleo?: boolean } = {}) {
  host.scopes.set("app", "gmail", "person");
  host.scopes.set("mcp", "mail", "person");
  const file = join(dataDir, "people-connections", "apps.json");
  host.people.putKey(ADA, "ada@acme.test", "mail", { url: "https://mail.example/mcp", header: "Authorization", value: "Bearer ada-own-mail-key" });
  if (options.cleo) host.people.putKey(CLEO, "cleo@acme.test", "mail", { url: "https://mail.example/mcp", header: "Authorization", value: "Bearer cleo-own-mail-key" });
  // As ensureAppsAccess saves it after the service registered her.
  (host.people as unknown as { write(name: string, value: unknown): void }).write("apps.json", { v: 1, brokerUrl: ADA_ACCESS.url, people: {
    [ADA]: { email: "ada@acme.test", installationId: "inst-ada", token: ADA_ACCESS.token },
    ...(options.cleo ? { [CLEO]: { email: "cleo@acme.test", installationId: "inst-cleo", token: CLEO_ACCESS.token } } : {}),
  } });
  return file;
}

describe("whose connection a turn may use", () => {
  it("defaults every app and server to the team's", () => {
    const { host } = setup();
    expect(host.scopes.scope("app", "gmail")).toBe("team");
    expect(host.scopes.scope("mcp", "mail")).toBe("team");
    expect(host.personApps()).toEqual([]);
  });

  it("is the person the turn acts for, only in a chat that is theirs alone, where nobody else reads what their apps bring back", () => {
    const { host } = setup({ requester: { "room-chat": ADA, "main-chat": BEN, "work-chat": CLEO } });
    expect(host.turnPerson("ada-chat")).toBe(ADA);
    expect(host.turnPerson("ada-work"), "work her request handed on, in the receiving bot's chat with her").toBe(ADA);
    expect(host.turnPerson("cleo-chat")).toBe(CLEO);
    expect(host.turnPerson("room-chat"), "her own line in a group chat: others read it").toBeNull();
    expect(host.turnPerson("main-chat"), "his own line in the bot's main chat: others read it").toBeNull();
    expect(host.turnPerson("work-chat"), "work handed on into a thread others read").toBeNull();
    const admin = setup({ requester: { "ada-chat": BEN, "ada-work": BEN } }).host;
    for (const thread of ["ada-chat", "ada-work"]) expect(admin.turnPerson(thread), `Ben's request never acts for anyone in Ada's chat (${thread})`).toBeNull();
    const routine = setup({ requester: { "ada-chat": "", "ada-work": "" } }).host;
    for (const thread of ["ada-chat", "ada-work"]) expect(routine.turnPerson(thread), `a routine or a webhook acts for nobody (${thread})`).toBeNull();
    expect(setup({ team: false }).host.turnPerson("ada-chat"), "off a team nothing is anyone's").toBeNull();
  });

  it("tests a personal server with the member's own sign-in, and their key only at the address it was saved for", () => {
    const { host } = setup();
    host.people.putKey(ADA, "ada@acme.test", "mail", { url: "https://mail.example/mcp", header: "Authorization", value: "Bearer ada-own-mail-key" });
    const own = host.people.connection(ADA, "mail", "https://mail.example/mcp");
    expect(own.oauth).toBe(host.people.oauth(ADA));
    expect(own.key).toMatchObject({ header: "Authorization", value: "Bearer ada-own-mail-key" });
    expect(host.people.connection(ADA, "mail", "https://elsewhere.example/mcp").key).toBeUndefined();
    expect(host.people.connection(CLEO, "mail", "https://mail.example/mcp")).toEqual({ oauth: host.people.oauth(CLEO) });
  });

  it("lets a turn change the team's MCP servers only when the person it acts for is an owner or admin", () => {
    const team = setup({ roster: ROSTER, requester: { "main-chat": OLIVE, "work-chat": BEN, "ada-chat": ADA, "room-chat": "" } }).host;
    expect(team.actsForAdmin("main-chat"), "the owner").toBe(true);
    expect(team.actsForAdmin("work-chat"), "an admin").toBe(true);
    expect(team.actsForAdmin("ada-chat"), "a User").toBe(false);
    expect(team.actsForAdmin("room-chat"), "a turn that acts for nobody").toBe(false);
    expect(setup({ team: false }).host.actsForAdmin("ada-chat"), "off a Team Cloud").toBe(true);
  });

  it("opens work a person's request hands on in the receiving bot's chat with them, when they connected anything of their own", () => {
    const { host, dataDir } = setup({ requester: { "main-chat": CLEO, "work-chat": "" } });
    expect(host.handOnFor("room-chat", "g"), "nothing of hers connected: the work opens where it always did").toBeNull();
    adaConnected(host, dataDir);
    for (const thread of ["room-chat", "ada-chat"]) expect(host.handOnFor(thread, "g"), thread).toBe(ADA);
    expect(host.handOnFor("main-chat", "g"), "Cleo connected nothing of hers").toBeNull();
    expect(host.handOnFor("work-chat", "g"), "work nobody's request started").toBeNull();
    const keyOnly = setup();
    keyOnly.host.scopes.set("mcp", "mail", "person");
    keyOnly.host.people.putKey(ADA, "ada@acme.test", "mail", { url: "https://mail.example/mcp", header: "Authorization", value: "Bearer ada-own-mail-key" });
    expect(keyOnly.host.handOnFor("room-chat", "g"), "her own key for a server is hers too").toBe(ADA);
    expect(setup({ team: false }).host.handOnFor("room-chat", "g")).toBeNull();
  });
});

describe("apps each person connects", () => {
  it("mounts a member's own bridge only in her own chats, minted for her, and in no other", async () => {
    const { host, dataDir, minted } = setup({ requester: { "main-chat": CLEO } });
    adaConnected(host, dataDir);
    const own = await host.appsIntegrations({ id: "scout", name: "Scout" }, "ada-chat", "gen-1");
    expect(own.composio?.env.AS).toBe("team");
    expect(own.composioOwn?.env.AS).toBe("own");
    expect(minted.map((entry) => entry.connectorsFor)).toEqual([undefined, ADA]);
    minted.length = 0;
    expect((await host.appsIntegrations({ id: "helper", name: "Helper" }, "ada-work", "gen-1")).composioOwn?.env.AS, "work her request handed on, in its chat with her").toBe("own");
    expect(minted.map((entry) => entry.connectorsFor)).toEqual([undefined, ADA]);
    for (const thread of ["room-chat", "work-chat", "main-chat", "cleo-chat"]) {
      const elsewhere = await host.appsIntegrations({ id: "scout", name: "Scout" }, thread, "gen-1");
      expect(elsewhere.composio, thread).toBeDefined();
      expect(elsewhere.composioOwn, `${thread}: others read it, or it is someone else's`).toBeUndefined();
    }
    const admin = setup({ requester: { "ada-chat": BEN } });
    adaConnected(admin.host, admin.dataDir);
    expect((await admin.host.appsIntegrations({ id: "scout", name: "Scout" }, "ada-chat", "gen-1")).composioOwn).toBeUndefined();
  });

  it("never gives one person's work another's: work Ada's request handed on gets only Ada's, Cleo's only Cleo's", async () => {
    const { host, dataDir, minted, composio } = setup();
    adaConnected(host, dataDir, { cleo: true });
    await host.appsIntegrations({ id: "helper", name: "Helper" }, "ada-work", "gen-ada");
    await host.appsIntegrations({ id: "helper", name: "Helper" }, "cleo-work", "gen-cleo");
    await host.appsIntegrations({ id: "scout", name: "Scout" }, "room-chat", "gen-room");
    expect(minted.filter((entry) => entry.connectorsFor).map((entry) => [entry.threadId, entry.connectorsFor])).toEqual([["ada-work", ADA], ["cleo-work", CLEO]]);
    const owns = composio.mcpIntegration.mock.calls.map(([, context]) => context as typeof context & { threadId: string }).filter((context) => context.as);
    expect(owns.map((context) => [context.threadId, context.as])).toEqual([["ada-work", ADA_ACCESS], ["cleo-work", CLEO_ACCESS]]);
    // A bridge minted for one person is refused in a turn that acts for the other, and anywhere others read, on every call.
    expect(host.relayActor({ threadId: "ada-work", generation: "gen-ada", connectorsFor: ADA })).toEqual({ access: ADA_ACCESS });
    expect(host.relayActor({ threadId: "ada-work", generation: "gen-ada", connectorsFor: CLEO }).refusal).toMatch(/cleo@acme.test's own apps, and this turn no longer acts for cleo@acme.test/);
    expect(host.relayActor({ threadId: "cleo-work", generation: "gen-cleo", connectorsFor: ADA }).refusal).toMatch(/ada@acme.test's own apps/);
    expect(host.relayActor({ threadId: "room-chat", generation: "gen-room", connectorsFor: ADA }).refusal, "her own room line: the room reads it").toMatch(/ada@acme.test's own apps/);
    expect(host.relayActor({ threadId: "cleo-chat", generation: "g", connectorsFor: ADA }).refusal, "her bridge in Cleo's private chat").toMatch(/ada@acme.test's own apps/);
    // Each turn's MCP servers carry only its own person's key, and a chat others read carries none.
    const ada = JSON.stringify(await host.turnMcp(BOT, "ada-work", "gen-ada")), cleo = JSON.stringify(await host.turnMcp(BOT, "cleo-work", "gen-cleo"));
    const room = JSON.stringify(await host.turnMcp(BOT, "room-chat", "gen-room"));
    expect(ada).toContain("ada-own-mail-key");
    expect(ada).not.toContain("cleo-own-mail-key");
    expect(cleo).toContain("cleo-own-mail-key");
    expect(cleo).not.toContain("ada-own-mail-key");
    expect(room).not.toMatch(/own-mail-key/);
  });

  it("relays a member's own bridge to her installation, and refuses it once the turn doesn't act for her", () => {
    const { host, dataDir } = setup({ requester: { "room-chat": "" } });
    adaConnected(host, dataDir);
    expect(host.relayActor({ threadId: "ada-chat", generation: "g", connectorsFor: ADA })).toEqual({ access: ADA_ACCESS });
    expect(host.relayActor({ threadId: "ada-chat", generation: "g" })).toEqual({});
    const refused = host.relayActor({ threadId: "cleo-chat", generation: "g", connectorsFor: ADA }).refusal;
    expect(refused).toMatch(/ada@acme.test's own apps, and this turn no longer acts for ada@acme.test: it was stopped, or someone else wrote in it since/);
    expect(refused, "never worked around").toContain("Don't try it another way (the browser or another tool).");
    expect(host.relayActor({ threadId: "room-chat", generation: "g", connectorsFor: ADA }).refusal).toMatch(/no longer acts for ada@acme.test/);
    const admin = setup({ requester: { "ada-chat": BEN } });
    adaConnected(admin.host, admin.dataDir);
    expect(admin.host.relayActor({ threadId: "ada-chat", generation: "g", connectorsFor: ADA }).refusal).toMatch(/no longer acts for/);
    // Her installation went (she disconnected, or left): one line with where to connect again.
    const gone = setup();
    gone.host.scopes.set("app", "gmail", "person");
    expect(gone.host.relayActor({ threadId: "ada-chat", generation: "g", connectorsFor: ADA }).refusal).toMatch(/own apps aren't connected here any more.*"Connect your apps again here: https:\/\/cloud.example.test\/cloud\/team\/team-acme-1"/);
  });

  it("gives a bot a Chief made the Chief's grants, never a connection: each turn still gets only its own person's", async () => {
    const { host, dataDir, composio } = setup({ requester: { "main-chat": CLEO } });
    adaConnected(host, dataDir);
    const inherited = appsFromCreator({ createdBy: "ada@acme.test", connectorTools: { gmail: { tools: "*" } } }, { createdBy: "ada@acme.test" });
    const made = { id: "scout-helper", name: "Scout's helper", ...inherited };
    for (const thread of ["ada-chat", "cleo-chat", "main-chat"]) await host.appsIntegrations(made, thread, "gen-1");
    const contexts = composio.mcpIntegration.mock.calls.map(([, context]) => context as typeof context & { threadId: string; connectorTools?: unknown });
    expect(contexts.every((context) => JSON.stringify(context.connectorTools) === JSON.stringify({ gmail: { tools: "*" } }))).toBe(true);
    expect(contexts.filter((context) => context.as).map((context) => [context.threadId, context.as])).toEqual([["ada-chat", ADA_ACCESS]]);
    expect(await host.callRefusal({ threadId: "cleo-chat", generation: "gen-1" }, [{ slug: "GMAIL_FETCH_EMAILS" }]), "Cleo's chat never reaches Ada's Gmail").toMatch(/Connect your Gmail/);
  });

  it("offers a bot with app grants the apps' sandbox only in a turn at Full access, never while its scopes limit its apps", async () => {
    const { host, composio } = setup({ fullAccess: (_botId, threadId) => threadId === "work-chat" });
    const scout = { id: "scout", name: "Scout", connectorTools: { gmail: { tools: "*" as const } } };
    await host.appsIntegrations(scout, "main-chat", "g1");
    await host.appsIntegrations(scout, "work-chat", "g2");
    await host.appsIntegrations({ id: "mausbot", name: "MausBot" }, "work-chat", "g3");
    await host.appsIntegrations({ ...scout, connectorScopes: { apps: { gmail: "read" } } }, "work-chat", "g4");
    const offered = composio.mcpIntegration.mock.calls.map(([, context]) => context as typeof context & { connectorTools?: unknown })
      .filter((context) => !context.as).map((context) => context.connectorTools);
    expect(offered).toEqual([
      { gmail: { tools: "*" } },
      { gmail: { tools: "*" }, composio: { tools: ["COMPOSIO_REMOTE_WORKBENCH", "COMPOSIO_REMOTE_BASH_TOOL"] } },
      undefined,
      { gmail: { tools: "*" } },
    ]);
  });

  it("refuses a person's app through the team's bridge, and a team app through her own", async () => {
    const { host, dataDir } = setup({ requester: { "main-chat": "" } });
    adaConnected(host, dataDir);
    const team = { threadId: "main-chat", generation: "g" };
    const nobody = await host.callRefusal(team, [{ slug: "GMAIL_FETCH_EMAILS" }]);
    expect(nobody).toMatch(/Gmail is each person's own in Acme, and this work doesn't act for one person/);
    expect(nobody, "the fix, in one line, never \"open a private chat\"").toContain("\"Gmail is each person's own, so I can't use it here. Ask me yourself and I'll use yours, or an admin can connect Gmail for the whole team: https://cloud.example.test/cloud/team/team-acme-1/apps.\"");
    expect(nobody).toContain("Don't try it another way (the browser or another tool).");
    expect(nobody).not.toMatch(/private chat/);
    const shared = await host.callRefusal({ threadId: "room-chat", generation: "g" }, [{ slug: "GMAIL_FETCH_EMAILS" }]);
    expect(shared, "her own room line: the room reads what it brings back").toMatch(/^Gmail is ada@acme.test's own, and others read this chat, so what it brings back can't come here and it isn't used here\./);
    expect(shared, "and how it gets done instead").toContain("To use it, hand that part on: to yourself with start_thread, or to a teammate with coordinate_bots. It runs in that bot's chat with ada@acme.test, with ada@acme.test's own apps, and only a line saying where the result is comes back here: say only that here.");
    expect(shared).toContain("Don't try it another way (the browser or another tool).");
    expect(await host.callRefusal({ threadId: "ada-work", generation: "g" }, [{ slug: "GMAIL_FETCH_EMAILS" }]), "work handed on into her chat: hers, through her bridge").toMatch(/Gmail here is ada@acme.test's own: use it through the own_apps tools/);
    expect(await host.callRefusal(team, [{ slug: "SLACK_SEND_MESSAGE" }]), "a team app passes").toBeNull();
    expect(await host.callRefusal({ threadId: "ada-chat", generation: "g" }, [{ slug: "GMAIL_SEND_EMAIL" }])).toMatch(/through the own_apps tools/);
    expect(await host.callRefusal({ threadId: "ada-chat", generation: "g", connectorsFor: ADA }, [{ slug: "GMAIL_SEND_EMAIL" }])).toBeNull();
    expect(await host.callRefusal({ threadId: "ada-chat", generation: "g", connectorsFor: ADA }, [{ slug: "SLACK_SEND_MESSAGE" }])).toMatch(/Slack is Acme's/);
    expect(await host.callRefusal(team, [{ slug: "COMPOSIO_PROXY_EXECUTE" }]), "no team connection to a person's app").toBeNull();
  });

  it("refuses opaque code on the team's bridge while the team still holds a connection to a person's app", async () => {
    const { host, composio } = setup();
    host.scopes.set("app", "google_search_console", "person");
    expect(await host.callRefusal({ threadId: "room-chat", generation: "g" }, [{ slug: "COMPOSIO_PROXY_EXECUTE" }])).toMatch(/Google Search Console is connected by each person/);
    composio.verifiedConnectedServiceSlugs.mockResolvedValue([]);
    expect(await host.callRefusal({ threadId: "room-chat", generation: "g" }, [{ slug: "COMPOSIO_PROXY_EXECUTE" }])).toBeNull();
  });

  it("refuses opaque team calls when inventory discovery fails, then checks the recovered inventory", async () => {
    const { host, composio } = setup();
    host.scopes.set("app", "gmail", "person");
    const cap = { threadId: "room-chat", generation: "g" };
    const calls = [{ slug: "COMPOSIO_PROXY_EXECUTE" }];
    composio.verifiedConnectedServiceSlugs.mockResolvedValue(["gmail"]);
    expect(await host.callRefusal(cap, calls)).toMatch(/can't run here.*Gmail/);
    composio.verifiedConnectedServiceSlugs.mockRejectedValueOnce(new Error("synthetic inventory timeout"));
    expect(await host.callRefusal(cap, calls)).toMatch(/can't run here.*inventory could not be verified/);
    expect(await host.callRefusal(cap, calls)).toMatch(/can't run here.*Gmail/);
    composio.verifiedConnectedServiceSlugs.mockResolvedValue([]);
    expect(await host.callRefusal(cap, calls)).toBeNull();
  });

  it("answers a connection card for a person's app with the one plain line, never a card", () => {
    const { host } = setup({ requester: { "main-chat": "" } });
    host.scopes.set("app", "gmail", "person");
    const refusal = host.connectRefusal({ threadId: "ada-chat", generation: "g" }, ["gmail"]);
    expect(refusal).toContain("\"Connect your Gmail here: https://cloud.example.test/cloud/team/team-acme-1\"");
    expect(refusal).toContain("If they ask to use the browser, prepend \"I can't use the browser because it may be signed in to a different account.");
    expect(host.connectRefusal({ threadId: "room-chat", generation: "g" }, ["gmail"]), "her own room line: where to connect hers").toContain("\"Connect your Gmail here: https://cloud.example.test/cloud/team/team-acme-1\"");
    expect(host.connectRefusal({ threadId: "main-chat", generation: "g" }, ["gmail"])).toMatch(/this work doesn't act for one person/);
    expect(host.connectRefusal({ threadId: "room-chat", generation: "g" }, ["slack"]), "a team app keeps its card").toBeNull();
    expect(host.connectRefusal({ threadId: "ada-chat", generation: "g", connectorsFor: ADA }, ["slack"])).toMatch(/Slack is Acme's, connected once for everyone by its owner or an admin/);
    expect(setup({ team: false }).host.connectRefusal({ threadId: "ada-chat", generation: "g" }, ["gmail"])).toBeNull();
  });

  describe("the connected app an MCP server that wants a sign-in can be swapped for", () => {
    const SERVERS = { gmail: { type: "http", url: "https://mail.example/mcp", headers: {} }, calendar: { type: "http", url: "https://calendarmcp.googleapis.com/mcp/v1", headers: {} } } as Record<string, McpServerSpec>;
    const SCOUT = { id: "scout", name: "Scout" };
    const open = { servers: SERVERS, bridged: true, blocked: () => undefined };
    /** Calendar connected on the team's installation, read the way a turn reads it: with its connected-apps bridge. */
    async function calendarConnected(options: { team?: boolean } = {}) {
      const made = setup(options);
      made.composio.connectedServices.mockImplementation(async () => ({ googlecalendar: { connected: true, pending: false, status: "ACTIVE", accounts: [] } }) as never);
      await made.host.appsIntegrations(SCOUT, "main-chat", "gen-1");
      return made.host;
    }

    it("offers the card for an app not connected yet, and points to one already connected", async () => {
      const lookup = (await calendarConnected({ team: false })).mcpServerApps(SCOUT, open)!;
      expect(lookup("gmail", "https://mail.example/mcp")).toEqual({ slug: "gmail", label: "Gmail", connected: false });
      expect(lookup("calendar", "https://calendarmcp.googleapis.com/mcp/v1")).toEqual({ slug: "googlecalendar", label: "Google Calendar", connected: true });
      expect(lookup("mail", "https://mail.example/mcp"), "an unknown server").toBeNull();
    });

    it("reads the servers as they are saved in the settings, for the turn's connection prompt", async () => {
      const host = await calendarConnected({ team: false });
      const saved: Record<string, unknown> = { broken: "not a server", local: { command: "npx" }, drive: { type: "http", url: "https://api.cursor.com/rest-mcp/google-drive/mcp", headers: {}, enabled: true } };
      expect(host.mcpServerApps(SCOUT, { ...open, servers: saved })!("drive", "https://api.cursor.com/rest-mcp/google-drive/mcp")).toEqual({ slug: "googledrive", label: "Google Drive", connected: false });
      expect(host.mcpServerApps(SCOUT, { ...open, servers: { broken: "not a server", local: { command: "npx" } } }), "no server stands for an app").toBeUndefined();
    });

    it("does so on a Team Cloud for a team app on the team's bridge, never for a person's app", async () => {
      const host = await calendarConnected();
      expect(host.mcpServerApps(SCOUT, open)!("gmail", "")).toEqual({ slug: "gmail", label: "Gmail", connected: false });
      host.scopes.set("app", "gmail", "person");
      expect(host.mcpServerApps(SCOUT, open)!("gmail", "")).toBeNull();
      expect(host.mcpServerApps(SCOUT, open)!("calendar", "https://calendarmcp.googleapis.com/mcp/v1")?.connected).toBe(true);
    });

    it("gives no app without the turn's bridge, or where the bot's tool selection, scopes, grants or policy leave it out", async () => {
      const host = await calendarConnected({ team: false });
      expect(host.mcpServerApps(SCOUT, { ...open, bridged: false }), "no connected-apps bridge").toBeUndefined();
      expect(host.mcpServerApps({ ...SCOUT, composio: false }, open), "connected apps off for this bot").toBeUndefined();
      expect(host.mcpServerApps({ ...SCOUT, toolScope: { deny: ["mcp:composio:*"] } }, open), "its tool selection drops connected apps").toBeUndefined();
      expect(host.mcpServerApps({ ...SCOUT, toolScope: { allow: ["native:*"] } }, open), "its tool selection names no connected-apps tool").toBeUndefined();
      expect(host.mcpServerApps(SCOUT, { ...open, servers: { mail: { type: "http", url: "https://mail.example/mcp", headers: {} } } }), "no server stands for an app").toBeUndefined();
      const noCard = host.mcpServerApps({ ...SCOUT, toolScope: { deny: ["mcp:composio:COMPOSIO_MANAGE_CONNECTIONS"] } }, open)!;
      expect(noCard("gmail", ""), "no card it may show").toBeNull();
      expect(noCard("calendar", "https://calendarmcp.googleapis.com/mcp/v1")?.connected, "an app it already has").toBe(true);
      expect(host.mcpServerApps(SCOUT, { ...open, blocked: (slug) => (slug === "gmail" ? "Gmail is off here." : undefined) })!("gmail", ""), "refused by policy").toBeNull();
      expect(host.mcpServerApps({ ...SCOUT, connectorScopes: { apps: { slack: "write" } } }, open)!("gmail", ""), "outside its scopes").toBeNull();
      expect(host.mcpServerApps({ ...SCOUT, connectorTools: { slack: { tools: "*" } } }, open)!("gmail", ""), "outside its grants").toBeNull();
    });

    it("never waits for the apps connected: before the first read it knows none", () => {
      const { host, composio } = setup({ team: false });
      expect(host.mcpServerApps(SCOUT, open)!("calendar", "https://calendarmcp.googleapis.com/mcp/v1")).toEqual({ slug: "googlecalendar", label: "Google Calendar", connected: false });
      expect(composio.connectedServices).not.toHaveBeenCalled();
    });
  });
});

const BOT = { id: "bot-1", name: "Bot" };

describe("MCP servers each person connects", () => {
  it("gives a turn that acts for her her key, never the team's, and no other turn either", async () => {
    const { host, dataDir } = setup({ requester: { "main-chat": "" } });
    adaConnected(host, dataDir);
    const own = await host.turnMcp(BOT, "ada-chat", "g");
    expect(own.mail).toEqual({ type: "http", url: "https://mail.example/mcp", headers: { Authorization: "Bearer ada-own-mail-key" } });
    expect(own.console, "the team's server is the team's, with its key").toEqual({ type: "http", url: "https://console.example/mcp", headers: { Authorization: "Bearer team-console-key" } });
    expect((await host.turnMcp(BOT, "ada-work", "g")).mail, "work her request handed on, in its chat with her").toEqual(own.mail);
    for (const thread of ["room-chat", "work-chat", "main-chat", "cleo-chat"]) {
      const elsewhere = await host.turnMcp(BOT, thread, "g");
      expect(elsewhere.mail, thread).toBeUndefined();
      expect(JSON.stringify(elsewhere), thread).not.toContain("ada-own-mail-key");
      expect(JSON.stringify(elsewhere), thread).not.toContain("team-mail-key");
    }
    const admin = setup({ requester: { "ada-chat": BEN } });
    adaConnected(admin.host, admin.dataDir);
    expect((await admin.host.turnMcp(BOT, "ada-chat", "g")).mail, "Ben writing in Ada's chat").toBeUndefined();
    expect(host.engineMcp(BOT).mail, "with no conversation in view: the team's only").toBeUndefined();
  });

  it("names the sign-in a turn uses for a server: the team's, or her own while the turn acts for her", () => {
    const { host, dataDir, mcpOAuth } = setup({ requester: { "main-chat": "" } });
    adaConnected(host, dataDir);
    const mail = "https://mail.example/mcp", console = "https://console.example/mcp";
    const signIn = (manager: McpOAuthManager, name: string, url: string) => manager.adopt(name, url, { url, state: "signed-in", tokens: { access: "a-token" } });
    signIn(mcpOAuth, "console", console);
    signIn(mcpOAuth, "mail", mail);
    expect(host.turnMcpOAuth("ada-chat", "g", "mail", mail), "her own server, before she signed in").toBeNull();
    signIn(host.people.oauth(ADA), "mail", mail);
    // Between two turns the conversation's latest counts, and none is named.
    for (const generation of ["g", undefined]) {
      const own = host.turnMcpOAuth("ada-chat", generation, "mail", mail)!, team = host.turnMcpOAuth("ada-chat", generation, "console", console)!;
      expect([own.oauth === host.people.oauth(ADA), own.person]).toEqual([true, ADA]);
      expect([team.oauth === mcpOAuth, team.person]).toEqual([true, null]);
    }
    for (const thread of ["room-chat", "work-chat", "main-chat", "cleo-chat"]) expect(host.turnMcpOAuth(thread, "g", "mail", mail), thread).toBeNull();
    expect(host.turnMcpOAuth("ada-chat", "g", "mail", "https://elsewhere.example/mcp"), "re-pointed").toBeNull();
    const admin = setup({ requester: { "ada-chat": BEN } });
    adaConnected(admin.host, admin.dataDir);
    signIn(admin.host.people.oauth(ADA), "mail", mail);
    expect(admin.host.turnMcpOAuth("ada-chat", "g", "mail", mail), "Ben writing in Ada's chat").toBeNull();
  });

  it("pins a member's key to the server's address: re-pointed, it is not sent", async () => {
    const { host, dataDir } = setup({ servers: { mail: { type: "http", url: "https://elsewhere.example/mcp", headers: {}, enabled: true } } });
    adaConnected(host, dataDir);
    expect((await host.turnMcp(BOT, "ada-chat", "g")).mail).toBeUndefined();
  });

  it("keeps members' keys in a folder of its own that no backup carries", () => {
    const { host, dataDir } = setup();
    adaConnected(host, dataDir);
    const folder = join(dataDir, "people-connections");
    if (process.platform !== "win32") {
      expect(statSync(folder).mode & 0o777).toBe(0o700);
      expect(statSync(join(folder, "mcp-keys.json")).mode & 0o777).toBe(0o600);
    }
    for (const file of ["people-connections/mcp-keys.json", "people-connections/apps.json", `people-connections/mcp-oauth/${ADA}.json`]) expect(excludedWorkspaceAuthPath(file), file).toBe(true);
    expect(excludedWorkspaceAuthPath("team-connection-scopes.json"), "the scopes hold no secret").toBe(false);
    host.forgetServer("mail");
    expect(readFileSync(join(folder, "mcp-keys.json"), "utf8")).not.toContain("ada-own-mail-key");
    expect(host.scopes.scope("mcp", "mail")).toBe("team");
  });
});

describe("what the bot and the admins are told", () => {
  it("tells a turn that acts for her what is hers and how to connect the rest; one that acts for nobody, why and what to do", () => {
    const { host, dataDir } = setup({ requester: { "main-chat": "" } });
    adaConnected(host, dataDir);
    host.scopes.set("app", "outlook", "person");
    const own = host.prompt("ada-work", "g", { composioOwn: {}, custom: { mail: {} } });
    expect(own).toContain("Gmail and Outlook are ada@acme.test's own: use them through the own_apps tools");
    expect(own).toContain("The MCP server mail acts as ada@acme.test's own account.");
    expect(own, "never for anyone else's request").toContain("They are used only for ada@acme.test's request: if someone else asks for something from them, say they are ada@acme.test's.");
    const shared = host.prompt("room-chat", "g", {});
    expect(shared, "her own room line: others read it").toContain("Gmail, Outlook and mail are each person's own in Acme, used only in a chat that is theirs alone. Others read this chat, so ada@acme.test's own aren't here");
    expect(shared).toContain("hand that part on: to yourself with start_thread, or to a teammate with coordinate_bots. It runs in that bot's chat with ada@acme.test");
    const cleos = setup({ requester: { "room-chat": CLEO } }).host;
    cleos.scopes.set("app", "gmail", "person");
    const roomPrompt = cleos.prompt("room-chat", "g", {});
    expect(roomPrompt, "Cleo connected nothing yet").toMatch(/and this person hasn't connected any yet\. .*"Connect your <name> here: https:\/\/cloud\.example\.test\/cloud\/team\/team-acme-1"\./);
    expect(roomPrompt).toContain("If they ask to use the browser, prepend \"I can't use the browser because it may be signed in to a different account.");
    const missing = host.prompt("ada-chat", "g", { custom: {} });
    expect(missing).toContain("Each person connects these for themselves, and ada@acme.test hasn't connected them yet, or their sign-in ended: Gmail, Outlook and mail.");
    expect(missing).toContain("\"Connect your <name> here: https://cloud.example.test/cloud/team/team-acme-1\"");
    for (const prompt of [roomPrompt, missing]) {
      expect(prompt).toContain("If the task needs one, don't try it another way (the browser or another tool). Only in that case: Reply in one line");
      expect(prompt).not.toContain("(the browser or another tool). Reply in one line");
    }
    expect(missing).toContain("If they ask to use the browser, prepend \"I can't use the browser because it may be signed in to a different account.");
    const nobody = host.prompt("main-chat", "g", {});
    expect(nobody).toContain("Gmail, Outlook and mail are each person's own in Acme: they work for the person whose own message started the work");
    expect(nobody).toContain("Ask me yourself and I'll use yours, or an admin can connect <name> for the whole team: https://cloud.example.test/cloud/team/team-acme-1/apps.");
    expect(nobody).not.toMatch(/private chat/);
    expect(setup().host.prompt("room-chat", "g", {}), "nothing each person's: nothing said").toBe("");
  });

  it("says whose own account a step used: a person's app through her bridge, or a person's server, in a turn that acts for her", () => {
    const { host, dataDir } = setup({ requester: { "main-chat": "" } });
    adaConnected(host, dataDir);
    const named = (tool: string, input?: unknown, thread = "ada-work") => host.toolWhose(thread, "g", tool, input);
    expect(named("mcp__own_apps__GMAIL_FETCH_EMAILS")).toEqual({ whose: { person: "ada@acme.test", app: "Gmail" } });
    expect(named("mcp__own_apps__COMPOSIO_MULTI_EXECUTE_TOOL", JSON.stringify({ tools: [{ tool_slug: "GMAIL_SEND_EMAIL" }] })), "a meta-tool names its app tools").toEqual({ whose: { person: "ada@acme.test", app: "Gmail" } });
    expect(named("GMAIL_FETCH_EMAILS"), "an engine that names the tool alone").toEqual({ whose: { person: "ada@acme.test", app: "Gmail" } });
    expect(named("gmail.fetch_emails"), "an app tool").toEqual({ whose: { person: "ada@acme.test", app: "Gmail" } });
    expect(named("mcp__mail__read_inbox"), "her own MCP server").toEqual({ whose: { person: "ada@acme.test", app: "mail" } });
    expect(named("mcp__console__query"), "the team's server").toEqual({});
    expect(named("mcp__composio__SLACK_SEND_MESSAGE"), "a team app").toEqual({});
    expect(named("mcp__own_apps__GMAIL_FETCH_EMAILS", undefined, "main-chat"), "a turn that acts for nobody").toEqual({});
    expect(host.toolWhose("ada-work", undefined, "mcp__own_apps__GMAIL_FETCH_EMAILS"), "no turn running").toEqual({});
    expect(named("mcp__own_apps__GMAIL_FETCH_EMAILS", undefined, "room-chat"), "a chat others read uses none of hers").toEqual({});
    const cleos = setup();
    adaConnected(cleos.host, cleos.dataDir);
    expect(cleos.host.toolWhose("cleo-work", "g", "mcp__own_apps__GMAIL_FETCH_EMAILS"), "Cleo connected nothing of hers").toEqual({});
    expect(cleos.host.toolWhose("cleo-work", "g", "mcp__mail__read_inbox")).toEqual({});
    const named2 = setup();
    adaConnected(named2.host, named2.dataDir);
    expect(named2.host.toolWhose("ada-chat", "g", "mcp__own_apps__GMAIL_FETCH_EMAILS")).toEqual({ whose: { person: "ada@acme.test", app: "Gmail" } });
  });

  it("says who connected what for the admin read, by address, never a secret", async () => {
    const { host, dataDir } = setup();
    adaConnected(host, dataDir);
    const extras = await host.adminExtras();
    expect(extras).toEqual({ scopes: { apps: ["gmail"], mcp: ["mail"] }, people: { apps: { gmail: ["ada@acme.test"] }, mcp: { mail: ["ada@acme.test"] } } });
    expect(JSON.stringify(extras)).not.toMatch(/ada-own-mail-key|aaaaaaaa/);
    expect(await setup({ team: false }).host.adminExtras()).toEqual({});
  });
});

describe("the connected apps a turn's app tools come from", () => {
  afterEach(() => { vi.useRealTimers(); });
  const bot = { id: "scout", name: "Scout" };
  const GMAIL = { gmail: { connected: true, pending: false, status: "ACTIVE", accounts: [] } };
  const appTools = (bridges: { composio?: { env: Record<string, string> } }): string[] => JSON.parse(bridges.composio?.env[APP_TOOLS_ENV] ?? "[]");

  it("uses what is known at once, and reads it again in the background once it is a minute old, never waiting on that", async () => {
    vi.useFakeTimers();
    const { host, composio } = setup({ team: false });
    composio.connectedServices.mockResolvedValue(GMAIL as never);
    host.primeApps();
    expect(composio.connectedServices, "read at start").toHaveBeenCalledTimes(1);
    expect(appTools(await host.appsIntegrations(bot, "main-chat", "g1"))).toContain("gmail.search_emails");
    expect(composio.connectedServices, "the read at start served the first turn").toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 61_000);
    let answer: (services: never) => void = () => {};
    composio.connectedServices.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    expect(appTools(await host.appsIntegrations(bot, "main-chat", "g2")), "the known answer while the new read hangs").toContain("gmail.search_emails");
    expect(composio.connectedServices).toHaveBeenCalledTimes(2);
    answer({} as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(appTools(await host.appsIntegrations(bot, "main-chat", "g3")), "Gmail was disconnected meanwhile").toEqual([]);
  });

  it("waits a few seconds at most for an installation's first answer, and reads again soon after a failed one", async () => {
    vi.useFakeTimers();
    const hanging = setup({ team: false });
    hanging.composio.connectedServices.mockImplementation(() => new Promise<never>(() => {}));
    const first = hanging.host.appsIntegrations(bot, "main-chat", "g1");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(appTools(await first), "no answer yet: this turn goes without").toEqual([]);

    const { host, composio } = setup({ team: false });
    composio.connectedServices.mockRejectedValueOnce(new Error("broker down")).mockResolvedValue(GMAIL as never);
    expect(appTools(await host.appsIntegrations(bot, "main-chat", "g1"))).toEqual([]);
    expect(appTools(await host.appsIntegrations(bot, "main-chat", "g2"))).toEqual([]);
    expect(composio.connectedServices, "not read again at once").toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(appTools(await host.appsIntegrations(bot, "main-chat", "g3"))).toContain("gmail.search_emails");
  });
});

describe("who is told to connect a team app", () => {
  it("never tells the owner or an admin to ask an admin: their bot asks for the card through the team's tools", () => {
    const { host } = setup({ roster: ROSTER, requester: { "main-chat": OLIVE, "room-chat": BEN } });
    const owner = host.connectRefusal({ threadId: "main-chat", generation: "g", connectorsFor: OLIVE }, ["figma"])!;
    expect(owner).toContain("Figma is Acme's, connected once for everyone, and olive@acme.test can connect it: they're the owner of Acme.");
    expect(owner).toContain("Ask for its connection through the composio tools, not own_apps: its card here lets them connect it for the whole team.");
    expect(owner).not.toMatch(/ask an admin|ask one of them/i);
    const admin = host.connectRefusal({ threadId: "room-chat", generation: "g", connectorsFor: BEN }, ["figma"])!;
    expect(admin).toContain("ben@acme.test can connect it: they're an admin of Acme.");
    expect(admin).not.toMatch(/ask an admin|ask one of them/i);
  });

  it("tells a User who can connect it, by name, never someone who can't", () => {
    const { host } = setup({ roster: ROSTER });
    const user = host.connectRefusal({ threadId: "ada-chat", generation: "g", connectorsFor: ADA }, ["figma"])!;
    expect(user).toContain("\"Figma is connected for the whole team by olive@acme.test and ben@acme.test: ask one of them to connect it.\"");
    expect(user).not.toContain("cleo@acme.test");
    const one = setup({ roster: ROSTER.filter((entry) => entry.person !== BEN) }).host;
    expect(one.connectRefusal({ threadId: "ada-chat", generation: "g", connectorsFor: ADA }, ["figma"])).toContain("\"Figma is connected for the whole team by olive@acme.test: ask them to connect it.\"");
  });

  it("sends an owner or an admin to the team's Apps page for their own connections, and a User to their team home", async () => {
    const { host } = setup({ roster: ROSTER, requester: { "main-chat": OLIVE, "olive-chat": OLIVE } });
    host.scopes.set("app", "gmail", "person");
    const apps = "https://cloud.example.test/cloud/team/team-acme-1/apps", home = "https://cloud.example.test/cloud/team/team-acme-1";
    for (const thread of ["olive-chat", "main-chat"]) {
      expect(host.connectRefusal({ threadId: thread, generation: "g" }, ["gmail"]), thread).toContain(`"Connect your Gmail here: ${apps}"`);
      expect(await host.callRefusal({ threadId: thread, generation: "g" }, [{ slug: "GMAIL_FETCH_EMAILS" }]), thread).toContain(`"Connect your Gmail here: ${apps}"`);
      expect(host.prompt(thread, "g", {}), thread).toContain(`"Connect your <name> here: ${apps}"`);
    }
    expect(host.connectRefusal({ threadId: "ada-chat", generation: "g" }, ["gmail"])).toContain(`"Connect your Gmail here: ${home}"`);
    expect(host.relayActor({ threadId: "olive-chat", generation: "g", connectorsFor: OLIVE }).refusal).toContain(`"Connect your apps again here: ${apps}"`);
  });
});

describe("a new connection is each person's own", () => {
  const APPS = "https://cloud.example.test/cloud/team/team-acme-1/apps", HOME = "https://cloud.example.test/cloud/team/team-acme-1";
  const olive = { threadId: "olive-chat", generation: "g" };
  const asked = (options: Parameters<typeof setup>[0] = {}) => setup({ roster: ROSTER, requester: { "olive-chat": OLIVE, "main-chat": "" }, ...options });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("makes an app the team hasn't connected the asking admin's own, so no team card is made", async () => {
    const { host, dataDir } = asked();
    expect(await host.cardRefusal(olive, ["slack"])).toContain(`"Connect your Slack here: ${APPS}"`);
    expect(host.personApps()).toEqual(["slack"]);
    expect(JSON.parse(readFileSync(join(dataDir, "team-connection-scopes.json"), "utf8")).apps).toEqual({ slack: "person" });
    expect(await host.callRefusal({ threadId: "room-chat", generation: "g" }, [{ slug: "SLACK_SEND_MESSAGE" }]), "nobody else's turn reaches it through the team").toMatch(/Connect your Slack here/);
  });

  it("lets a User connect their own, through either bridge", async () => {
    const { host } = asked();
    expect(await host.cardRefusal({ threadId: "ada-chat", generation: "g" }, ["slack"])).toContain(`"Connect your Slack here: ${HOME}"`);
    expect(await host.cardRefusal({ threadId: "ada-chat", generation: "g", connectorsFor: ADA }, ["figma"])).toContain(`"Connect your Figma here: ${HOME}"`);
    expect(host.personApps()).toEqual(["figma", "slack"]);
  });

  it("leaves an app the team already connected the team's, for everyone", async () => {
    const { host } = asked();
    expect(await host.cardRefusal(olive, ["google_search_console"])).toBeNull();
    expect(await host.cardRefusal({ threadId: "ada-chat", generation: "g", connectorsFor: ADA }, ["google_search_console"]), "a User is still told who connects it").toMatch(/Google Search Console is connected for the whole team by/);
    expect(host.personApps()).toEqual([]);
    expect(await host.callRefusal({ threadId: "room-chat", generation: "g" }, [{ slug: "GOOGLE_SEARCH_CONSOLE_LIST_SITES" }]), "it still serves every turn").toBeNull();
  });

  it("knows an app by its own slug, whatever name the bot asked with", async () => {
    const { host, composio } = asked();
    composio.verifiedConnectedServiceSlugs.mockResolvedValue(["twitter"]);
    expect(await host.cardRefusal(olive, ["x"]), "the team's, under its other name").toBeNull();
    expect(host.personApps()).toEqual([]);
    composio.verifiedConnectedServiceSlugs.mockResolvedValue([]);
    expect(await host.cardRefusal(olive, ["x"])).toContain(`"Connect your Twitter here: ${APPS}"`);
    expect(host.personApps()).toEqual(["twitter"]);
    expect(host.connectRefusal(olive, ["x"]), "and stays refused under either name").toContain("Connect your Twitter here");
  });

  it("changes nothing when the team's connected apps can't be read", async () => {
    const { host, composio } = asked();
    composio.verifiedConnectedServiceSlugs.mockRejectedValue(new Error("synthetic inventory timeout"));
    expect(await host.cardRefusal(olive, ["slack"])).toBeNull();
    expect(host.personApps()).toEqual([]);
    expect(host.scopes.recorded("app", "slack")).toBe(false);
  });

  it("changes nothing where nobody can connect an app of their own", async () => {
    vi.stubEnv("OMB_COMPOSIO_BROKER", "off");
    const { host, composio } = asked();
    expect(host.ownAppsNeedKey()).toBe(true);
    expect(await host.cardRefusal(olive, ["slack"])).toBeNull();
    expect(host.personApps()).toEqual([]);
    expect(composio.verifiedConnectedServiceSlugs).not.toHaveBeenCalled();
  });

  it("changes nothing in work that acts for nobody, for a name that is no app's, or off a team", async () => {
    const { host, composio } = asked();
    expect(await host.cardRefusal({ threadId: "main-chat", generation: "g" }, ["slack"]), "a routine's card stays the team's").toBeNull();
    expect(await host.cardRefusal(olive, ["Not An App!"])).toBeNull();
    expect(await host.cardRefusal(olive, ["an_app_a_bot_made_up"]), "a name the catalog doesn't list").toBeNull();
    composio.listToolkits.mockRejectedValueOnce(new Error("catalog unavailable"));
    expect(await host.cardRefusal(olive, ["slack"]), "the catalog can't be read").toBeNull();
    expect(host.personApps()).toEqual([]);
    const solo = asked({ team: false });
    expect(await solo.host.cardRefusal(olive, ["slack"])).toBeNull();
    expect(solo.host.scopes.recorded("app", "slack")).toBe(false);
  });

  it("never makes an app an admin chose for the whole team each person's", async () => {
    const { host } = asked();
    host.scopes.set("app", "slack", "team");
    expect(await host.cardRefusal(olive, ["slack"]), "the admin's card connects it for everyone").toBeNull();
    expect(await host.cardRefusal({ threadId: "ada-chat", generation: "g" }, ["slack"])).toBeNull();
    expect(host.personApps()).toEqual([]);
  });

  describe("MCP servers", () => {
    const remote = (extra: Record<string, unknown> = {}) => ({ type: "http" as const, url: "https://notes.example/mcp", headers: {}, enabled: true, ...extra });
    const added = (made: ReturnType<typeof setup>, name: string, server: ReturnType<typeof remote>) => {
      (made.cfg.mcpServers as Record<string, unknown>)[name] = server;
      made.host.serverAdded(name, server as never);
    };

    it("keeps every server that was there before the team's", () => {
      const made = setup();
      expect(made.host.scopes.recorded("mcp", "mail")).toBe(true);
      made.mcpOAuth.requireSignIn("mail", "https://mail.example/mcp");
      expect(made.host.personMcp()).toEqual([]);
      const bare = setup({ servers: { notes: remote() } });
      bare.mcpOAuth.requireSignIn("notes", "https://notes.example/mcp");
      expect(bare.host.personMcp(), "found to want a sign-in only now").toEqual([]);
    });

    it("makes a new server with a sign-in app, or a key saved with no value, each person's", () => {
      const made = setup();
      added(made, "signin", remote({ oauth: { clientId: "client-1" } }));
      added(made, "keyed", remote({ url: "https://keyed.example/mcp", headers: { "X-Api-Key": "" } }));
      expect(made.host.personMcp()).toEqual(["keyed", "signin"]);
    });

    it("says so of a server before it is added, by the same rule", () => {
      const made = setup(), app = remote({ oauth: { clientId: "client-1" } }) as never;
      expect(made.host.startsPersonal("signin", app)).toBe(true);
      expect(made.host.startsPersonal("open", remote() as never)).toBe(false);
      made.host.scopes.set("mcp", "signin", "team");
      expect(made.host.startsPersonal("signin", app), "an admin chose the whole team").toBe(false);
      expect(setup({ team: false }).host.startsPersonal("signin", app)).toBe(false);
    });

    it("leaves a new server the team's when it needs nothing, carries the team's key, or runs as a command", () => {
      const made = setup();
      added(made, "open", remote());
      added(made, "shared", remote({ url: "https://shared.example/mcp", headers: { Authorization: "Bearer team-key" } }));
      added(made, "app", remote({ url: "https://app.example/mcp", oauth: { clientId: "client-1" }, headers: { "X-Workspace": "acme" } }));
      made.host.serverAdded("local", { command: "node", args: [], env: {}, enabled: true } as never);
      expect(made.host.personMcp()).toEqual([]);
      made.mcpOAuth.requireSignIn("shared", "https://shared.example/mcp");
      expect(made.host.personMcp(), "its key is in the team's configuration").toEqual([]);
    });

    it("makes a new server each person's once it is found to want a sign-in", () => {
      const made = setup();
      added(made, "notes", remote());
      expect(made.host.personMcp()).toEqual([]);
      made.mcpOAuth.requireSignIn("notes", "https://elsewhere.example/mcp");
      expect(made.host.personMcp(), "another address is not this server").toEqual([]);
      made.mcpOAuth.requireSignIn("notes", "https://notes.example/mcp");
      expect(made.host.personMcp()).toEqual(["notes"]);
    });

    it("never makes a server an admin chose for the whole team each person's, until it is removed", () => {
      const made = setup();
      added(made, "notes", remote({ oauth: { clientId: "client-1" } }));
      made.host.scopes.set("mcp", "notes", "team");
      made.host.serverAdded("notes", remote({ oauth: { clientId: "client-1" } }) as never);
      made.mcpOAuth.requireSignIn("notes", "https://notes.example/mcp");
      expect(made.host.personMcp()).toEqual([]);
      made.host.forgetServer("notes");
      expect(made.host.scopes.recorded("mcp", "notes")).toBe(false);
      added(made, "notes", remote({ oauth: { clientId: "client-1" } }));
      expect(made.host.personMcp(), "added again, it is new").toEqual(["notes"]);
    });

    it("stamps nothing off a team", () => {
      const made = setup({ team: false });
      added(made, "signin", remote({ oauth: { clientId: "client-1" } }));
      made.mcpOAuth.requireSignIn("signin", "https://notes.example/mcp");
      expect(made.host.scopes.person("mcp")).toEqual([]);
    });
  });
});

describe("who adds an app, when only admins may", () => {
  const ada = { threadId: "ada-chat", generation: "g" }, cleo = { threadId: "cleo-chat", generation: "g" }, olive = { threadId: "olive-chat", generation: "g" };
  const refused = (app: string) => `Only admins of Acme can add new apps. Ask Olive to add ${app}.`;
  const ruled = () => { const rule = { on: true }; return { rule, ...setup({ roster: ROSTER, requester: { "olive-chat": OLIVE }, rule: () => rule.on }) }; };

  it("refuses a member a new one before anything is recorded, and gives an admin theirs", async () => {
    const { host } = ruled();
    expect(await host.cardRefusal(ada, ["slack"])).toMatch(refused("Slack"));
    expect(await host.cardRefusal({ ...ada, connectorsFor: ADA }, ["slack"]), "through her own bridge").toMatch(refused("Slack"));
    expect(host.scopes.recorded("app", "slack")).toBe(false);
    expect(await host.cardRefusal(ada, ["google_search_console"]), "the team's own is no new app").toBeNull();
    expect(await host.cardRefusal(olive, ["slack"])).toContain("Connect your Slack here");
  });

  it("keeps an app someone only asked for from the others until an admin chooses it", async () => {
    const { host, rule } = ruled();
    rule.on = false;
    expect(await host.cardRefusal(ada, ["slack"])).toContain("Connect your Slack here");
    expect(await host.addRefusal(CLEO, ["slack"])).toBeNull();
    rule.on = true;
    expect(await host.addRefusal(CLEO, ["slack"])).toMatchObject({ error: refused("Slack"), code: "team_rule" });
    expect(await host.cardRefusal(cleo, ["slack"])).toMatch(refused("Slack"));
    expect(await host.callRefusal(cleo, [{ slug: "SLACK_SEND_MESSAGE" }])).toMatch(refused("Slack"));
    expect(host.prompt("cleo-chat", "g", {}), "nor is it offered").not.toContain("Slack");
    host.scopes.set("app", "slack", "person");
    expect(await host.addRefusal(CLEO, ["slack"])).toBeNull();
    expect(host.prompt("cleo-chat", "g", {})).toContain("Slack");
    expect(await host.callRefusal(cleo, [{ slug: "SLACK_SEND_MESSAGE" }])).toContain("Connect your Slack here");
  });

  it("lets a member connect again what is already theirs", async () => {
    const { host, rule } = ruled();
    rule.on = false;
    await host.cardRefusal(ada, ["gmail"]);
    rule.on = true;
    vi.spyOn(host.people, "appsAccess").mockImplementation((person) => (person === ADA ? ADA_ACCESS : null));
    expect(await host.addRefusal(ADA, ["gmail"])).toBeNull();
    expect(await host.addRefusal(CLEO, ["gmail"])).not.toBeNull();
    expect(await host.addRefusal(ADA, ["slack"]), "an account with one app is no way to another").not.toBeNull();
  });

  it("counts an app an admin connects in Settings as brought by an admin, also after a member's ask", async () => {
    const { host, rule } = ruled();
    expect(await host.settingsScope("figma")).toBe("person");
    expect(await host.addRefusal(ADA, ["figma"])).toBeNull();
    rule.on = false;
    await host.cardRefusal(ada, ["slack"]);
    rule.on = true;
    expect(await host.settingsScope("slack")).toBe("person");
    expect(await host.addRefusal(CLEO, ["slack"])).toBeNull();
  });

  it("remembers what was only asked for, and takes an older file's apps as chosen", () => {
    const { host, dataDir } = ruled();
    host.scopes.claimNew("app", "slack");
    const file = join(dataDir, "team-connection-scopes.json");
    expect(new ConnectionScopes(file).chosen("slack")).toBe(false);
    writeFileSync(file, JSON.stringify({ v: 1, apps: { slack: "person" }, mcp: {}, team: { apps: {}, mcp: {} } }));
    expect(new ConnectionScopes(file).chosen("slack")).toBe(true);
  });
});
