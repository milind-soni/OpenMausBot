import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { DATA_DIR, type AppConfig } from "../config.ts";
import * as probeModule from "../mcp-probe.ts";
import { McpOAuthManager } from "../mcp-oauth.ts";
import { listMcpServers, type StoredMcpServer } from "../mcp-registry.ts";
import { startFakeHttpMcp } from "../testing/fake-http-mcp-server.ts";
import { startFakeOAuth } from "../testing/fake-oauth-server.ts";
import { createMcpConfig } from "./mcp-config.ts";
import type { TeamConnectionsHost } from "./team-connections-host.ts";

const remote = (url = "https://data.example.com/mcp"): StoredMcpServer => ({ type: "http", url, headers: {}, enabled: false }) as StoredMcpServer;

function fixture(options: { refuse?: (name: string) => string | undefined; personal?: string[]; keys?: Parameters<typeof createMcpConfig>[0]["keys"]; mcpOAuth?: McpOAuthManager } = {}) {
  const cfg: Pick<AppConfig, "mcpServers" | "postiz"> = { mcpServers: {} };
  const mcpOAuth = options.mcpOAuth ?? new McpOAuthManager({ file: join(DATA_DIR, "mcp-config-oauth.json") });
  const forget = vi.spyOn(mcpOAuth, "forget");
  const changed = vi.fn();
  let busy = false;
  const config = createMcpConfig({
    cfg,
    sessions: { isLive: () => true },
    mcpOAuth,
    teamConnections: { personMcp: () => options.personal ?? [], people: {} as TeamConnectionsHost["people"] },
    cloudHome: null,
    fallbackPublicUrl: null,
    mcpConfigBusy: { get: () => busy, set: (value) => { busy = value; } },
    mcpServerResponse: () => ({ servers: listMcpServers(cfg.mcpServers) }),
    mcpPolicyRefusal: (name) => options.refuse?.(name),
    persistMcpServers: (next) => { cfg.mcpServers = next; },
    savedCustomDomain: () => null,
    changed,
    ...(options.keys ? { keys: options.keys } : {}),
  });
  return { cfg, config, changed, forget, setBusy: (value: boolean) => { busy = value; } };
}

describe("an MCP server's key kept in the Vault", () => {
  const server = { command: "npx", args: ["x"], env: { KEY: "vault:88888888-8888-4888-8888-888888888888" }, enabled: true };
  const off = { ok: false as const, reason: "removed" as const, why: "its key is no longer in the Vault." };

  it("Test reads it when it runs, and without it answers like a missing key instead of starting the server", async () => {
    const warm = vi.fn(async () => {});
    const resolve = vi.fn((_name: string, target: StoredMcpServer) => ({ ok: true as const, server: { ...target, env: { KEY: "sk_fake-tested" } } }));
    const { cfg, config } = fixture({ keys: { warm, resolve } as never });
    cfg.mcpServers = { keyed: server as never };
    const probe = vi.spyOn(probeModule, "probeMcpServer").mockResolvedValue({ ok: true, tools: [] });
    expect(await config.test("keyed", { signal: new AbortController().signal, asBot: { id: "b", cwd: "/" } })).toMatchObject({ status: 200, body: { ok: true } });
    expect(warm).toHaveBeenCalledOnce();
    expect(resolve).toHaveBeenCalledWith("keyed", expect.anything(), "b");
    expect((probe.mock.calls[0]![0] as { env: Record<string, string> }).env.KEY).toBe("sk_fake-tested");
    resolve.mockReturnValueOnce(off as never);
    probe.mockClear();
    expect(await config.test("keyed", { signal: new AbortController().signal })).toEqual({ status: 200, body: { ok: false, reason: "keys", error: "its key is no longer in the Vault." } });
    expect(probe).not.toHaveBeenCalled();
    probe.mockRestore();
  });

  it("a server added or replaced by a move is given its items before it is saved, and removing it forgets them", () => {
    const grant = vi.fn();
    const forgetServer = vi.fn();
    const { cfg, config } = fixture({ keys: { grant, forgetServer } as never });
    expect("body" in config.add("keyed", server as never, ["88888888-8888-4888-8888-888888888888"])).toBe(true);
    expect(grant).toHaveBeenCalledWith("keyed", ["88888888-8888-4888-8888-888888888888"]);
    expect(cfg.mcpServers).toHaveProperty("keyed");
    grant.mockClear();
    expect("body" in config.replace("keyed", server as never, ["99999999-9999-4999-8999-999999999999"])).toBe(true);
    expect(grant).toHaveBeenCalledWith("keyed", ["99999999-9999-4999-8999-999999999999"]);
    expect("body" in config.remove("keyed")).toBe(true);
    expect(forgetServer).toHaveBeenCalledWith("keyed");
  });
});

describe("shared MCP config", () => {
  it("keeps personal header and test sign-in refusals coded without changing English or status", async () => {
    const { cfg, config } = fixture({ personal: ["personal"] });
    const entry = { ...remote(), headers: { Authorization: "Bearer fixture-secret" } } as StoredMcpServer;
    const refusal = { status: 400, error: "Personal MCP header values cannot be saved in shared configuration. Save your key in your personal connection.", errorKey: "serverError.mcp.personalHeadersShared" };
    expect(config.add("personal", entry)).toEqual(refusal);
    cfg.mcpServers = { personal: remote() as never };
    expect(config.replace("personal", entry)).toEqual(refusal);
    cfg.mcpServers = {};
    expect(await config.addMany(async () => ({ servers: { personal: entry } }))).toEqual(refusal);
    cfg.mcpServers = { personal: { ...remote(), headers: { Authorization: "" } } as never };
    expect(await config.test("personal", { signal: new AbortController().signal })).toEqual({ status: 403, error: "Sign in to the team to test your own connection.", errorKey: "serverError.mcp.testSignInFirst" });
  });

  it("enabling a server the policy refuses returns 403 managed_policy and leaves it off", () => {
    const { cfg, config } = fixture({ refuse: (name) => name === "blocked" ? "Your admin hasn't approved this server." : undefined });
    cfg.mcpServers = { blocked: remote() as never };
    expect(config.setEnabled("blocked", true)).toEqual({ status: 403, error: "Your admin hasn't approved this server.", code: "managed_policy" });
    expect(cfg.mcpServers.blocked).toMatchObject({ enabled: false });
  });

  it("every successful add, replace, setEnabled and remove calls changed() once", async () => {
    const { config, changed } = fixture();
    const steps = [
      () => config.add("warehouse", remote()),
      () => config.replace("warehouse", remote("https://other.example.com/mcp")),
      () => config.setEnabled("warehouse", true),
      () => config.setApps("warehouse", false),
      () => config.addMany(async () => ({ servers: { nightwatch: remote("https://nightwatch.example.com/mcp") } })),
      () => config.remove("warehouse"),
    ];
    for (const [index, step] of steps.entries()) {
      changed.mockClear();
      expect((await step()).status, `step ${index}`).toBeLessThan(300);
      expect(changed, `step ${index}`).toHaveBeenCalledTimes(1);
    }
    changed.mockClear();
    expect(config.remove("warehouse").status).toBe(404);
    expect(changed).not.toHaveBeenCalled();
  });

  it("an import holds the flag while its body is read, so another writer is refused until it ends", async () => {
    const { config, cfg } = fixture();
    let finish!: () => void;
    const body = new Promise<void>((resolve) => { finish = resolve; });
    const importing = config.addMany(async () => { await body; return { servers: { nightwatch: remote("https://nightwatch.example.com/mcp") } }; });
    expect(config.add("warehouse", remote())).toEqual({ status: 409, error: "MCP servers are already being updated." });
    expect(await config.addMany(async () => ({ servers: {} }))).toEqual({ status: 409, error: "MCP servers are already being updated." });
    finish();
    expect((await importing).status).toBe(201);
    expect(Object.keys(cfg.mcpServers ?? {})).toEqual(["nightwatch"]);
    expect(config.add("warehouse", remote()).status).toBe(201);
  });

  it("an import that fails while reading its body lets the next writer in", async () => {
    const { config } = fixture();
    await expect(config.addMany(async () => { throw new Error("body too large"); })).rejects.toThrow("body too large");
    expect(config.add("warehouse", remote()).status).toBe(201);
  });

  it("bringing in several servers is all or none and keeps the taken-name and policy refusals", async () => {
    const { cfg, config, changed } = fixture({ refuse: (name) => name === "blocked" ? "Not allowed here." : undefined });
    config.add("warehouse", remote());
    changed.mockClear();
    expect((await config.addMany(async () => ({ servers: { warehouse: remote(), fresh: remote("https://f.example.com/mcp") } }))).status).toBe(409);
    expect(await config.addMany(async () => ({ servers: { fresh: remote("https://f.example.com/mcp"), blocked: remote("https://b.example.com/mcp") } }))).toMatchObject({ status: 403, code: "managed_policy" });
    expect(Object.keys(cfg.mcpServers ?? {})).toEqual(["warehouse"]);
    expect(changed).not.toHaveBeenCalled();
  });

  it("tests as a bot when asked to, so a command server runs in that bot's folder", async () => {
    const { cfg, config } = fixture();
    cfg.mcpServers = { notes: { command: "definitely-not-a-real-program-xyz", args: [], env: {}, enabled: true } as never };
    const probe = vi.spyOn(probeModule, "probeMcpServer").mockResolvedValue({ ok: true, tools: [] });
    await config.test("notes", { signal: new AbortController().signal, asBot: { id: "bot-1", cwd: "/tmp/bot-1" } });
    expect(probe.mock.calls[0]?.[3]).toMatchObject({ asBot: { id: "bot-1", cwd: "/tmp/bot-1" } });
    probe.mockRestore();
  });

  it("says which server it could not find", async () => {
    const { config } = fixture();
    const missing = { status: 404, error: 'MCP server "mail" not found. It may have been removed: check Apps → MCP servers.' };
    expect(config.remove("mail")).toEqual(missing);
    await expect(config.test("mail", { signal: new AbortController().signal })).resolves.toEqual(missing);
  });

  it("a write while busy returns 409 \"MCP servers are already being updated.\"", () => {
    const { config, changed, setBusy } = fixture();
    setBusy(true);
    expect(config.add("warehouse", remote())).toEqual({ status: 409, error: "MCP servers are already being updated." });
    expect(changed).not.toHaveBeenCalled();
  });

  it("replace to a new url forgets the sign-in", () => {
    const { config, forget } = fixture();
    config.add("warehouse", remote());
    config.replace("warehouse", remote());
    expect(forget).not.toHaveBeenCalled();
    config.replace("warehouse", remote("https://elsewhere.example.com/mcp"));
    expect(forget).toHaveBeenCalledWith("warehouse");
  });
});

describe("Test of a signed-in MCP server that refuses the access token it was sent", () => {
  async function signedIn(options: { rejectRefresh?: boolean; refuseEveryToken?: boolean } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "mcp-config-refused-"));
    const oauth = await startFakeOAuth({ rejectRefresh: options.rejectRefresh });
    const mcp = await startFakeHttpMcp({ acceptBearer: (header) => !options.refuseEveryToken && oauth.isValid(header), wwwAuthenticate: oauth.challenge });
    const mcpOAuth = new McpOAuthManager({ file: join(dir, "mcp-oauth.json") });
    const started = await mcpOAuth.start("granola", mcp.url);
    await fetch(started.authorizationUrl!, { redirect: "follow" });
    await vi.waitFor(() => expect(mcpOAuth.authState("granola", mcp.url)).toBe("signed-in"));
    const record = mcpOAuth.signInRecord("granola", mcp.url)!;
    await fetch(`${oauth.issuer}/revoke`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: record.tokens!.access, client_id: record.clientId! }) });
    expect(oauth.isValid(`Bearer ${record.tokens!.access}`)).toBe(false);
    const { cfg, config } = fixture({ mcpOAuth });
    cfg.mcpServers = { granola: { ...remote(mcp.url), enabled: true } };
    const test = async () => {
      const result = await config.test("granola", { signal: AbortSignal.timeout(10_000), person: () => null });
      return "body" in result ? result.body as { ok: boolean; auth?: string } : null;
    };
    const close = async () => { mcpOAuth.dispose(); await mcp.close(); await oauth.close(); rmSync(dir, { recursive: true, force: true }); };
    return { oauth, mcp, mcpOAuth, test, close };
  }

  it("refreshes the sign-in and passes when the refresh token still works", async () => {
    const { oauth, mcp, mcpOAuth, test, close } = await signedIn();
    try {
      expect(await test()).toMatchObject({ ok: true });
      expect(oauth.counts.refresh).toBe(1);
      expect(mcpOAuth.authState("granola", mcp.url)).toBe("signed-in");
    } finally { await close(); }
  });

  it("keeps the sign-in another Test renewed while this one was refused", async () => {
    const { oauth, mcp, mcpOAuth, test, close } = await signedIn();
    try {
      const results = await Promise.all([test(), test()]);
      expect(results.some((result) => result?.ok)).toBe(true);
      expect(oauth.counts.refresh).toBe(1);
      expect(mcpOAuth.authState("granola", mcp.url)).toBe("signed-in");
    } finally { await close(); }
  });

  it("ends the sign-in when the refresh is refused", async () => {
    const { oauth, mcp, mcpOAuth, test, close } = await signedIn({ rejectRefresh: true });
    try {
      expect(await test()).toMatchObject({ ok: false, auth: "required" });
      expect(oauth.counts.refresh).toBe(1);
      expect(mcpOAuth.authState("granola", mcp.url)).toBe("needs-sign-in");
    } finally { await close(); }
  });

  it("ends the sign-in when the server refuses the renewed token too", async () => {
    const { oauth, mcp, mcpOAuth, test, close } = await signedIn({ refuseEveryToken: true });
    try {
      expect(await test()).toMatchObject({ ok: false, auth: "required" });
      expect(oauth.counts.refresh).toBe(1);
      expect(mcpOAuth.authState("granola", mcp.url)).toBe("needs-sign-in");
    } finally { await close(); }
  });
});

describe("how many MCP servers fit", () => {
  const own = (bot: string): StoredMcpServer => ({ command: "linear-mcp", args: [], env: {}, enabled: false, bot }) as StoredMcpServer;
  const fill = (cfg: { mcpServers?: Record<string, unknown> }, count: number, make: (i: number) => StoredMcpServer, prefix: string) => {
    const next = { ...cfg.mcpServers };
    for (let i = 0; i < count; i++) next[`${prefix}${i}`] = make(i);
    cfg.mcpServers = next as never;
  };

  it("lets each bot have its own servers up to 20 with the shared ones, while other bots can still add theirs", () => {
    const { cfg, config } = fixture();
    fill(cfg, 2, () => remote(), "shared");
    fill(cfg, 18, () => own("bot-a"), "a");
    expect(config.add("a18", own("bot-a"))).toEqual({ status: 400, error: "A bot can use at most 20 MCP servers: the shared ones plus its own." });
    expect(config.add("b0", own("bot-b"))).toMatchObject({ status: 201 });
    fill(cfg, 17, () => own("bot-b"), "b-more");
    expect(Object.keys(cfg.mcpServers ?? {})).toHaveLength(38);
    expect(config.add("c0", own("bot-c"))).toMatchObject({ status: 201 });
  });

  it("refuses a shared server that would take any bot past 20, and keeps the old words when no bot has its own", () => {
    const { cfg, config } = fixture();
    fill(cfg, 20, () => remote(), "s");
    expect(config.add("extra", remote())).toEqual({ status: 400, error: "You can add at most 20 MCP servers." });
    cfg.mcpServers = {};
    fill(cfg, 1, () => remote(), "s");
    fill(cfg, 19, () => own("bot-a"), "a");
    expect(config.add("extra", remote())).toEqual({ status: 400, error: "A bot can use at most 20 MCP servers: the shared ones plus its own." });
  });

  it("holds at most 100 servers in all", () => {
    const { cfg, config } = fixture();
    for (let bot = 0; bot < 5; bot++) fill(cfg, 20, () => own(`bot-${bot}`), `b${bot}-`);
    expect(config.add("one-more", own("bot-new"))).toEqual({ status: 400, error: "You can add at most 100 MCP servers in all." });
  });

  it("an edit that gives a server to a bot counts it against that bot's limit, and other edits still save", () => {
    const { cfg, config } = fixture();
    fill(cfg, 20, () => own("bot-a"), "a");
    fill(cfg, 1, () => own("bot-b"), "b");
    expect(config.replace("b0", own("bot-a"))).toEqual({ status: 400, error: "A bot can use at most 20 MCP servers: the shared ones plus its own." });
    expect(config.replace("a0", own("bot-b"))).toMatchObject({ status: 200 });
    expect(config.replace("a1", { ...own("bot-a"), args: ["--readonly"] } as StoredMcpServer)).toMatchObject({ status: 200 });
  });

  it("an import counts each pasted server against the same limits", async () => {
    const { cfg, config } = fixture();
    fill(cfg, 15, () => own("bot-a"), "a");
    const servers = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`p${i}`, remote()]));
    expect(await config.addMany(async () => ({ servers }))).toEqual({ status: 400, error: "A bot can use at most 20 MCP servers: the shared ones plus its own." });
    const five = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`p${i}`, remote()]));
    expect(await config.addMany(async () => ({ servers: five }))).toMatchObject({ status: 201 });
  });
});
