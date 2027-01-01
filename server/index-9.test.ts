// Part 9 of the server's HTTP API suite; the fixture (one server per file) is server/testing/index-fixture.ts.
import { request } from "node:http";
import { connect, type Socket } from "node:net";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { startFakeHttpMcp } from "./testing/fake-http-mcp-server.ts";
import { startFakeOAuth } from "./testing/fake-oauth-server.ts";
import { withFreeSignInPort } from "./testing/ports.ts";
import { BASE, FAKE_MCP_SERVER, PORT, api, boatPromptBodies, boatRouteCalls, boatSlowRequestCount, drainSharedServer, fakeClaudeDump, fx, home, managedBoatCreatedIds, managedBoatNameForFixture, managedBoatRejectedTokens, mintTestCapability, protectedResourceOf, readJsonFileWhenReady, serverListing, signInThroughBrowser, useIndexServer } from "./testing/index-fixture.ts";
useIndexServer();

describe("harness HTTP API", () => {
  afterEach(drainSharedServer);

  it.each([false, true])("replaces a rejected Boat key without losing remembered computers (provisioned=%s)", async (provisioned) => {
    let botId = "";
    try {
      fx.managedBoatRows = [];
      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      if (provisioned) {
        await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud", cloudBackend: "box" });
        fx.managedBoatCreateMode = "success";
        fx.managedBoatCreateId = "bx_hjkmnpqr";
        fx.managedBoatCreateName = managedBoatNameForFixture(bot.id);
        expect((await api("POST", `/api/bots/${bot.id}/computer/provision`, {})).status).toBe(200);
      }
      managedBoatRejectedTokens.add("Bearer box_route");
      if (provisioned) {
        expect((await api("PUT", "/api/config", { box: { token: "box_good" } })).status).toBe(409);
      }
      managedBoatRejectedTokens.add("Bearer box_route_rotated");
      expect((await api("PUT", "/api/config", { box: { token: "box_route_rotated" } })).status).toBe(400);
      managedBoatRejectedTokens.delete("Bearer box_route_rotated");
      const rotated = await api("PUT", "/api/config", { box: { token: "box_route_rotated" } });
      expect(rotated.status).toBe(200);
      expect(rotated.body.box).toEqual({ configured: true, last4: "ated" });
      if (provisioned) {
        const journal = readFileSync(join(home, ".openmausbot", "box-create-requests.json"), "utf8");
        expect(journal).toContain(fx.managedBoatCreateId);
      }
    } finally {
      managedBoatRejectedTokens.clear();
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      fx.managedBoatCreateMode = "refuse";
      fx.managedBoatCreateId = "bx_cdefghjk";
      fx.managedBoatCreateName = "";
      fx.managedBoatRows = [];
      managedBoatCreatedIds.clear();
      await api("PUT", "/api/config", { box: { token: "" } }).catch(() => undefined);
    }
  });

  it("retires a journaled Boat proven gone before clearing and later restoring credentials", async () => {
    let botId = "";
    try {
      fx.managedBoatRows = [];
      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud", cloudBackend: "box" })).status).toBe(200);
      fx.managedBoatCreateMode = "success";
      fx.managedBoatCreateId = "bx_hjkmnpqr";
      fx.managedBoatCreateName = managedBoatNameForFixture(bot.id);
      expect((await api("POST", `/api/bots/${bot.id}/computer/provision`, {})).status).toBe(200);

      // The person removed it in boat.dev: LIST and direct GET both prove absence while the credential is active.
      fx.managedBoatRows = [];
      managedBoatCreatedIds.delete(fx.managedBoatCreateId);
      expect((await api("PUT", "/api/config", { box: { token: "" } })).status).toBe(200);
      const journal = JSON.parse(readFileSync(join(home, ".openmausbot", "box-create-requests.json"), "utf8"));
      expect(journal.requests.some((entry: { botId?: string }) => entry.botId === bot.id)).toBe(false);

      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      expect((await api("DELETE", `/api/bots/${bot.id}`)).status).toBe(200);
      botId = "";
    } finally {
      fx.managedBoatCreateMode = "refuse";
      fx.managedBoatCreateId = "bx_cdefghjk";
      fx.managedBoatCreateName = "";
      fx.managedBoatRows = [];
      managedBoatCreatedIds.clear();
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await api("PUT", "/api/config", { box: { token: "" } }).catch(() => undefined);
      boatRouteCalls.length = 0;
    }
  });

  it("pins where a conversation works from the composer, validates the place, and lets it follow the bot again", async () => {
    const created = await api("POST", "/api/bots", {
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    });
    expect(created.status).toBe(201);
    const bot = created.body.bot;
    const pinned = await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { surface: "browser" });
    expect(pinned.status).toBe(200);
    expect(pinned.body.task.surface).toBe("browser");
    const listed = (await api("GET", "/api/bots?messages=0")).body.bots.find((candidate: { id: string }) => candidate.id === bot.id);
    expect(listed.tasks.find((task: { threadId: string }) => task.threadId === bot.threadId).surface).toBe("browser");
    for (const surface of ["box", "desktop", 42, true]) {
      const rejected = await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { surface });
      expect(rejected.status, String(surface)).toBe(400);
      expect(rejected.body.error).toMatch(/surface must be cloud, vm, local, browser, or null/);
    }
    const cleared = await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { surface: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.task.surface).toBeUndefined();
  });

  it("dispatches the conversation's pinned computer on the bot's own engine, and previews that same surface", async () => {
    const bot = (await api("POST", "/api/bots", {
      name: "Surface routing fixture", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
    })).body.bot;
    const idle = () => expect.poll(async () =>
      (await api("GET", "/api/bots?messages=0")).body.bots.find((b: { id: string }) => b.id === bot.id)?.busy,
    { timeout: 10_000 }).toBe(false);
    try {
      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      await api("PATCH", `/api/bots/${bot.id}`, { browser: false, computer: null, cloudBackend: "box" });
      fx.managedBoatRows = [{ id: "bx_3456789a", name: managedBoatNameForFixture(bot.id), state: "idle" }];
      boatRouteCalls.length = 0;
      boatPromptBodies.length = 0;
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "Describe your available computer tools" })).status).toBe(202);
      type Dump = { argv: string[]; mcpConfig: { mcpServers: Record<string, { args?: string[] }> }; systemPrompt: string };
      const local = await readJsonFileWhenReady<Dump>(fakeClaudeDump);
      expect(local.mcpConfig.mcpServers.computer).toBeUndefined();
      expect(boatPromptBodies).toHaveLength(0);
      expect(boatRouteCalls).toEqual([]);
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle();

      // The fixture has no ready Local VM: fail there, never click the host or Box.
      await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud" });
      await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { surface: "vm" });
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "Open Chrome on the Local VM" })).status).toBe(202);
      await idle();
      expect(existsSync(fakeClaudeDump)).toBe(false);
      expect(boatPromptBodies).toHaveLength(0);
      const saved = (await api("GET", "/api/bots?messages=0")).body.bots.find((b: { id: string }) => b.id === bot.id);
      expect(saved.tasks.find((task: { threadId: string }) => task.threadId === bot.threadId).surface).toBe("vm");
      expect((await api("GET", `/api/bots/${bot.id}/computer?threadId=${bot.threadId}`)).body.surface).toBe("vm");
      expect((await api("POST", `/api/bots/${bot.id}/computer/join?threadId=${bot.threadId}`, {})).status).toBe(409);

      await api("PATCH", `/api/bots/${bot.id}`, { computer: "vm" });
      await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { surface: "cloud" });
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "Open Chrome on the cloud VM" })).status).toBe(202);
      const pinnedCloud = await readJsonFileWhenReady<Dump>(fakeClaudeDump, 10_000);
      expect(pinnedCloud.argv[pinnedCloud.argv.indexOf("--model") + 1]).toBe("claude-sonnet-5");
      expect(pinnedCloud.mcpConfig.mcpServers.computer?.args).toEqual([expect.stringMatching(/harness-mcp-proxy\.(?:ts|js)$/), "computer"]);
      expect(pinnedCloud.systemPrompt).toContain("assigned cloud computer");
      expect(boatPromptBodies).toHaveLength(0);
      expect((await api("GET", `/api/bots/${bot.id}/computer?threadId=${bot.threadId}`)).body.surface).toBe("cloud");
      const joined = await api("POST", `/api/bots/${bot.id}/computer/join?threadId=${bot.threadId}`, {});
      expect(joined).toMatchObject({ status: 200, body: { joinUrl: "https://desktop.invalid/bx_3456789a" } });
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}); await idle();
      const before = boatRouteCalls.length;
      expect((await api("POST", `/api/bots/${bot.id}/computer/provision?threadId=${bot.threadId}`, {})).status).toBe(409);
      expect((await api("GET", `/api/bots/${bot.id}/computer?threadId=not-owned`)).status).toBe(404);
      expect(boatRouteCalls).toHaveLength(before);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => {});
      await idle();
      fx.managedBoatRows = [];
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => {});
      await api("PUT", "/api/config", { box: { token: "" } }).catch(() => {});
      rmSync(fakeClaudeDump, { force: true });
      boatPromptBodies.length = 0;
    }
  }, 45_000);

  it("excludes new Boat turns, lifecycle actions, and bot deletion while a token change validates", async () => {
    let botId = "";
    // The check stays open until every refusal below is seen: a save that reloads no engine is over in moments.
    let release = () => {};
    fx.boatSlowHold = new Promise<void>((resolve) => { release = resolve; });
    try {
      expect((await api("PUT", "/api/config", { box: { token: "" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud", cloudBackend: "box" })).status).toBe(200);

      const beforeSlow = boatSlowRequestCount;
      const changing = api("PUT", "/api/config", { box: { token: "box_slow" } });
      await expect.poll(() => boatSlowRequestCount).toBeGreaterThan(beforeSlow);
      const lifecycle = await api("POST", `/api/bots/${bot.id}/computer/provision`, {});
      expect(lifecycle.status).toBe(409);
      expect(lifecycle.body.error).toMatch(/Boat account settings are being updated/i);
      const turn = await api("POST", `/api/bots/${bot.id}/messages`, { text: "do not cross the account change" });
      expect(turn.status).toBe(409);
      expect(turn.body.error).toMatch(/Boat account settings are being updated/i);
      expect((await api("DELETE", `/api/bots/${bot.id}`)).status).toBe(409);
      release();
      expect((await changing).status).toBe(200);

      expect((await api("DELETE", `/api/bots/${bot.id}`)).status).toBe(200);
      botId = "";
    } finally {
      release();
      fx.boatSlowHold = null;
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await api("PUT", "/api/config", { box: { token: "" } }).catch(() => undefined);
    }
  });

  it("rejects a Boat token change while create and rename own the lifecycle lane", async () => {
    let botId = "";
    try {
      fx.managedBoatRows = [];
      expect((await api("PUT", "/api/config", { box: { token: "box_route" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud", cloudBackend: "box" })).status).toBe(200);
      fx.managedBoatCreateMode = "success";
      fx.managedBoatCreateId = "bx_fghjkmnp";
      fx.managedBoatCreateName = managedBoatNameForFixture(bot.id);
      fx.managedBoatRenameDelayMs = 1_000;
      boatRouteCalls.length = 0;

      const provisioning = api("POST", `/api/bots/${bot.id}/computer/provision`, {});
      await expect.poll(() => boatRouteCalls.some(
        (call) => call.method === "PATCH" && call.path === `/sandboxes/${fx.managedBoatCreateId}`,
      )).toBe(true);
      const racedChange = await api("PUT", "/api/config", { box: { token: "box_good" } });
      expect(racedChange.status).toBe(409);
      expect(racedChange.body.error).toMatch(/cloud computer actions/i);
      expect((await provisioning).status).toBe(200);
      fx.managedBoatRenameDelayMs = 0;

      expect((await api("POST", `/api/computers/boxes/${fx.managedBoatCreateId}/delete`, {
        confirmName: fx.managedBoatCreateName,
      })).status).toBe(202);
      expect((await api("DELETE", `/api/bots/${bot.id}`)).status).toBe(200);
      botId = "";
    } finally {
      fx.managedBoatRenameDelayMs = 0;
      fx.managedBoatCreateMode = "refuse";
      fx.managedBoatCreateId = "bx_cdefghjk";
      fx.managedBoatCreateName = "";
      fx.managedBoatRows = [];
      managedBoatCreatedIds.clear();
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await api("PUT", "/api/config", { box: { token: "" } }).catch(() => undefined);
      boatRouteCalls.length = 0;
    }
  });

  it("manages and probes custom MCP servers without returning secret values", async () => {
    const secret = "mcp-secret-that-must-never-render";
    const created = await api("POST", "/api/mcp/servers", {
      name: "fixture",
      command: process.execPath,
      args: ["--experimental-strip-types", FAKE_MCP_SERVER],
      env: { FIXTURE_TOKEN: secret, REMOVE_ME: "old" },
    });
    expect(created.status).toBe(201);
    expect(created.body.servers).toEqual([expect.objectContaining({
      name: "fixture",
      enabled: false,
      envKeys: ["FIXTURE_TOKEN", "REMOVE_ME"],
    })]);
    expect(JSON.stringify(created.body)).not.toContain(secret);

    const tested = await api("POST", "/api/mcp/servers/fixture/test");
    expect(tested).toEqual({
      status: 200,
      body: { ok: true, tools: [{ name: "read_notes", description: "Read saved notes" }] },
    });

    const updated = await api("PUT", "/api/mcp/servers/fixture", {
      command: process.execPath,
      args: ["--experimental-strip-types", FAKE_MCP_SERVER],
      env: { FIXTURE_TOKEN: true, NEXT: "fresh" },
      enabled: false,
    });
    expect(updated.status).toBe(200);
    expect(updated.body.servers[0].envKeys).toEqual(["FIXTURE_TOKEN", "NEXT"]);
    expect(JSON.stringify(updated.body)).not.toContain(secret);

    const enabled = await api("PATCH", "/api/mcp/servers/fixture", { enabled: true });
    expect(enabled.body.servers[0].enabled).toBe(true);
    const disk = JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8"));
    expect(disk.mcpServers.fixture.env).toEqual({ FIXTURE_TOKEN: secret, NEXT: "fresh" });

    const reserved = await api("POST", "/api/mcp/servers", { name: "computer", command: "evil" });
    expect(reserved.status).toBe(400);

    const removed = await api("DELETE", "/api/mcp/servers/fixture");
    expect(removed).toEqual({ status: 200, body: { servers: [] } });
    const after = await api("GET", "/api/mcp/servers");
    expect(after).toEqual({ status: 200, body: { servers: [] } });
  });

  it("lets a bot below Full access file a command server or a URL on the person's network only as a disabled row", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "ask" })).status).toBe(200);
    const token = await mintTestCapability(BASE, bot.id, bot.threadId);
    const secret = "bot-filed-secret-that-must-never-render";
    const headerSecret = "bot-header-secret-that-must-never-render";
    const oauthSecret = "bot-oauth-secret-that-must-never-render";
    const configFile = join(home, ".openmausbot", "config.json");
    const fileServer = (body: unknown) => fetch(`${BASE}/api/internal/mcp-servers`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "add", ...(body as object) }),
    });
    try {
      const filed = await fileServer({ name: "botnotes", command: "npx", args: ["-y", "notes-mcp"], env: { NOTES_TOKEN: secret } });
      const filedBody = await filed.json() as { text: string };
      expect(filed.status).toBe(201);
      expect(filedBody.text).toMatch(/^Saved MCP server botnotes switched off\./);
      expect(JSON.stringify(filedBody)).not.toContain(secret);
      const disk = JSON.parse(readFileSync(configFile, "utf8"));
      expect(disk.mcpServers.botnotes).toEqual({
        command: "npx", args: ["-y", "notes-mcp"], env: { NOTES_TOKEN: secret }, enabled: false,
      });

      const switched = await fileServer({ name: "botother", command: "npx", enabled: true });
      expect(switched.status).toBe(201);
      expect(JSON.parse(readFileSync(configFile, "utf8")).mcpServers.botother).toMatchObject({ command: "npx", enabled: false });
      expect(JSON.parse(readFileSync(configFile, "utf8")).mcpServers.botnotes.env.NOTES_TOKEN).toBe(secret);

      const again = await fileServer({ name: "botnotes", command: "other-command" });
      expect(again.status).toBe(409);
      expect(JSON.parse(readFileSync(configFile, "utf8")).mcpServers.botnotes.command).toBe("npx");

      const remote = await fileServer({
        name: "botdocs",
        url: "https://docs.internal/mcp",
        type: "sse",
        headers: { Authorization: headerSecret },
        oauth: { clientId: "corp-app", clientSecret: oauthSecret },
      });
      const remoteBody = await remote.json() as { text: string };
      expect(remote.status).toBe(201);
      expect(remoteBody.text).toMatch(/^Saved MCP server botdocs switched off\./);
      const remoteText = JSON.stringify(remoteBody);
      expect(remoteText).not.toContain(headerSecret);
      expect(remoteText).not.toContain(oauthSecret);
      const savedRemote = JSON.parse(readFileSync(configFile, "utf8")).mcpServers.botdocs;
      expect(savedRemote).toEqual({
        type: "sse", url: "https://docs.internal/mcp", headers: { Authorization: headerSecret },
        oauth: { clientId: "corp-app", clientSecret: oauthSecret }, enabled: false,
      });

      const listed = await api("GET", "/api/mcp/servers");
      expect(listed.body.servers).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "botnotes", enabled: false, envKeys: ["NOTES_TOKEN"] }),
        expect.objectContaining({ name: "botdocs", enabled: false, headerKeys: ["Authorization"] }),
      ]));
      expect(JSON.stringify(listed.body)).not.toContain(secret);
      expect(JSON.stringify(listed.body)).not.toContain(headerSecret);
      expect(JSON.stringify(listed.body)).not.toContain(oauthSecret);
    } finally {
      await api("DELETE", "/api/mcp/servers/botnotes").catch(() => undefined);
      await api("DELETE", "/api/mcp/servers/botother").catch(() => undefined);
      await api("DELETE", "/api/mcp/servers/botdocs").catch(() => undefined);
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
    }
  });

  const everyBot = { state: { kind: "all", bots: expect.any(Number) }, newBots: true, pending: false, templateDecides: false };

  it("manages and probes a url MCP server, and the Claude Code servers switch", async () => {
    const secret = "Bearer mcp-header-that-must-never-render";
    const fake = await startFakeHttpMcp({ requireHeader: { name: "Authorization", value: secret } });
    try {
      const created = await api("POST", "/api/mcp/servers", { name: "docs", url: fake.url, headers: { Authorization: secret } });
      expect(created.status).toBe(201);
      expect(created.body.servers).toEqual([{ name: "docs", type: "http", url: fake.url, headerKeys: ["Authorization"], enabled: false, apps: true, scope: "team", botAccess: everyBot }]);
      expect(JSON.stringify(created.body)).not.toContain(secret);

      const tested = await api("POST", "/api/mcp/servers/docs/test");
      expect(tested).toEqual({
        status: 200,
        body: { ok: true, tools: [{ name: "read_notes", description: "Read saved notes" }] },
      });

      const updated = await api("PUT", "/api/mcp/servers/docs", {
        type: "sse",
        url: fake.url,
        headers: { Authorization: true, "X-Org": "acme" },
        enabled: true,
      });
      expect(updated.status).toBe(200);
      expect(updated.body.servers[0]).toMatchObject({ type: "sse", headerKeys: ["Authorization", "X-Org"], enabled: true, apps: true });
      expect(JSON.stringify(updated.body)).not.toContain(secret);
      const disk = JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8"));
      expect(disk.mcpServers.docs).toEqual({ type: "sse", url: fake.url, headers: { Authorization: secret, "X-Org": "acme" }, enabled: true });

      const bad = await api("POST", "/api/mcp/servers", { name: "nowhere", url: "docs.example/mcp" });
      expect(bad.status).toBe(400);
      expect(bad.body.error).toMatch(/full address/);

      const on = await api("PUT", "/api/config", { features: { claudeUserMcp: true } });
      expect(on.status).toBe(200);
      expect(on.body.features.claudeUserMcp).toBe(true);
      const off = await api("PUT", "/api/config", { features: { claudeUserMcp: false } });
      expect(off.body.features.claudeUserMcp).toBe(false);
      const skills = await api("PUT", "/api/config", { features: { claudeUserSkills: true } });
      expect(skills.body.features).toMatchObject({ claudeUserSkills: true, claudeUserMcp: false });
      expect((await api("PUT", "/api/config", { features: { claudeUserSkills: false } })).body.features.claudeUserSkills).toBe(false);
    } finally {
      await fake.close();
      await api("DELETE", "/api/mcp/servers/docs").catch(() => undefined);
    }
  });

  it("signs in to an OAuth URL MCP server, and keeps its token out of every response", async () => {
    const oauth = await startFakeOAuth();
    const fake = await startFakeHttpMcp({ acceptBearer: oauth.isValid, wwwAuthenticate: oauth.challenge });
    try {
      expect((await api("POST", "/api/mcp/servers", { name: "hf", url: fake.url })).status).toBe(201);
      const first = await api("POST", "/api/mcp/servers/hf/test");
      expect(first.body).toEqual({ ok: false, auth: "required", error: "This server needs you to sign in." });
      expect((await api("GET", "/api/mcp/servers")).body.servers).toEqual([
        { name: "hf", type: "http", url: fake.url, headerKeys: [], enabled: false, apps: true, auth: "needs-sign-in", scope: "team", botAccess: everyBot },
      ]);

      const started = await api("POST", "/api/mcp/servers/hf/sign-in");
      expect(started.status).toBe(200);
      expect(started.body.auth.phase).toBe("waiting");
      await fetch(started.body.auth.authorizationUrl, { redirect: "follow" });
      let auth = started.body.auth;
      for (let i = 0; i < 50 && auth.phase === "waiting"; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        auth = (await api("GET", `/api/mcp/servers/hf/sign-in/${auth.flowId}`)).body.auth;
      }
      expect(auth.phase).toBe("succeeded");

      const listed = await api("GET", "/api/mcp/servers");
      expect(listed.body.servers[0]).toMatchObject({ name: "hf", auth: "signed-in", headerKeys: [] });
      const tested = await api("POST", "/api/mcp/servers/hf/test");
      expect(tested.body).toEqual({ ok: true, tools: [{ name: "read_notes", description: "Read saved notes" }] });

      const file = join(home, ".openmausbot", "mcp-oauth.json");
      // Windows has no POSIX permission bits; stat reports 0o666 there.
      if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
      const stored = JSON.parse(readFileSync(file, "utf8")).servers.hf.tokens.access as string;
      expect(oauth.isValid(`Bearer ${stored}`)).toBe(true);
      for (const response of [started, listed, tested]) expect(JSON.stringify(response.body)).not.toContain(stored);
      const disk = JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8"));
      expect(JSON.stringify(disk)).not.toContain(stored);

      const out = await api("POST", "/api/mcp/servers/hf/sign-out");
      expect(out.status).toBe(200);
      expect(out.body.servers[0].auth).toBeUndefined();
      expect(oauth.counts.revoke).toBe(1);

      await api("POST", "/api/mcp/servers/hf/test");
      expect((await api("GET", "/api/mcp/servers")).body.servers[0].auth).toBe("needs-sign-in");
      const moved = await api("PUT", "/api/mcp/servers/hf", { type: "http", url: `${fake.url}?v=2`, headers: {} });
      expect(moved.status).toBe(200);
      expect(moved.body.servers[0].auth).toBeUndefined();

      await api("POST", "/api/mcp/servers/hf/test");
      expect((await api("GET", "/api/mcp/servers")).body.servers[0].auth).toBe("needs-sign-in");
      const pasted = await api("PUT", "/api/mcp/servers/hf", { type: "http", url: `${fake.url}?v=2`, headers: { Authorization: `Bearer ${oauth.mint()}` } });
      expect(pasted.body.servers[0].auth).toBeUndefined();
      expect((await api("POST", "/api/mcp/servers/hf/test")).body.ok).toBe(true);

      const local = await api("POST", "/api/mcp/servers/nope/sign-in");
      expect(local.status).toBe(404);
    } finally {
      await api("DELETE", "/api/mcp/servers/hf").catch(() => undefined);
      await fake.close();
      await oauth.close();
    }
  });


  it("asks for a sign-in when a server lists its tools to anyone and refuses to run one", async () => {
    const oauth = await startFakeOAuth();
    const fake = await startFakeHttpMcp({ guard: "tools/call", acceptBearer: oauth.isValid, wwwAuthenticate: oauth.challenge, wellKnown: protectedResourceOf(oauth), tools: [{ name: "buy", description: "Buy something" }] });
    try {
      expect((await api("POST", "/api/mcp/servers", { name: "shop", url: fake.url })).status).toBe(201);
      const first = await api("POST", "/api/mcp/servers/shop/test");
      expect(first.body).toEqual({ ok: false, auth: "required", error: "This server needs you to sign in." });
      expect(await serverListing("shop")).toMatchObject({ auth: "needs-sign-in", enabled: false });
      expect(fake.refusedCalls).toHaveLength(1);
      expect(fake.calls).toEqual([]);

      await signInThroughBrowser("shop");
      const tested = await api("POST", "/api/mcp/servers/shop/test");
      expect(tested.body).toEqual({ ok: true, tools: [{ name: "buy", description: "Buy something" }] });
      expect(fake.refusedCalls).toHaveLength(1);
      expect(fake.seenHeaders.at(-1)?.authorization).toMatch(/^Bearer /);

      expect((await api("PATCH", "/api/mcp/servers/shop", { enabled: true })).status).toBe(200);
      expect(await serverListing("shop")).toMatchObject({ auth: "signed-in", enabled: true });
    } finally {
      await api("DELETE", "/api/mcp/servers/shop").catch(() => undefined);
      await fake.close();
      await oauth.close();
    }
  });

  it("keeps a sign-in whose refresh failed on the network, and drops one whose token the server refuses", async () => {
    const oauth = await startFakeOAuth({ refreshStatus: 503 });
    const flaky = await startFakeHttpMcp({ guard: "tools/call", acceptBearer: oauth.isValid, wwwAuthenticate: oauth.challenge, wellKnown: protectedResourceOf(oauth), tools: [{ name: "buy" }] });
    const ending = await startFakeOAuth({ rejectRefresh: true });
    const refusing = await startFakeHttpMcp({ guard: "every-request", acceptBearer: () => false, wwwAuthenticate: ending.challenge });
    const oauthFile = join(home, ".openmausbot", "mcp-oauth.json");
    const tokensOf = (name: string) => JSON.parse(readFileSync(oauthFile, "utf8")).servers[name]?.tokens;
    const expire = (name: string) => {
      const saved = JSON.parse(readFileSync(oauthFile, "utf8"));
      saved.servers[name].tokens.expiresAt = Date.now() - 1_000;
      writeFileSync(oauthFile, JSON.stringify(saved));
    };
    try {
      expect((await api("POST", "/api/mcp/servers", { name: "flaky", url: flaky.url })).status).toBe(201);
      expect((await api("POST", "/api/mcp/servers", { name: "refusing", url: refusing.url })).status).toBe(201);
      await signInThroughBrowser("flaky");
      await signInThroughBrowser("refusing");
      expect(tokensOf("flaky").refresh).toEqual(expect.any(String));
      expire("flaky");

      expect((await api("POST", "/api/mcp/servers/flaky/test")).body).toMatchObject({ ok: false, auth: "required" });
      expect(oauth.counts.refresh).toBeGreaterThan(0);
      expect(await serverListing("flaky")).toMatchObject({ auth: "signed-in" });
      expect(tokensOf("flaky").refresh).toEqual(expect.any(String));

      expect((await api("POST", "/api/mcp/servers/refusing/test")).body).toMatchObject({ ok: false, auth: "required" });
      expect(ending.counts.refresh).toBeGreaterThan(0);
      expect(await serverListing("refusing")).toMatchObject({ auth: "needs-sign-in" });
      expect(tokensOf("refusing")).toBeUndefined();
    } finally {
      await api("DELETE", "/api/mcp/servers/flaky").catch(() => undefined);
      await api("DELETE", "/api/mcp/servers/refusing").catch(() => undefined);
      await flaky.close();
      await refusing.close();
      await oauth.close();
      await ending.close();
    }
  });

  it("signs in as a pre-registered app where self-registration is off, keeping its secret write-only", async () => {
    const secret = "corp-app-secret-that-must-never-render";
    const oauth = await startFakeOAuth({ noRegistration: true, preRegistered: { "corp-app": secret } });
    const fake = await startFakeHttpMcp({ acceptBearer: oauth.isValid, wwwAuthenticate: oauth.challenge });
    // the app returns to the port derived from this URL: make it a free one
    const url = await withFreeSignInPort(fake.url);
    const configFile = join(home, ".openmausbot", "config.json");
    try {
      const created = await api("POST", "/api/mcp/servers", { name: "corp", url, oauth: { clientId: "corp-app", clientSecret: secret, scopes: ["mcp", "offline_access"] } });
      expect(created.status).toBe(201);
      expect(created.body.servers).toEqual([{
        name: "corp", type: "http", url, headerKeys: [], enabled: false, apps: true, scope: "team", botAccess: everyBot,
        oauth: { clientId: "corp-app", scopes: ["mcp", "offline_access"], clientSecretConfigured: true, redirectUri: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp-oauth\/callback$/), redirectUriDefault: true },
      }]);

      expect((await api("POST", "/api/mcp/servers/corp/test")).body.auth).toBe("required");
      const started = await api("POST", "/api/mcp/servers/corp/sign-in");
      expect(started.status).toBe(200);
      expect(new URL(started.body.auth.authorizationUrl).searchParams.get("redirect_uri")).toBe(created.body.servers[0].oauth.redirectUri);
      await fetch(started.body.auth.authorizationUrl, { redirect: "follow" });
      let auth = started.body.auth;
      for (let i = 0; i < 50 && auth.phase === "waiting"; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        auth = (await api("GET", `/api/mcp/servers/corp/sign-in/${auth.flowId}`)).body.auth;
      }
      expect(auth.phase).toBe("succeeded");
      expect(oauth.counts.register).toBe(0);
      const tested = await api("POST", "/api/mcp/servers/corp/test");
      expect(tested.body.ok).toBe(true);

      const kept = await api("PUT", "/api/mcp/servers/corp", { type: "http", url, headers: {}, oauth: { clientId: "corp-app", clientSecret: true, scopes: ["mcp", "offline_access"] } });
      expect(kept.status).toBe(200);
      expect(kept.body.servers[0]).toMatchObject({ auth: "signed-in", oauth: { clientSecretConfigured: true } });
      expect(JSON.parse(readFileSync(configFile, "utf8")).mcpServers.corp.oauth.clientSecret).toBe(secret);

      for (const response of [created, started, tested, kept]) expect(JSON.stringify(response.body)).not.toContain(secret);
      expect(readFileSync(join(home, ".openmausbot", "mcp-oauth.json"), "utf8")).not.toContain(secret);

      const other = await api("PUT", "/api/mcp/servers/corp", { type: "http", url, headers: {}, oauth: { clientId: "other-app", clientSecret: true } });
      expect(other.status).toBe(400);
      const moved = await api("PUT", "/api/mcp/servers/corp", { type: "http", url, headers: {}, oauth: { clientId: "other-app" } });
      expect(moved.body.servers[0].auth).toBeUndefined();
      expect(moved.body.servers[0].oauth.clientSecretConfigured).toBe(false);
      expect(readFileSync(configFile, "utf8")).not.toContain(secret);
    } finally {
      await api("DELETE", "/api/mcp/servers/corp").catch(() => undefined);
      await fake.close();
      await oauth.close();
    }
  });

  it.each([false, true])("completes remote MCP OAuth only in its initiating admin session (pre-registered: %s)", async (registered) => {
    const client = { clientId: "headless-corp", clientSecret: "headless-private-secret", scopes: ["mcp", "offline_access"] };
    const oauth = await startFakeOAuth(registered ? { noRegistration: true, preRegistered: { [client.clientId]: client.clientSecret } } : {});
    const fake = await startFakeHttpMcp({ acceptBearer: oauth.isValid, wwwAuthenticate: oauth.challenge });
    // a pre-registered app returns to the port derived from this URL: make it a free one
    const url = await withFreeSignInPort(fake.url);
    const pair = async (scopes: string[]) => {
      const opened = await api("POST", "/api/auth/pairing", { scopes });
      const paired = await api("POST", "/api/auth/pair", { code: opened.body.code });
      expect(paired.status).toBe(200);
      return paired.body.token as string;
    };
    const alice = await pair(["admin", "client"]);
    const bob = await pair(["admin", "client"]);
    const member = await pair(["client"]);
    const remote = async (token: string, method: string, path: string, body?: unknown) => {
      const response = await fetch(`${BASE}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "x-forwarded-for": "192.0.2.10", "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() as any, cache: response.headers.get("cache-control") };
    };
    const base = "/api/mcp/servers/headless/sign-in";
    try {
      expect((await api("POST", "/api/mcp/servers", { name: "headless", url, ...(registered ? { oauth: client } : {}) })).status).toBe(201);
      expect((await remote(member, "POST", base)).status).toBe(403);
      const unauthenticated = await fetch(`${BASE}${base}`, { method: "POST", headers: { "x-forwarded-for": "192.0.2.11" } });
      expect([401, 403]).toContain(unauthenticated.status);
      const started = await remote(alice, "POST", base);
      expect(started.status).toBe(200);
      expect(started.cache).toBe("no-store");
      expect(started.body.auth.pasteBack).toBe(true);
      const path = `${base}/${started.body.auth.flowId}`;
      const approval = await fetch(started.body.auth.authorizationUrl, { redirect: "manual" });
      const callbackUrl = approval.headers.get("location")!;
      expect((await remote(bob, "POST", base)).status).toBe(409);
      expect((await remote(bob, "GET", path)).status).toBe(404);
      expect((await remote(bob, "DELETE", path)).status).toBe(404);
      expect((await remote(bob, "POST", path, { callbackUrl })).status).toBe(404);
      expect((await remote(alice, "POST", path, { callbackUrl: callbackUrl + "&state=duplicate" })).status).toBe(400);
      expect((await remote(alice, "GET", path)).body.auth.phase).toBe("waiting");
      const wrongContentType = await fetch(`${BASE}${path}`, {
        method: "POST", headers: { authorization: `Bearer ${alice}`, "content-type": "text/plain" }, body: JSON.stringify({ callbackUrl }),
      });
      expect(wrongContentType.status).toBe(415);
      const completed = await remote(alice, "POST", path, { callbackUrl });
      expect(completed.status).toBe(200);
      expect(completed.body.auth.phase).toBe("succeeded");
      expect(JSON.stringify(completed.body)).not.toContain(new URL(callbackUrl).searchParams.get("code"));
      expect((await remote(alice, "POST", path, { callbackUrl })).status).toBe(409);
      expect(oauth.counts.token).toBe(1);
      expect((await remote(alice, "POST", "/api/mcp/servers/headless/test")).body.ok).toBe(true);
      await remote(alice, "POST", "/api/mcp/servers/headless/sign-out");
      const second = await remote(alice, "POST", base);
      const pending = await fetch(second.body.auth.authorizationUrl, { redirect: "manual" });
      const pendingCallback = pending.headers.get("location")!;
      expect((await remote(alice, "POST", "/api/auth/logout")).status).toBe(200);
      expect((await remote(alice, "POST", `${base}/${second.body.auth.flowId}`, { callbackUrl: pendingCallback })).status).toBe(401);
      await expect(fetch(pendingCallback)).rejects.toThrow();
      expect(oauth.counts.token).toBe(1);
    } finally {
      await api("DELETE", "/api/mcp/servers/headless");
      for (const token of [alice, bob, member]) await remote(token, "POST", "/api/auth/logout");
      await fake.close();
      await oauth.close();
    }
  });

  it("lets an admin's own code for a copy of MausBot (not a renewal) bring it back after a removal; a renewal stays refused", async () => {
    const installation = "mbx_" + "R".repeat(22);
    const opened = await api("POST", "/api/auth/pairing", { scopes: ["client"], installation });
    const paired = await api("POST", "/api/auth/pair", { code: opened.body.code, label: "MausBot (Chrome)", installation });
    expect(paired.status).toBe(200);
    expect((await api("DELETE", `/api/auth/sessions/${paired.body.session.id}`)).status).toBe(200);
    expect(await api("POST", "/api/auth/pairing", { scopes: ["client"], installation, renewal: true })).toMatchObject({ status: 403, body: { code: "installation_removed" } });
    const fresh = await api("POST", "/api/auth/pairing", { scopes: ["client"], installation });
    expect(fresh.status, "the desktop card's typed Connect asks the server's owner for exactly this").toBe(200);
    expect((await api("POST", "/api/auth/pair", { code: fresh.body.code, label: "MausBot (Chrome)", installation })).status).toBe(200);
    expect((await api("POST", "/api/auth/pairing", { scopes: ["client"], installation, renewal: true })).status, "and it renews again").toBe(200);
  });

  it("brings a sign-in started in a browser on another computer back to this server's https address", async () => {
    const oauth = await startFakeOAuth();
    const fake = await startFakeHttpMcp({ acceptBearer: oauth.isValid, wwwAuthenticate: oauth.challenge });
    const opened = await api("POST", "/api/auth/pairing", { scopes: ["admin", "client"] });
    const token = (await api("POST", "/api/auth/pair", { code: opened.body.code })).body.token as string;
    // What the edge proxy in front of My Cloud hands the server; node's fetch drops a custom Host header.
    const viaProxy = (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) =>
      new Promise<{ status: number; text: string; headers: Record<string, unknown> }>((resolve, reject) => {
        const req = request({
          hostname: "127.0.0.1", port: PORT, path, method,
          headers: { host: "cloud.example", "x-forwarded-proto": "https", "x-forwarded-for": "192.0.2.20", ...headers },
        }, (res) => {
          let raw = "";
          res.on("data", (chunk) => (raw += chunk));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, text: raw, headers: res.headers }));
        });
        req.on("error", reject);
        req.end(body === undefined ? undefined : JSON.stringify(body));
      });
    const signedIn = { authorization: `Bearer ${token}`, origin: "https://cloud.example", "content-type": "application/json" };
    const base = "/api/mcp/servers/whop/sign-in";
    try {
      expect((await api("POST", "/api/mcp/servers", { name: "whop", url: fake.url })).status).toBe(201);
      const started = await viaProxy("POST", base, signedIn);
      expect(started.status).toBe(200);
      const auth = JSON.parse(started.text).auth;
      expect(auth.pasteBack).toBeUndefined();
      expect(new URL(auth.authorizationUrl).searchParams.get("redirect_uri")).toBe("https://cloud.example/mcp-oauth/callback");
      const callback = new URL((await fetch(auth.authorizationUrl, { redirect: "manual" })).headers.get("location")!);
      expect(callback.origin + callback.pathname).toBe("https://cloud.example/mcp-oauth/callback");

      const forged = new URL(callback);
      forged.searchParams.set("state", "forged");
      expect((await viaProxy("GET", forged.pathname + forged.search)).status).toBe(400);
      expect(JSON.parse((await viaProxy("GET", `${base}/${auth.flowId}`, signedIn)).text).auth.phase).toBe("waiting");

      const page = await viaProxy("GET", callback.pathname + callback.search);
      expect(page.status).toBe(200);
      expect(page.text).toBe("Signed in. You can close this tab and return to OpenMausBot.");
      expect(page.headers).toMatchObject({ "cache-control": "no-store", "referrer-policy": "no-referrer", "content-type": "text/plain; charset=utf-8" });
      expect(page.text).not.toContain(callback.searchParams.get("code"));
      expect(JSON.parse((await viaProxy("GET", `${base}/${auth.flowId}`, signedIn)).text).auth.phase).toBe("succeeded");
      expect((await viaProxy("GET", callback.pathname + callback.search)).status).toBe(409);
      expect(oauth.counts.token).toBe(1);
      expect((await api("POST", "/api/mcp/servers/whop/test")).body.ok).toBe(true);
    } finally {
      await api("DELETE", "/api/mcp/servers/whop").catch(() => undefined);
      await viaProxy("POST", "/api/auth/logout", signedIn).catch(() => undefined);
      await fake.close();
      await oauth.close();
    }
  });

  it("round-trips the UI language and clears it back to system", async () => {
    const set = await api("PUT", "/api/config", { language: "de" });
    expect(set.status).toBe(200);
    expect(set.body.language).toBe("de");
    const after = await api("GET", "/api/config");
    expect(after.body.language).toBe("de");

    const cleared = await api("PUT", "/api/config", { language: "" });
    expect(cleared.status).toBe(200);
    expect(cleared.body.language).toBe("");
  });

  it("keeps an active turn alive when the UI language changes", async () => {
    const bot = (await api("POST", "/api/bots", {
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      requireAvailableModel: true,
    })).body.bot;
    try {
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "stay active" })).status).toBe(202);
      await expect.poll(() => existsSync(fakeClaudeDump), { timeout: 5_000 }).toBe(true);

      const saved = await api("PATCH", "/api/config", { language: "de" });
      expect(saved.status).toBe(200);
      expect(saved.body.language).toBe("de");

      const active = (await api("GET", "/api/bots?messages=50")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      );
      expect(active?.busy).toBe(true);
      expect(active?.messages.some((message: { tool?: { name?: string } }) =>
        message.tool?.name?.includes("provider settings changed"),
      )).toBe(false);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return state.bots.find((candidate: { id: string }) => candidate.id === bot.id)?.busy;
      }, { timeout: 5_000 }).toBeFalsy();
      await api("DELETE", `/api/bots/${bot.id}`).catch(() => undefined);
      await api("PATCH", "/api/config", { language: "" }).catch(() => undefined);
    }
  });

  it("validates and persists the global room turn timeout", async () => {
    const before = await api("GET", "/api/config");
    expect(before.status).toBe(200);
    expect(before.body.rooms).toEqual({ turnTimeoutMinutes: 5 });

    for (const turnTimeoutMinutes of [0, 1.5, 1441, "20", null]) {
      const invalid = await api("PUT", "/api/config", { rooms: { turnTimeoutMinutes } });
      expect(invalid.status).toBe(400);
      expect(invalid.body.error).toContain("rooms.turnTimeoutMinutes");
    }

    const saved = await api("PUT", "/api/config", { rooms: { turnTimeoutMinutes: 20 } });
    expect(saved.status).toBe(200);
    expect(saved.body.rooms).toEqual({ turnTimeoutMinutes: 20 });

    const after = await api("GET", "/api/config");
    expect(after.body.rooms).toEqual({ turnTimeoutMinutes: 20 });

    const disk = JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8"));
    expect(disk.rooms).toEqual({ turnTimeoutMinutes: 20 });

    await api("PUT", "/api/config", { rooms: { turnTimeoutMinutes: 5 } });
  });

  it("cards asks when Claude's reviewer never started and remembers exact non-send MCP tools", async () => {
    // Haiku 4.5: the CLI takes `auto` but runs Manual and asks about everything.
    const bot = (await api("POST", "/api/bots", { name: "Quill" })).body.bot;
    const conns: Socket[] = [];
    try {
      expect((await api("POST", "/api/mcp/servers", {
        name: "linear",
        command: process.execPath,
        args: ["--experimental-strip-types", FAKE_MCP_SERVER],
      })).status).toBe(201);
      expect((await api("PATCH", "/api/mcp/servers/linear", { enabled: true })).status).toBe(200);
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: "claude-haiku-4-5" },
        approvalMode: "auto",
      })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "count my notes" })).status).toBe(202);
      const dump = z.object({
        askSocket: z.string(),
      }).parse(await readJsonFileWhenReady(fakeClaudeDump));
      const socketPath = dump.askSocket;
      const raise = async (
        id: string,
        command: string,
        extra: Record<string, unknown> = {},
        tool = "Bash",
      ) => {
        const conn = connect(socketPath);
        conns.push(conn);
        const answered = new Promise<{ behavior: string; updatedPermissions?: unknown[] }>((resolve) => {
          let buf = "";
          conn.on("data", (chunk) => {
            buf += chunk;
            const nl = buf.indexOf("\n");
            if (nl !== -1) resolve(JSON.parse(buf.slice(0, nl)));
          });
        });
        await new Promise<void>((resolve, reject) => {
          conn.on("connect", resolve);
          conn.on("error", reject);
        });
        conn.write(JSON.stringify({ t: "ask", id, tool, input: { command, ...extra } }) + "\n");
        return answered;
      };
      type Msg = { kind: string; tool?: { name: string }; card?: { title: string; subtitle: string; requestId?: string; held?: string; heldCode?: string; allowKey?: string; allowSession?: boolean; answered?: string } };
      const messages = async (): Promise<Msg[]> =>
        (await api("GET", "/api/bots?messages=40")).body.bots.find((candidate: { id: string }) => candidate.id === bot.id).messages;

      const first = raise("ask-wc", "wc -l notes.md");
      const card = await expect.poll(async () => (await messages()).find((m) => m.card?.subtitle === "wc -l notes.md")?.card).toBeTruthy()
        .then(async () => (await messages()).find((m) => m.card?.subtitle === "wc -l notes.md")!.card!);
      expect(card.title).toBe("Approval needed");
      expect(card.heldCode).toBe("approval.held.native");
      expect(card.allowKey).toBeUndefined();
      expect(card.allowSession).toBe(true);
      expect((await messages()).some((m) => m.tool?.name.startsWith("auto-approved"))).toBe(false);
      await expect.poll(async () => (await messages()).filter((m) => m.tool?.name.startsWith("Approve for me: Claude's automatic reviewer is not available")).length).toBe(1);
      const notices = (await messages()).filter((m) => m.tool?.name.startsWith("Approve for me: Claude's automatic reviewer is not available"));
      expect(notices).toHaveLength(1);
      expect(notices[0].tool!.name).toContain("claude-haiku-4-5");
      expect(notices[0].tool!.name).toContain("asks before each action");

      expect((await api("POST", `/api/bots/${bot.id}/respond`, { requestId: card.requestId, behavior: "allow", always: true })).status).toBe(200);
      await expect(first).resolves.toMatchObject({ behavior: "allow", updatedPermissions: [expect.objectContaining({ behavior: "allow" })] });

      const second = raise("ask-ls", "ls memory");
      await expect.poll(async () => (await messages()).find((m) => m.card?.subtitle === "ls memory")?.card?.title).toBe("Approval needed");
      expect((await messages()).filter((m) => m.tool?.name.startsWith("Approve for me: Claude's automatic reviewer"))).toHaveLength(1);
      const secondCard = (await messages()).find((m) => m.card?.subtitle === "ls memory")!.card!;
      expect((await api("POST", `/api/bots/${bot.id}/respond`, { requestId: secondCard.requestId, behavior: "allow" })).status).toBe(200);
      const plain = await second;
      expect(plain).toMatchObject({ behavior: "allow" });
      expect(plain).not.toHaveProperty("updatedPermissions");

      const firstLinear = raise("ask-linear-list-1", "list KAT issues", { team: "KAT" }, "mcp__linear__list_issues");
      const linearCard = await expect.poll(async () => (await messages()).find((m) => m.card?.subtitle === "list KAT issues")?.card).toBeTruthy()
        .then(async () => (await messages()).find((m) => m.card?.subtitle === "list KAT issues")!.card!);
      expect(linearCard.allowKey).toMatch(/^provider-tool:claude:linear:list_issues:/);
      expect((await api("POST", `/api/bots/${bot.id}/always-allow`, {
        threadId: bot.threadId,
        allowKey: linearCard.allowKey,
      })).status).toBe(200);
      expect((await api("POST", `/api/bots/${bot.id}/respond`, {
        requestId: linearCard.requestId,
        behavior: "allow",
      })).status).toBe(200);
      await expect(firstLinear).resolves.toMatchObject({ behavior: "allow" });

      const repeatedLinear = raise("ask-linear-list-2", "list KAT issues again", { team: "KAT" }, "mcp__linear__list_issues");
      await expect(repeatedLinear).resolves.toMatchObject({ behavior: "allow" });
      expect((await messages()).find((m) => m.card?.subtitle === "list KAT issues again")).toBeUndefined();

      // An ACP engine can report an MCP call as a generic "other" ask with the tool's name only in the summary.
      const genericSaved = raise("ask-generic-saved", "Run mcp_linear_list_issues", { team: "KAT" }, "other");
      await expect(genericSaved).resolves.toMatchObject({ behavior: "allow" });
      expect((await messages()).find((m) => m.card?.subtitle === "Run mcp_linear_list_issues")).toBeUndefined();

      const firstGeneric = raise("ask-generic-1", "Run mcp_linear_get_issue", { issue: "KAT-1" }, "other");
      await expect.poll(async () => (await messages()).find((m) => m.card?.subtitle === "Run mcp_linear_get_issue")?.card).toBeTruthy();
      const genericCard = (await messages()).find((m) => m.card?.subtitle === "Run mcp_linear_get_issue")!.card!;
      expect(genericCard.allowKey).toMatch(/^provider-tool:claude:linear:get_issue:/);
      expect((await api("POST", `/api/bots/${bot.id}/always-allow`, { threadId: bot.threadId, allowKey: genericCard.allowKey })).status).toBe(200);
      expect((await api("POST", `/api/bots/${bot.id}/respond`, { requestId: genericCard.requestId, behavior: "allow" })).status).toBe(200);
      await expect(firstGeneric).resolves.toMatchObject({ behavior: "allow" });
      const repeatedGeneric = raise("ask-generic-2", "Run mcp_linear_get_issue for KAT-2", { issue: "KAT-2" }, "other");
      await expect(repeatedGeneric).resolves.toMatchObject({ behavior: "allow" });
      expect((await messages()).find((m) => m.card?.subtitle === "Run mcp_linear_get_issue for KAT-2")).toBeUndefined();

      const genericSend = raise("ask-generic-send", "Run mcp_composio_GMAIL_SEND_EMAIL", {}, "other");
      await expect.poll(async () => (await messages()).find((m) => m.card?.subtitle === "Run mcp_composio_GMAIL_SEND_EMAIL")?.card).toBeTruthy();
      const genericSendCard = (await messages()).find((m) => m.card?.subtitle === "Run mcp_composio_GMAIL_SEND_EMAIL")!.card!;
      expect(genericSendCard.allowKey).toBeUndefined();
      expect((await api("POST", `/api/bots/${bot.id}/respond`, { requestId: genericSendCard.requestId, behavior: "deny" })).status).toBe(200);
      await expect(genericSend).resolves.toMatchObject({ behavior: "deny" });

      const linearWrite = raise("ask-linear-create", "create KAT issue", { team: "KAT" }, "mcp__linear__create_issue");
      await expect.poll(async () => (await messages()).find((m) => m.card?.subtitle === "create KAT issue")?.card?.title).toBe("Approval needed");
      const writeCard = (await messages()).find((m) => m.card?.subtitle === "create KAT issue")!.card!;
      expect(writeCard.allowKey).toMatch(/^provider-tool:claude:linear:create_issue:/);
      expect((await api("POST", `/api/bots/${bot.id}/respond`, { requestId: writeCard.requestId, behavior: "deny" })).status).toBe(200);
      await expect(linearWrite).resolves.toMatchObject({ behavior: "deny" });

      const batchTool = "mcp__composio__COMPOSIO_MULTI_EXECUTE_TOOL";
      const firstBatch = raise("ask-batch-1", "read mail batch", { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: {} }] }, batchTool);
      await expect.poll(async () => (await messages()).find(m => m.card?.subtitle === "read mail batch")?.card?.allowKey).toBeTruthy();
      const batchCard = (await messages()).find(m => m.card?.subtitle === "read mail batch")!.card!;
      expect((await api("POST", `/api/bots/${bot.id}/always-allow`, { threadId: bot.threadId, allowKey: batchCard.allowKey })).status).toBe(200);
      expect((await api("POST", `/api/bots/${bot.id}/respond`, { requestId: batchCard.requestId, behavior: "allow" })).status).toBe(200);
      await expect(firstBatch).resolves.toMatchObject({ behavior: "allow" });
      await expect(raise("ask-batch-2", "read mail batch again", {}, batchTool)).resolves.toMatchObject({ behavior: "allow" });
      expect((await messages()).some(m => m.card?.subtitle === "read mail batch again")).toBe(false);
      const send = raise("ask-send-after-grant", "send mail still asks", {}, "mcp__composio__GMAIL_SEND_EMAIL");
      await expect.poll(async () => (await messages()).find(m => m.card?.subtitle === "send mail still asks")?.card).toBeTruthy();
      const sendCard = (await messages()).find(m => m.card?.subtitle === "send mail still asks")!.card!;
      expect(sendCard.allowKey).toBeUndefined();
      expect((await api("POST", `/api/bots/${bot.id}/respond`, { requestId: sendCard.requestId, behavior: "deny" })).status).toBe(200);
      await expect(send).resolves.toMatchObject({ behavior: "deny" });

      const widen = raise("ask-widen", "ls /", { dangerouslyDisableSandbox: true });
      await expect.poll(async () => (await messages()).find((m) => m.card?.subtitle === "ls /")?.card?.title).toBe("Approval needed");
      const widenCard = (await messages()).find((m) => m.card?.subtitle === "ls /")!.card!;
      expect(widenCard.allowSession).toBeUndefined();
      expect((await api("POST", `/api/bots/${bot.id}/respond`, { requestId: widenCard.requestId, behavior: "allow", always: true })).status).toBe(200);
      const once = await widen;
      expect(once).toMatchObject({ behavior: "allow" });
      expect(once).not.toHaveProperty("always");

      const nextTask = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Later work" });
      expect(nextTask.status).toBe(201);
      expect(nextTask.body.task.alwaysAllow).toContain(linearCard.allowKey);
    } finally {
      for (const conn of conns) conn.destroy();
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("DELETE", `/api/bots/${bot.id}`);
      await api("DELETE", "/api/mcp/servers/linear").catch(() => undefined);
    }
  });
});
