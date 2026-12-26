// Part 14 of the server's HTTP API suite; the fixture (one server per file) is server/testing/index-fixture.ts.
import { EMAIL_TOOLS } from "./email/tools.ts";
import { ICLOUD_CALENDAR_TOOLS } from "./icloud-calendar/tools.ts";
import { readFileSync, rmSync, statSync } from "node:fs";
import { request, type ClientRequest } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openSse } from "./testing/sse.ts";
import { BASE, WEBHOOK_BASE, api, connectorRelayCalls, deferredGate, drainSharedServer, fakeClaudeDump, fx, home, mintTestCapability, readJsonFileWhenReady, useIndexServer, waitForConnectorRows } from "./testing/index-fixture.ts";
useIndexServer();

describe("harness HTTP API", () => {
  afterEach(drainSharedServer);

  it("enforces per-bot connector tool grants on relayed tool calls", async () => {
    // Clear any project key an earlier test left, so the relay uses the stubbed managed broker.
    expect((await api("PUT", "/api/config", { composio: { apiKey: "" } })).status).toBe(200);
    const bot = (await api("POST", "/api/bots")).body.bot;
    connectorRelayCalls.length = 0;
    const relayed = () => connectorRelayCalls.map((entry) => entry.body);
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        composio: true,
        connectorTools: { gmail: { tools: ["GMAIL_SEND_EMAIL"] } },
        outbound: { policy: "allow" },
      })).status).toBe(200);
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { kind: "connectors" });
      const call = async (frame: unknown, bearer = token) => {
        const response = await fetch(`${BASE}/api/internal/connectors/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
          body: JSON.stringify(frame),
        });
        return { status: response.status, body: await response.json() as any };
      };
      const direct = (name: string) => call({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name, arguments: {} } });
      const multi = (tools: unknown[]) => call({
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools, sync_response_to_workbench: false } },
      });

      const allowed = await direct("GMAIL_SEND_EMAIL");
      expect(allowed.status).toBe(200);
      expect(allowed.body.result.content[0].text).toBe("relay-ok");
      expect(relayed().at(-1)).toEqual({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "GMAIL_SEND_EMAIL", arguments: {} },
      });

      const batched = await multi([{ tool_slug: "GMAIL_SEND_EMAIL", arguments: {} }]);
      expect(batched.body.result.content[0].text).toBe("relay-ok");

      const held = relayed().length;
      const refused = await direct("GMAIL_FETCH_EMAILS");
      expect(refused.status).toBe(200);
      expect(refused.body.id).toBe(11);
      expect(refused.body.result.isError).toBe(true);
      expect(refused.body.result.content[0].text).toContain("GMAIL_FETCH_EMAILS");
      expect(refused.body.result.content[0].text).toContain("Ask the person");
      expect(relayed().length).toBe(held);

      const other = await direct("SLACK_POST_MESSAGE");
      expect(other.body.result.isError).toBe(true);
      expect(other.body.result.content[0].text).toContain("SLACK_POST_MESSAGE");

      const mixed = await multi([
        { tool_slug: "GMAIL_SEND_EMAIL", arguments: {} },
        { tool_slug: "SLACK_POST_MESSAGE", arguments: {} },
      ]);
      expect(mixed.body.result.isError).toBe(true);
      expect(mixed.body.result.content[0].text).toContain("SLACK_POST_MESSAGE");
      expect(relayed().length).toBe(held);

      await direct("COMPOSIO_SEARCH_TOOLS");
      await direct("GMAIL_MANAGE_CONNECTIONS");
      expect(relayed().length).toBe(held + 2);

      expect(JSON.stringify(refused.body)).not.toContain("GMAIL_SEND_EMAIL");

      const legacy = (await api("POST", "/api/bots")).body.bot;
      try {
        expect((await api("PATCH", `/api/bots/${legacy.id}`, {
          composio: true,
          approvalMode: "ask",
          outbound: { policy: "allow" },
        })).status).toBe(200);
        const legacyToken = await mintTestCapability(BASE, legacy.id, legacy.threadId, { kind: "connectors" });
        const legacyCall = await call(
          { jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "SLACK_POST_MESSAGE", arguments: {} } },
          legacyToken,
        );
        expect(legacyCall.body.result.content[0].text).toBe("relay-ok");
        const beforeOpaque = relayed().length;
        const legacyMalformed = call(
          { jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ arguments: {} }] } } },
          legacyToken,
        );
        let card: any;
        await expect.poll(async () => {
          const messages: any[] = (await api("GET", `/api/threads/${legacy.threadId}/messages?limit=100`)).body.messages;
          card = messages.findLast((row) => row.card?.outboundRequest && !row.card.answered);
          return Boolean(card);
        }, { timeout: 5_000 }).toBe(true);
        expect(relayed()).toHaveLength(beforeOpaque);
        expect((await api("POST", `/api/threads/${legacy.threadId}/respond`, {
          requestId: card.card.requestId, behavior: "deny",
        })).status).toBe(200);
        expect((await legacyMalformed).body.result.isError).toBe(true);
        expect(relayed()).toHaveLength(beforeOpaque);
      } finally {
        await api("DELETE", `/api/bots/${legacy.id}`);
      }

      const rows = await waitForConnectorRows(
        (row) => row.botId === legacy.id && row.source === "connector-scope" && row.decision === "auto-approved",
      );
      const allowRows = rows.filter((row) => row.source === "connector-scope" && row.decision === "auto-approved");
      expect(allowRows.some((row) => row.botId === bot.id && row.tool === "GMAIL_SEND_EMAIL" && row.rule === "connectorTools.gmail")).toBe(true);
      expect(allowRows.some((row) => row.botId === legacy.id && row.tool === "SLACK_POST_MESSAGE" && row.rule === "composio")).toBe(true);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("never relays a connector call whose caller went away while the service slugs were read", async () => {
    expect((await api("PUT", "/api/config", { composio: { apiKey: "" } })).status).toBe(200);
    const bot = (await api("POST", "/api/bots")).body.bot;
    const gate = deferredGate();
    let client: ClientRequest | undefined;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        composio: true,
        connectorTools: { gmail: { tools: ["GMAIL_SEND_EMAIL"] } },
        outbound: { policy: "allow" },
      })).status).toBe(200);
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { kind: "connectors" });
      const held = connectorRelayCalls.length;
      fx.connectorBrokerConnectedGate = gate;
      client = request(`${BASE}/api/internal/connectors/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      });
      client.on("error", () => {});
      client.end(JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "GMAIL_SEND_EMAIL", arguments: {} },
      }));
      await gate.entered;
      client.destroy();
      // The caller's FIN must reach the server's loop before the parked slugs read may resume.
      await new Promise((resolve) => setTimeout(resolve, 250));
      gate.release();
      const resumed = (row: any) => row.botId === bot.id && row.tool === "GMAIL_SEND_EMAIL" && row.decision === "auto-approved";
      expect((await waitForConnectorRows(resumed)).some(resumed)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(connectorRelayCalls.length).toBe(held);
    } finally {
      gate.release();
      fx.connectorBrokerConnectedGate = null;
      client?.destroy();
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("refuses MULTI_EXECUTE shapes it cannot read and writes connector-scope denial rows", async () => {
    expect((await api("PUT", "/api/config", { composio: { apiKey: "" } })).status).toBe(200);
    const bot = (await api("POST", "/api/bots")).body.bot;
    connectorRelayCalls.length = 0;
    try {
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        composio: true,
        connectorTools: { gmail: { tools: "*" } },
      })).status).toBe(200);
      const token = await mintTestCapability(BASE, bot.id, bot.threadId, { kind: "connectors" });
      const call = async (frame: unknown) => {
        const response = await fetch(`${BASE}/api/internal/connectors/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify(frame),
        });
        return { status: response.status, body: await response.json() as any };
      };

      const malformed = await call({
        jsonrpc: "2.0",
        id: 31,
        method: "tools/call",
        params: { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ arguments: {} }], sync_response_to_workbench: false } },
      });
      expect(malformed.status).toBe(200);
      expect(malformed.body.result.isError).toBe(true);
      expect(malformed.body.result.content[0].text).toContain("COMPOSIO_MULTI_EXECUTE_TOOL");

      const missing = await call({
        jsonrpc: "2.0",
        id: 32,
        method: "tools/call",
        params: { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { sync_response_to_workbench: true } },
      });
      expect(missing.body.result.isError).toBe(true);
      // A name that is not a tool name at all cannot be read; a lower-case one is read as Composio reads it, so an app
      // the bot was not granted is refused under its usual name.
      const unreadable = await call({ jsonrpc: "2.0", id: 33, method: "tools/call", params: { name: "gmail send email", arguments: {} } });
      expect(unreadable.body.result.isError).toBe(true);
      const lowercase = await call({ jsonrpc: "2.0", id: 34, method: "tools/call", params: { name: "slack_post_message", arguments: {} } });
      expect(lowercase.body.result.isError).toBe(true);

      expect(connectorRelayCalls).toHaveLength(0);
      expect(malformed.body.result.content[0].text).toContain("Ask the person");

      const rows = await waitForConnectorRows(
        (row) => row.botId === bot.id && row.source === "connector-scope" && row.decision === "auto-denied" && row.tool === "SLACK_POST_MESSAGE",
      );
      const denyRows = rows.filter((row) => row.botId === bot.id && row.source === "connector-scope" && row.decision === "auto-denied");
      expect(denyRows.some((row) => row.tool === "COMPOSIO_MULTI_EXECUTE_TOOL" && (row.summary ?? "").includes("tool_slug"))).toBe(true);
      expect(denyRows.some((row) => row.tool === "COMPOSIO_MULTI_EXECUTE_TOOL" && (row.summary ?? "").includes("no tools"))).toBe(true);
      expect(denyRows.some((row) => row.tool === "gmail send email")).toBe(true);
      expect(denyRows.some((row) => row.tool === "SLACK_POST_MESSAGE"), "refused as the tool Composio would run").toBe(true);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("validates connector grant patches against connected services and the catalog", async () => {
    // Project mode: the stub serves gmail and slack (active accounts) and a catalog of exactly those two.
    expect((await api("PUT", "/api/config", { composio: { apiKey: "ak_good" } })).status).toBe(200);
    const bot = (await api("POST", "/api/bots")).body.bot;
    fx.connectorAccounts = [
      { id: "ca_gmail", status: "ACTIVE", toolkit: { slug: "gmail" } },
      { id: "ca_slack", status: "ACTIVE", toolkit: { slug: "slack" } },
      { id: "ca_customcrm", status: "ACTIVE", toolkit: { slug: "customcrm" } },
    ];
    fx.connectorCatalogToolkits = [
      { slug: "gmail", name: "Gmail" },
      { slug: "slack", name: "Slack" },
    ];
    const patch = (connectorTools: unknown) => api("PATCH", "/api/bots/" + bot.id, { connectorTools });
    try {
      expect((await patch({ gmail: { tools: ["GMAIL_SEND_EMAIL"] }, slack: { tools: "*" } })).status).toBe(200);
      expect((await patch({ notion: { tools: ["NOTION_CREATE_PAGE"] } })).body.error).toMatch(/not connected: notion/);
      expect((await patch({ gmail: { tools: ["SLACK_POST_MESSAGE"] } })).body.error).toMatch(
        /another service: SLACK_POST_MESSAGE/,
      );
      // customcrm is connected but absent from the live catalog walk.
      expect((await patch({ customcrm: { tools: ["CUSTOMCRM_LOG_CALL"] } })).body.error).toMatch(
        /missing from the connected-apps catalog: customcrm/,
      );
      expect((await api("PUT", "/api/config", { composio: { apiKey: "" } })).status).toBe(200);
      expect((await patch({ linear: { tools: ["LINEAR_CREATE_TICKET"] } })).status).toBe(200);
    } finally {
      fx.connectorAccounts = [];
      fx.connectorCatalogToolkits = [];
      await api("PUT", "/api/config", { composio: { apiKey: "" } });
      await api("DELETE", "/api/bots/" + bot.id);
    }
  });

  async function withConnectCard(run: (at: Awaited<ReturnType<typeof connectCard>>) => Promise<void>, aliases = ["work"]) {
    const at = await connectCard(aliases);
    try {
      await run(at);
    } finally {
      fx.connectorAccountsGate = null;
      fx.connectorAccounts = [];
      await api("DELETE", `/api/bots/${at.botId}`);
      await api("PUT", "/api/config", { composio: { apiKey: "" } });
    }
  }

  async function connectCard(aliases: string[]) {
    expect((await api("PUT", "/api/config", { composio: { apiKey: "ak_good" } })).status).toBe(200);
    const { id: botId, threadId } = (await api("POST", "/api/bots")).body.bot;
    const token = await mintTestCapability(BASE, botId, threadId, { kind: "connectors" });
    const requested = await fetch(`${BASE}/api/internal/connectors/request`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ botId, threadId, resumeKey: "connect-card-races", items: aliases.map((alias) => ({ slug: "gmail", alias })) }),
    });
    const [cardId, otherCardId] = ((await requested.json()) as { messageIds: string[] }).messageIds;
    const card = `/api/bots/${botId}/connector-cards/${cardId}`;
    const composioSays = (status: string, alias = "work") => {
      fx.connectorAccounts = [...fx.connectorAccounts.filter((account) => account.alias !== alias), { id: `ca_${alias}`, alias, status, toolkit: { slug: "gmail" } }];
    };
    return {
      botId, cardId, composioSays,
      check: () => api("GET", `${card}/status?threadId=${threadId}`),
      checkOther: () => api("GET", `/api/bots/${botId}/connector-cards/${otherCardId}/status?threadId=${threadId}`),
      resume: () => api("POST", `${card}/resume`, { threadId }),
      authorize: (alias?: string) => api("POST", `${card}/authorize`, { threadId, alias }),
      dismiss: () => api("POST", `${card}/dismiss`, { threadId }),
      connector: async () => ((await api("GET", `/api/threads/${threadId}/messages`)).body.messages as any[]).find((message) => message.id === cardId).connector,
      async whileWaiting(request: () => ReturnType<typeof api>, during: () => Promise<void>) {
        const gate = deferredGate();
        fx.connectorAccountsGate = gate;
        const pending = request();
        try {
          await Promise.race([gate.entered, pending.then(({ status }) => { throw new Error(`answered ${status} before Composio was asked`); })]);
          await during();
        } finally {
          gate.release();
        }
        return pending;
      },
    };
  }

  it("keeps a connect card dismissed when a check that began earlier answers", () => withConnectCard(async (at) => {
    expect((await at.authorize()).status).toBe(200);
    at.composioSays("FAILED");
    const checked = await at.whileWaiting(at.check, async () => { expect((await at.dismiss()).status).toBe(200); });
    expect(checked).toMatchObject({ status: 200, body: { connected: false, pending: false, status: "FAILED" } });
    expect(await at.connector()).toMatchObject({ status: "authorizing", dismissed: true });
  }));

  it.each(["INITIATED", "FAILED"])("keeps a connect card connected when an older check answers %s after the one that connected it", (older) => withConnectCard(async (at) => {
    expect((await at.authorize()).status).toBe(200);
    await at.whileWaiting(at.check, async () => {
      at.composioSays("ACTIVE");
      expect((await at.check()).body.connected).toBe(true);
      at.composioSays(older);
    });
    expect((await at.connector()).status).toBe("connected");
  }));

  it("does not continue the task on a connect card whose account was revoked before the other card connected", () => withConnectCard(async (at) => {
    at.composioSays("ACTIVE");
    expect((await at.check()).body.connected).toBe(true);
    at.composioSays("REVOKED");
    expect((await at.check()).body).toEqual({ connected: false, pending: false, status: "REVOKED" });
    expect(await at.connector()).toMatchObject({ status: "failed", error: "Connection REVOKED" });
    at.composioSays("ACTIVE", "personal");
    expect((await at.checkOther()).body.connected).toBe(true);
    expect((await at.resume()).status).toBe(409);
    at.composioSays("ACTIVE");
    expect((await at.check()).body.connected).toBe(true);
    expect((await at.resume()).body).toEqual({ resumed: true });
  }, ["work", "personal"]));

  it("keeps a connect card dismissed when the sign-in it was starting fails", () => withConnectCard(async (at) => {
    at.composioSays("ACTIVE");
    const refused = await at.whileWaiting(at.authorize, async () => { expect((await at.dismiss()).status).toBe(200); });
    expect(refused.status).toBe(409);
    const connector = await at.connector();
    expect(connector).toMatchObject({ status: "authorizing", dismissed: true });
    expect(connector.error).toBeUndefined();
  }));

  it("keeps a connect card's new account label when a check for the old one answers", () => withConnectCard(async (at) => {
    expect((await at.authorize()).status).toBe(200);
    const checked = await at.whileWaiting(at.check, async () => {
      expect((await at.authorize("personal")).status).toBe(200);
      at.composioSays("ACTIVE");
    });
    expect(checked).toMatchObject({ status: 200, body: { connected: false, pending: true, status: "authorizing" } });
    expect(await at.connector()).toMatchObject({ alias: "personal", status: "authorizing" });
    at.composioSays("ACTIVE", "personal");
    expect((await at.check()).body.connected).toBe(true);
    expect(await at.connector()).toMatchObject({ alias: "personal", status: "connected" });
  }));

  it("tells clients about a connect card only when a check changed it", () => withConnectCard(async (at) => {
    const sse = await openSse(`${BASE}/api/events`);
    try {
      const patches = () => sse.frames.filter((frame) => frame.kind === "message.patch" && frame.message?.id === at.cardId);
      const shown = (status: string) => sse.until((frame) => patches().includes(frame) && frame.message.connector.status === status);
      expect((await at.authorize()).status).toBe(200);
      at.composioSays("INITIATED");
      for (let check = 0; check < 10; check++) expect((await at.check()).body).toEqual({ connected: false, pending: true, status: "INITIATED" });
      at.composioSays("FAILED");
      expect((await at.check()).body).toEqual({ connected: false, pending: false, status: "FAILED" });
      await shown("failed");
      at.composioSays("ACTIVE");
      expect((await at.check()).body).toEqual({ connected: true, pending: false, status: "ACTIVE" });
      await shown("connected");
      expect(patches().map((frame) => [frame.message.connector.status, frame.message.connector.error])).toEqual([
        ["authorizing", undefined], ["failed", "Connection FAILED"], ["connected", undefined],
      ]);
    } finally {
      sse.close();
    }
  }));

  it.each([
    ["direct", false], ["room", false], ["direct", true], ["room", true],
  ] as const)("rechecks memory policy after connector validation when a %s turn starts (enabled=%s)", async (kind, enabled) => {
    const gate = deferredGate();
    let botId = "";
    let roomId = "";
    let pending: ReturnType<typeof api> | undefined;
    try {
      expect((await api("PUT", "/api/config", { composio: { apiKey: "ak_good" } })).status).toBe(200);
      const created = await api("POST", "/api/bots", { name: "Memory policy race", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });
      expect(created.status).toBe(201);
      botId = created.body.bot.id;
      expect((await api("PATCH", `/api/bots/${botId}`, { computer: "off", composio: false, memoryEnabled: !enabled })).status).toBe(200);
      if (kind === "room") {
        const room = await api("POST", "/api/groups", { name: "Memory policy race", memberIds: [botId] });
        expect(room.status).toBe(201);
        roomId = room.body.group.id;
        expect((await api("PATCH", `/api/groups/${roomId}/setup`, { action: "skip" })).status).toBe(200);
      }
      fx.connectorAccountsGate = gate;
      pending = api("PATCH", `/api/bots/${botId}`, { memoryEnabled: enabled, connectorTools: { gmail: { tools: "*" } } });
      await Promise.race([
        gate.entered,
        pending.then(({ status }) => { throw new Error(`memory patch returned ${status} before connector validation was held`); }),
      ]);
      rmSync(fakeClaudeDump, { force: true });
      const route = kind === "room" ? `/api/groups/${roomId}/messages` : `/api/bots/${botId}/messages`;
      expect((await api("POST", route, { text: "hold the memory policy turn" })).status).toBe(202);
      await readJsonFileWhenReady(fakeClaudeDump);
      gate.release();
      const blocked = await pending;
      pending = undefined;
      expect(blocked.status).toBe(409);
      expect(blocked.body.error).toMatch(/stop this bot's turn before changing its memory setting/);
      const current = (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: { id: string }) => bot.id === botId);
      expect(current.memoryEnabled).toBe(!enabled);
      expect(current.connectorTools).toBeUndefined();
      expect((await api("PATCH", `/api/bots/${botId}`, { memoryEnabled: !enabled })).status).toBe(200);
    } finally {
      gate.release();
      fx.connectorAccountsGate = null;
      await pending?.catch(() => undefined);
      if (roomId) await api("POST", `/api/groups/${roomId}/interrupt`, {}).catch(() => undefined);
      if (botId) {
        await api("POST", `/api/bots/${botId}/interrupt`, {}).catch(() => undefined);
        await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: { id: string }) => bot.id === botId)?.busy,
          { timeout: 5_000 }).toBe(false).catch(() => undefined);
      }
      if (roomId) await api("DELETE", `/api/groups/${roomId}`).catch(() => undefined);
      if (botId) await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      await api("PUT", "/api/config", { composio: { apiKey: "" } });
      rmSync(fakeClaudeDump, { force: true });
    }
  });

  it("tells the person when an oversized connector allowlist leaves tools/list unfiltered", async () => {
    let botId = "";
    try {
      expect((await api("PUT", "/api/config", { composio: { apiKey: "" } })).status).toBe(200);
      const created = await api("POST", "/api/bots", { name: "Oversized app grants", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });
      expect(created.status).toBe(201);
      const bot = created.body.bot;
      botId = bot.id;
      const names = Array.from({ length: 500 }, (_, index) => "GMAIL_TOOL_" + String(index).padStart(3, "0") + "_WITH_" + "A_LONG_DESCRIPTOR_".repeat(6));
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", composio: true, connectorTools: { gmail: { tools: names } } })).status).toBe(200);
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hello" })).status).toBe(202);
      await expect.poll(async () => {
        const messages = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages;
        return messages.filter((message: { tool?: { name?: string } }) => message.tool?.name?.includes("app allowlist is too large"));
      }, { timeout: 15_000 }).toHaveLength(1);
      const messages = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages;
      const warning = messages.find((message: { tool?: { name?: string } }) => message.tool?.name?.includes("app allowlist is too large"));
      expect(warning.tool).toMatchObject({ ok: true, nameCode: "chat.notice.appAllowlistOversized" });
      expect(warning.tool.name).toContain(bot.name);
      expect(warning.tool.name).toContain("permissions are still enforced on every call");
    } finally {
      if (botId) {
        await api("POST", `/api/bots/${botId}/interrupt`, {}).catch(() => undefined);
        await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      }
      await api("PUT", "/api/config", { composio: { apiKey: "" } });
    }
  });

  it("says nothing about an oversized allowlist when the tool selection refuses the app server", async () => {
    let botId = "";
    try {
      expect((await api("PUT", "/api/config", { composio: { apiKey: "" } })).status).toBe(200);
      const created = await api("POST", "/api/bots", { name: "Refused app grants", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });
      expect(created.status).toBe(201);
      const bot = created.body.bot;
      botId = bot.id;
      const names = Array.from({ length: 500 }, (_, index) => "GMAIL_TOOL_" + String(index).padStart(3, "0") + "_WITH_" + "A_LONG_DESCRIPTOR_".repeat(6));
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", composio: true, connectorTools: { gmail: { tools: names } }, toolScope: { deny: ["mcp:composio:*", "mcp:own_apps:*"] } })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "hello" })).status).toBe(202);
      // The engine is launched after the notice is written, so its launch settles the question.
      const launched = await readJsonFileWhenReady<{ mcpConfig?: { mcpServers?: Record<string, unknown> } }>(fakeClaudeDump, 15_000);
      expect(Object.keys(launched.mcpConfig?.mcpServers ?? {})).not.toContain("composio");
      const messages = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages;
      expect(messages.filter((message: { tool?: { name?: string } }) => message.tool?.name?.includes("app allowlist is too large"))).toEqual([]);
    } finally {
      if (botId) {
        await api("POST", `/api/bots/${botId}/interrupt`, {}).catch(() => undefined);
        await api("DELETE", `/api/bots/${botId}`).catch(() => undefined);
      }
      rmSync(fakeClaudeDump, { force: true });
      await api("PUT", "/api/config", { composio: { apiKey: "" } });
    }
  });

  it("serves the grant editor's tool inventory grouped by service", async () => {
    // Broker mode: clear any project key an earlier test left behind.
    expect((await api("PUT", "/api/config", { composio: { apiKey: "" } })).status).toBe(200);
    const response = await api("GET", "/api/connectors/tools");
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      configured: true,
      services: {
        gmail: [
          { name: "GMAIL_FETCH_EMAILS", description: "Fetch emails" },
          { name: "GMAIL_SEND_EMAIL", description: "Send an email" },
        ],
        slack: [{ name: "SLACK_POST_MESSAGE", description: "a".repeat(240) }],
        // Email's and iCloud Calendar's tools are listed wherever they can be connected here, so grants can be set before connecting.
        email: EMAIL_TOOLS.map(({ name, description }) => ({ name, description })),
        icloudcalendar: ICLOUD_CALENDAR_TOOLS.map(({ name, description }) => ({ name, description })),
      },
    });
  });

  it.skipIf(process.platform === "win32")("stores the credentials file with owner-only permissions", () => {
    expect(statSync(join(home, ".openmausbot", "config.json")).mode & 0o777).toBe(0o600);
  });

  it("stores and echoes the user profile (not write-only, unlike keys)", async () => {
    const put = await api("PUT", "/api/config", { profile: { name: "Ada Lovelace", email: "Ada@Example.com" } });
    expect(put.status).toBe(200);
    expect(put.body.profile).toEqual({ name: "Ada Lovelace", email: "Ada@Example.com", aboutMe: "" });

    const after = await api("GET", "/api/config");
    expect(after.body.profile).toEqual({ name: "Ada Lovelace", email: "Ada@Example.com", aboutMe: "" });
  });

  it("creates an independent webhook, accepts a delivery, deduplicates it, and rotates its secret", async () => {
    const bots = await api("GET", "/api/bots");
    const created = await api("POST", "/api/webhooks", {
      name: "Incoming build",
      prompt: "Review the incoming build event",
      botId: bots.body.bots[0].id,
      runOn: "maus",
    });
    expect(created.status).toBe(201);
    expect(created.body.ingress).toMatchObject({ available: true, baseUrl: WEBHOOK_BASE });
    expect(created.body.credential.url).toMatch(new RegExp(`^${WEBHOOK_BASE}/hooks/wh_`));

    const listed = await api("GET", "/api/webhooks");
    expect(listed.body.webhooks).toHaveLength(1);
    expect(listed.body.attempts).toEqual([]);
    expect(JSON.stringify(listed.body)).not.toContain(created.body.credential.secret);

    const deliver = () => fetch(created.body.credential.url, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "build-42" },
      body: JSON.stringify({ status: "failed", build: 42 }),
    });
    const first = await deliver();
    expect(first.status).toBe(202);
    const accepted = await first.json() as { runId: string; accepted: boolean; duplicate: boolean };
    expect(accepted).toMatchObject({ accepted: true, duplicate: false });
    const retry = await deliver();
    expect(retry.status).toBe(202);
    expect(await retry.json()).toMatchObject({ accepted: true, duplicate: true, runId: accepted.runId });

    const afterDelivery = await api("GET", "/api/webhooks");
    expect(afterDelivery.body.attempts.map((attempt: { outcome: string }) => attempt.outcome)).toEqual(["accepted", "duplicate"]);

    const receipts = await api("GET", "/api/routines");
    expect(receipts.body.runs.find((run: { id: string }) => run.id === accepted.runId)).toMatchObject({
      triggerSource: "webhook",
      deliveryId: "build-42",
      routineName: "Incoming build",
    });

    const rotated = await api("POST", `/api/webhooks/${created.body.webhook.id}/rotate`);
    expect(rotated.status).toBe(200);
    expect(rotated.body.credential.url).not.toBe(created.body.credential.url);
    expect((await deliver()).status).toBe(401);

    expect((await api("DELETE", `/api/webhooks/${created.body.webhook.id}`)).status).toBe(200);
    expect((await api("GET", "/api/webhooks")).body.webhooks).toHaveLength(0);
    if (process.platform !== "win32") {
      expect(statSync(join(home, ".openmausbot", "webhooks.json")).mode & 0o777).toBe(0o600);
    }
  });

  it("stores a DeepSeek key write-only and reports it configured", async () => {
    const put = await api("PUT", "/api/config", { deepseek: { key: "ds-secret" } });
    expect(put.status).toBe(200);
    expect(put.body.deepseek).toEqual({ configured: true });
    expect(JSON.stringify(put.body)).not.toContain("ds-secret");

    const after = await api("GET", "/api/config");
    expect(after.body.deepseek).toEqual({ configured: true });
    expect(JSON.stringify(after.body)).not.toContain("ds-secret");
  });

  it("stores OpenCode Go credentials as a configured-only status", async () => {
    const put = await api("PUT", "/api/config", { opencodeGo: { apiKey: "opencode-secret" } });
    expect(put.status).toBe(200);
    expect(put.body.opencodeGo).toEqual({ configured: true, last4: "cret", providerKeys: [] });
    expect(JSON.stringify(put.body)).not.toContain("opencode-secret");

    const after = await api("GET", "/api/config");
    expect(after.body.opencodeGo).toEqual({ configured: true, last4: "cret", providerKeys: [] });
    expect(JSON.stringify(after.body)).not.toContain("opencode-secret");
  });

  it("stores the avatar image key as configured-only status", async () => {
    try {
      const put = await api("PUT", "/api/config", { imageGen: { key: "sk-image-secret" } });
      expect(put.status).toBe(200);
      expect(put.body.imageGen).toMatchObject({ provider: "openai", configured: true, openaiConfigured: true });
      expect(JSON.stringify(put.body)).not.toContain("sk-image-secret");

      const after = await api("GET", "/api/config");
      expect(after.body.imageGen).toMatchObject({ provider: "openai", configured: true, openaiConfigured: true });
      expect(JSON.stringify(after.body)).not.toContain("sk-image-secret");
    } finally {
      await api("PUT", "/api/config", { imageGen: { key: "" } });
    }
  });

  it("keeps avatar providers and externally stored image credentials separate", async () => {
    try {
      const saved = await api("PUT", "/api/config?secretStorage=external", {
        imageGen: { provider: "custom", key: "openai-avatar-fixture", customApiKey: "custom-avatar-fixture",
          customUrl: "http://127.0.0.1:4321/v1/images/generations", customModel: "local/image" },
      });
      expect(saved.status).toBe(200);
      expect(saved.body.imageGen).toEqual({ provider: "custom", configured: true, model: "local/image",
        primary: { provider: "custom", model: "local/image", configured: true }, fallback: null, ready: true, auto: false, maxPerTurn: 4,
        customUrl: "http://127.0.0.1:4321/v1", customModel: "local/image",
        openaiConfigured: true, xaiConfigured: false, customKeyConfigured: true, geminiConfigured: false, openrouterConfigured: false,
        connections: { openai: false, gemini: false, openrouter: false, xai: false, modelgo: false } });
      for (const secret of ["openai-avatar-fixture", "custom-avatar-fixture"]) {
        expect(JSON.stringify(saved.body)).not.toContain(secret);
        expect(readFileSync(join(home, ".openmausbot", "config.json"), "utf8")).not.toContain(secret);
      }
      const disk = JSON.parse(readFileSync(join(home, ".openmausbot", "config.json"), "utf8"));
      expect(disk.imageGen).toMatchObject({ key: "", customApiKey: "", primary: { provider: "custom" }, customModel: "local/image" });

      const preset = await api("PUT", "/api/config", { imageGen: { provider: "openai" } });
      expect(preset.body.imageGen).toMatchObject({ provider: "openai", configured: true, customKeyConfigured: true });
      const keyless = await api("PUT", "/api/config", { imageGen: { provider: "custom", customApiKey: "" } });
      expect(keyless.body.imageGen).toMatchObject({ provider: "custom", configured: true, customKeyConfigured: false,
        customUrl: "http://127.0.0.1:4321/v1", customModel: "local/image" });

      const invalid = await api("PUT", "/api/config", { imageGen: { customUrl: "https://user:private@router.example/v1" } });
      expect(invalid.status).toBe(400);
      expect(JSON.stringify(invalid.body)).not.toContain("private");
      expect((await api("GET", "/api/config")).body.imageGen).toMatchObject({ configured: true, customUrl: "http://127.0.0.1:4321/v1" });
    } finally {
      await api("PUT", "/api/config", { imageGen: { provider: "openai", key: "", customApiKey: "", customUrl: "", customModel: "" } });
    }
  });

  it("rejects a non-string OpenCode Go API key", async () => {
    const bad = await api("PUT", "/api/config", { opencodeGo: { apiKey: 123 } });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toContain("opencodeGo.apiKey");

    const array = await api("PUT", "/api/config", { opencodeGo: [] });
    expect(array.status).toBe(400);
    expect(array.body.error).toContain("opencodeGo");
  });

  it("never hands a client the provider session cursors", async () => {
    const listed = await api("GET", "/api/bots");
    for (const bot of listed.body.bots) {
      expect(bot).not.toHaveProperty("resumeCursors");
      for (const task of bot.tasks ?? []) expect(task).not.toHaveProperty("resumeCursors");
    }

    const created = await api("POST", "/api/bots");
    const botId = created.body.bot.id;
    try {
      expect(created.body.bot).not.toHaveProperty("resumeCursors");
      const patched = await api("PATCH", `/api/bots/${botId}`, { name: "Cursorless" });
      expect(patched.body.bot).not.toHaveProperty("resumeCursors");

      const task = await api("POST", `/api/bots/${botId}/tasks`, {});
      expect(task.body.bot).not.toHaveProperty("resumeCursors");
      for (const t of task.body.bot.tasks ?? []) expect(t).not.toHaveProperty("resumeCursors");
      expect(task.body.task).not.toHaveProperty("resumeCursors");
      const renamed = await api("PATCH", `/api/bots/${botId}/tasks/${task.body.task.threadId}`, {
        title: "Cursorless task",
      });
      expect(renamed.body.task).not.toHaveProperty("resumeCursors");

      const stream = await openSse(`${BASE}/api/events`);
      try {
        await api("PATCH", `/api/bots/${botId}`, { unread: true });
        const frame = await stream.until((f) => f.kind === "bot");
        expect(frame.bot).not.toHaveProperty("resumeCursors");
        expect(JSON.stringify(frame)).not.toContain("resumeCursors");
      } finally {
        stream.close();
      }
    } finally {
      await api("DELETE", `/api/bots/${botId}`);
    }
  });

  it("validates the event inspector limit at the HTTP boundary", async () => {
    const bot = (await api("GET", "/api/bots")).body.bots[0];
    for (const value of ["nope", "0", "-1", "1.5", "Infinity"]) {
      const response = await api("GET", `/api/threads/${bot.threadId}/events?limit=${value}`);
      expect(response.status).toBe(400);
      expect(response.body.error).toContain("positive whole number");
    }
    const ok = await api("GET", `/api/threads/${bot.threadId}/events?limit=1`);
    expect(ok.status).toBe(200);
    expect(Array.isArray(ok.body.entries)).toBe(true);
    expect(ok.body.total).toEqual({ runtime: expect.any(Number), native: expect.any(Number) });
  });

  it("404s unknown routes with the route in the error", async () => {
    const res = await api("GET", "/api/definitely-not-a-route");
    expect(res.status).toBe(404);
    expect(res.body.error).toContain("/api/definitely-not-a-route");
  });
});

describe("section context API", () => {
  it("keeps user-managed briefs isolated by live section and clears them explicitly", async () => {
    const work = (await api("POST", "/api/bots")).body.bot;
    const personal = (await api("POST", "/api/bots")).body.bot;
    try {
      await api("PATCH", `/api/bots/${work.id}`, { section: "Work" });
      await api("PATCH", `/api/bots/${personal.id}`, { section: "Personal" });

      const saved = await api("PUT", "/api/section-context?section=Work", { text: "# Goals\n- Ship Friday" });
      expect(saved.status).toBe(200);
      expect(saved.body).toMatchObject({ section: "Work", label: "Work", text: "# Goals\n- Ship Friday" });
      expect(saved.body.updatedAt).toEqual(expect.any(Number));

      const read = await api("GET", "/api/section-context?section=%20Work%20");
      expect(read.body.text).toBe("# Goals\n- Ship Friday");
      expect((await api("GET", "/api/section-context?section=Personal")).body.text).toBe("");
      expect((await api("GET", "/api/section-context?section=")).body.label).toBe("General");

      const cleared = await api("PUT", "/api/section-context?section=Work", { text: "  " });
      expect(cleared.body).toMatchObject({ text: "", updatedAt: null });
      expect((await api("GET", "/api/section-context?section=Work")).body.text).toBe("");
    } finally {
      await api("DELETE", `/api/bots/${work.id}`);
      await api("DELETE", `/api/bots/${personal.id}`);
    }
  });

  it("rejects missing, unknown, invalid, and oversized section context writes", async () => {
    expect((await api("GET", "/api/section-context")).status).toBe(400);
    expect((await api("PUT", "/api/section-context?section=Missing", { text: "x" })).status).toBe(404);
    expect((await api("PUT", "/api/section-context?section=", { text: 7 })).status).toBe(400);
    const oversized = await api("PUT", "/api/section-context?section=", { text: "x".repeat(24_001) });
    expect(oversized.status).toBe(400);
    expect(oversized.body.error).toContain("24KB");
  });
});
