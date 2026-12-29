import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { DATA_DIR, type AppConfig } from "../config.ts";
import * as probeModule from "../mcp-probe.ts";
import { McpOAuthManager } from "../mcp-oauth.ts";
import { McpOAuthStore } from "../mcp-oauth-store.ts";
import { listMcpServers, type StoredMcpServer } from "../mcp-registry.ts";
import { GOOGLE_ACCOUNT_KEY, GOOGLE_ACCOUNT_URL, GOOGLE_SERVICES } from "../../shared/google-mcp.ts";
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

  it("Test does not start a server whose choice of bots stopped half-way while its key was being read", async () => {
    const probe = vi.spyOn(probeModule, "probeMcpServer").mockResolvedValue({ ok: true, tools: [] });
    const { cfg, config } = fixture({ keys: {
      warm: async () => { cfg.mcpServers = { keyed: { ...server, enabled: false, accessPending: true } as never }; },
      resolve: (_name: string, target: StoredMcpServer) => ({ ok: true, server: target }),
    } as never });
    cfg.mcpServers = { keyed: server as never };
    expect(await config.test("keyed", { signal: new AbortController().signal })).toMatchObject({ status: 409, code: "access_pending" });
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
    const ended = new Set<string>();
    const mcp = await startFakeHttpMcp({ acceptBearer: (header) => !options.refuseEveryToken && !ended.has(header ?? "") && oauth.isValid(header), wwwAuthenticate: oauth.challenge });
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
    /** A renewal under way brings its token just before the first refusal is reported. */
    const renewedMeanwhile = () => {
      const refuse = mcpOAuth.tokenRefused.bind(mcpOAuth);
      const brought = { bearer: "" };
      vi.spyOn(mcpOAuth, "tokenRefused").mockImplementationOnce(async (...refusal) => {
        const record = mcpOAuth.signInRecord("granola", mcp.url)!;
        const answer = await fetch(record.tokenEndpoint!, { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: record.tokens!.refresh!, client_id: record.clientId! }) });
        const fresh = await answer.json() as { access_token: string; refresh_token?: string };
        mcpOAuth.adopt("granola", mcp.url, { ...record, tokens: { ...record.tokens!, access: fresh.access_token, refresh: fresh.refresh_token ?? record.tokens!.refresh } }, () => true);
        brought.bearer = `Bearer ${fresh.access_token}`;
        return refuse(...refusal);
      });
      return brought;
    };
    return { oauth, mcp, mcpOAuth, test, close, ended, renewedMeanwhile };
  }

  it("refreshes the sign-in and passes when the refresh token still works", async () => {
    const { oauth, mcp, mcpOAuth, test, close } = await signedIn();
    try {
      expect(await test()).toMatchObject({ ok: true });
      expect(oauth.counts.refresh).toBe(1);
      expect(mcpOAuth.authState("granola", mcp.url)).toBe("signed-in");
    } finally { await close(); }
  });

  it("tries the token a renewal under way brought in meanwhile, instead of renewing once more", async () => {
    const { oauth, test, close, renewedMeanwhile } = await signedIn();
    try {
      renewedMeanwhile();
      expect(await test()).toMatchObject({ ok: true });
      expect(oauth.counts.refresh, "only the renewal that was under way").toBe(1);
    } finally { await close(); }
  });

  it("renews once more before it ends a sign-in whose token from a renewal under way is refused too", async () => {
    const { oauth, mcp, mcpOAuth, test, close, ended, renewedMeanwhile } = await signedIn();
    try {
      const brought = renewedMeanwhile();
      const withSignIn = mcpOAuth.accessToken.bind(mcpOAuth);
      vi.spyOn(mcpOAuth, "accessToken").mockImplementation(async (...server) => { ended.add(brought.bearer); return withSignIn(...server); });
      expect(await test()).toMatchObject({ ok: true });
      expect(oauth.counts.refresh).toBe(2);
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

describe("a Google sign-in a probe refused", () => {
  const gmail = GOOGLE_SERVICES.find((service) => service.id === "gmail")!;

  /** A Google sign-in for gmail whose access token is still good here: `sentAt` marks its refresh token as one that went
   * out then, so a forced renewal waits for an answer that may still arrive instead of asking again. */
  function googleSignIn(sentAt?: number) {
    const dir = mkdtempSync(join(tmpdir(), "mcp-config-google-refused-"));
    const file = join(dir, "mcp-oauth.json");
    const store = new McpOAuthStore(file);
    const tokens = { access: "ya29.kept", refresh: "1//refresh", expiresAt: Date.now() + 3_600_000, scope: gmail.scopes.join(" ") };
    const kept = { state: "signed-in" as const, clientId: "own-app.apps.googleusercontent.com", tokenEndpoint: "https://oauth2.googleapis.com/token", tokens };
    store.put("google-gmail", { ...kept, url: gmail.url });
    store.put(GOOGLE_ACCOUNT_KEY, { ...kept, url: GOOGLE_ACCOUNT_URL });
    if (sentAt !== undefined) store.markSpentRefresh(GOOGLE_ACCOUNT_KEY, tokens.refresh, sentAt);
    const mcpOAuth = new McpOAuthManager({ file });
    const { cfg, config } = fixture({ mcpOAuth });
    cfg.mcpServers = { [gmail.name]: { ...remote(gmail.url), enabled: true } };
    return { file, config, close: () => { mcpOAuth.dispose(); rmSync(dir, { recursive: true, force: true }); } };
  }

  it("does not say its app was not made for an agent when the bearer it sent was never renewed", async () => {
    const { file, config, close } = googleSignIn(Date.now());
    const probe = vi.spyOn(probeModule, "probeMcpServer").mockResolvedValue({ ok: false, auth: "required" } as never);
    try {
      const tested = await config.test("google-gmail", { signal: AbortSignal.timeout(10_000) });
      expect("body" in tested ? tested.body : null).toMatchObject({ ok: false, auth: "required" });
      expect(probe, "the refused bearer is the one already held: no renewal was sent").toHaveBeenCalledOnce();
      expect(new McpOAuthStore(file).get(GOOGLE_ACCOUNT_KEY, GOOGLE_ACCOUNT_URL)?.refused).toBeUndefined();
    } finally { probe.mockRestore(); await close(); }
  });
});

describe("how many MCP servers fit", () => {
  const own = (bot: string): StoredMcpServer => ({ command: "linear-mcp", args: [], env: {}, enabled: false, bot }) as StoredMcpServer;
  const fill = (cfg: { mcpServers?: Record<string, unknown> }, count: number, make: (i: number) => StoredMcpServer, prefix: string) => {
    const next = { ...cfg.mcpServers };
    for (let i = 0; i < count; i++) next[`${prefix}${i}`] = make(i);
    cfg.mcpServers = next as never;
  };

  it("lets one bot use more than 20 servers, its own and the shared ones, while other bots still add theirs", () => {
    const { cfg, config } = fixture();
    fill(cfg, 15, () => remote(), "shared");
    fill(cfg, 30, () => own("bot-a"), "a");
    expect(config.add("a30", own("bot-a"))).toMatchObject({ status: 201 });
    expect(config.add("shared-more", remote())).toMatchObject({ status: 201 });
    expect(config.add("b0", own("bot-b"))).toMatchObject({ status: 201 });
  });

  it("holds at most 100 servers in all, shared or one bot's own", () => {
    const { cfg, config } = fixture();
    fill(cfg, 60, () => remote(), "s");
    fill(cfg, 40, () => own("bot-a"), "a");
    expect(config.add("one-more", own("bot-new"))).toEqual({ status: 400, error: "You can add at most 100 MCP servers in all." });
    expect(config.add("shared-more", remote())).toEqual({ status: 400, error: "You can add at most 100 MCP servers in all." });
  });

  it("an edit that moves a server to another bot still saves when the install is full", () => {
    const { cfg, config } = fixture();
    fill(cfg, 99, () => own("bot-a"), "a");
    fill(cfg, 1, () => own("bot-b"), "b");
    expect(config.replace("b0", own("bot-a"))).toMatchObject({ status: 200 });
    expect(config.replace("a1", { ...own("bot-a"), args: ["--readonly"] } as StoredMcpServer)).toMatchObject({ status: 200 });
  });

  it("an import counts each pasted server against the 100 in all", async () => {
    const { cfg, config } = fixture();
    fill(cfg, 75, () => own("bot-a"), "a");
    const servers = Object.fromEntries(Array.from({ length: 26 }, (_, i) => [`p${i}`, remote()]));
    expect(await config.addMany(async () => ({ servers }))).toEqual({ status: 400, error: "You can add at most 100 MCP servers in all." });
    const many = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`p${i}`, remote()]));
    expect(await config.addMany(async () => ({ servers: many }))).toMatchObject({ status: 201 });
  });
});
