// Part 7 of the server's HTTP API suite; the fixture (one server per file) is server/testing/index-fixture.ts.
import { spawn } from "node:child_process";
import { request as httpRequest } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { openSse } from "./testing/sse.ts";
import { type PhoneSecretContext } from "./phone-secret.ts";
import { BASE, FAKE_CLAUDE_CLI, PHONE_SECRET_TEST_IDENTITY, ROOT, SERVER_DIR, TEST_CAPABILITY_KEY, api, chiefRoomRequest, delayedJsonBody, drainSharedServer, expectStoppedTestServerCleanly, fakeClaudeDump, home, mintTestCapability, readJsonFileWhenReady, releaseTurn, sealPhoneSecretForTest, useIndexServer, waitForIsolatedServer } from "./testing/index-fixture.ts";
useIndexServer();

describe("harness HTTP API", () => {
  afterEach(drainSharedServer);

  it("answers a sign-in finished while its turn still runs once that turn ends, and never after a Stop", async () => {
    let botId: string | undefined;
    try {
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        computer: "browser",
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      const busy = () => api("GET", "/api/bots?messages=0").then(({ body }) => body.bots
        .find((candidate: { id: string }) => candidate.id === bot.id)?.busy);
      const card = async (id: string) => (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages
        .find((message: { id: string }) => message.id === id)?.signIn;
      const turn = async (text: string) => {
        rmSync(fakeClaudeDump, { force: true });
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { text })).status).toBe(202);
        await readJsonFileWhenReady(fakeClaudeDump);
        rmSync(fakeClaudeDump, { force: true });
        const token = await mintTestCapability(BASE, bot.id, bot.threadId);
        const requested = await fetch(`${BASE}/api/internal/request-sign-in`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, site: "example.com" }),
        });
        expect(requested.status).toBe(201);
        return ((await requested.json()) as { messageId: string }).messageId;
      };
      const done = (id: string) => api("POST", `/api/bots/${bot.id}/sign-in-cards/${id}/done`, { threadId: bot.threadId });

      const messageId = await turn("keep working on the dashboard");
      expect(await done(messageId)).toMatchObject({ status: 200, body: { done: true, resumed: false } });
      await new Promise((resolve) => setTimeout(resolve, 750));
      expect(existsSync(fakeClaudeDump)).toBe(false);
      expect(await card(messageId)).toMatchObject({ done: true });
      expect((await card(messageId)).resumed).toBeUndefined();
      await releaseTurn(bot.id);
      const resumed = await readJsonFileWhenReady<{ prompt: unknown }>(fakeClaudeDump, 10_000);
      expect(JSON.stringify(resumed.prompt)).toContain("the person finished signing in to example.com");
      await expect.poll(async () => (await card(messageId)).resumed).toBe(true);
      expect((await api("POST", `/api/bots/${bot.id}/interrupt`)).status).toBe(200);
      await expect.poll(busy, { timeout: 10_000 }).toBe(false);

      const stoppedId = await turn("keep working on the dashboard again");
      expect((await api("POST", `/api/bots/${bot.id}/interrupt`)).status).toBe(200);
      await expect.poll(busy, { timeout: 10_000 }).toBe(false);
      expect(await done(stoppedId)).toMatchObject({ status: 200, body: { done: true, resumed: false } });
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(existsSync(fakeClaudeDump)).toBe(false);
      expect(await busy()).toBe(false);
      expect(await card(stoppedId)).toMatchObject({ done: true });
      expect((await card(stoppedId)).resumed).toBeUndefined();
    } finally {
      if (botId) await api("POST", `/api/bots/${botId}/interrupt`, {}).catch(() => undefined);
      if (botId) await api("DELETE", `/api/bots/${botId}`);
      rmSync(fakeClaudeDump, { force: true });
    }
  }, 60_000);

  it("saves a login from the sign-in card for its site, resumes the bot to fill it, and never hands the password back", async () => {
    // Obvious fakes only.
    const password = "fake-card-Passw0rd!";
    const twoFactorKey = "JBSWY3DPEHPK3PXP";
    let botId: string | undefined;
    let loginId: string | undefined;
    const answers: string[] = [];
    try {
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        computer: "browser",
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
      })).status).toBe(200);
      rmSync(fakeClaudeDump, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "fetch the invoices" })).status).toBe(202);
      await readJsonFileWhenReady(fakeClaudeDump);
      rmSync(fakeClaudeDump, { force: true });
      const token = await mintTestCapability(BASE, bot.id, bot.threadId);
      const requested = await fetch(`${BASE}/api/internal/request-sign-in`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, site: "https://accounts.example.com/login", reason: "The invoices are behind a login." }),
      });
      expect(requested.status).toBe(201);
      const { messageId } = await requested.json() as { messageId: string };
      await releaseTurn(bot.id);
      const save = async (body: unknown) => {
        const response = await api("POST", `/api/bots/${bot.id}/sign-in-cards/${messageId}/save-login`, body);
        answers.push(JSON.stringify(response.body));
        return response;
      };
      const card = async () => (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages
        .find((message: { id: string }) => message.id === messageId);

      expect(await save({ threadId: bot.threadId, username: "alice@example.com", password, totp: "not a key" }))
        .toMatchObject({ status: 400, body: { error: expect.stringContaining("2FA key is not valid") } });
      expect(await save({ threadId: bot.threadId, username: "alice@example.com", password: "" })).toMatchObject({ status: 400 });
      expect((await card()).signIn.done).toBeUndefined();
      expect((await api("GET", "/api/logins")).body.logins).toEqual([]);

      rmSync(fakeClaudeDump, { force: true });
      expect(await save({ threadId: bot.threadId, username: "alice@example.com", password, totp: twoFactorKey }))
        .toMatchObject({ status: 200, body: { done: true, resumed: true, saved: true, site: "example.com" } });
      const resumed = await readJsonFileWhenReady<{ prompt: unknown }>(fakeClaudeDump);
      expect(JSON.stringify(resumed.prompt)).toContain("the person saved a login for example.com. Open its login page in your browser and call fill_login there");
      expect((await card()).signIn).toMatchObject({ done: true, savedLogin: "example.com", resumed: true });
      expect((await save({ threadId: bot.threadId, username: "bob", password: "fake-other-pass" })).status).toBe(409);

      const listed = await api("GET", "/api/logins");
      answers.push(JSON.stringify(listed.body));
      expect(listed.body.logins).toEqual([expect.objectContaining({
        site: "example.com", hosts: ["accounts.example.com"], exactHost: false, username: "alice@example.com", hasTotp: true, source: "card", bots: [bot.id],
      })]);
      loginId = listed.body.logins[0].id;
      expect(listed.body.onePassword).toEqual({ connected: false });

      const transcript = JSON.stringify((await api("GET", `/api/threads/${bot.threadId}/messages`)).body);
      const sealed = readFileSync(join(home, ".openmausbot", "logins.json.enc"));
      for (const secret of [password, twoFactorKey]) {
        for (const answer of answers) expect(answer).not.toContain(secret);
        expect(transcript).not.toContain(secret);
        expect(JSON.stringify(resumed.prompt)).not.toContain(secret);
        expect(sealed.includes(Buffer.from(secret))).toBe(false);
      }
      expect((await api("POST", `/api/bots/${bot.id}/interrupt`)).status).toBe(200);
    } finally {
      if (loginId) await api("DELETE", `/api/logins/${loginId}`);
      if (botId) await api("POST", `/api/bots/${botId}/interrupt`, {}).catch(() => undefined);
      if (botId) await api("DELETE", `/api/bots/${botId}`);
      rmSync(fakeClaudeDump, { force: true });
    }
  }, 60_000);

  it("fill_login answers where it cannot reach with a status that sends the bot to request_sign_in", async () => {
    let botId: string | undefined;
    try {
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      const fill = async () => {
        const token = await mintTestCapability(BASE, bot.id, bot.threadId);
        const response = await fetch(`${BASE}/api/internal/fill-login`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId }),
        });
        expect(response.status).toBe(200);
        return await response.json() as { ok: boolean; text: string };
      };
      expect(await fill()).toEqual({ ok: false, text: "fill_login works in the built-in browser, and this conversation has none. Call request_sign_in instead." });
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "local" })).status).toBe(200);
      const onScreen = await fill();
      expect(onScreen.ok).toBe(false);
      expect(onScreen.text).toContain("On the screen of this computer it cannot prove which site a box belongs to, so it never types one there");
      expect(onScreen.text).toContain("Call request_sign_in so the person signs in on this computer.");
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "browser" })).status).toBe(200);
      const inBrowser = await fill();
      expect(inBrowser.ok).toBe(false);
      expect(inBrowser.text).toContain("request_sign_in");
    } finally {
      if (botId) await api("DELETE", `/api/bots/${botId}`);
    }
  });

  it("refuses a sign-in request where nothing names a place to sign in", async () => {
    let botId: string | undefined;
    try {
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      const token = await mintTestCapability(BASE, bot.id, bot.threadId);
      const response = await fetch(`${BASE}/api/internal/request-sign-in`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, site: "example.com" }),
      });
      expect(response.status).toBe(409);
      expect((await response.json() as { error: string }).error).toMatch(/no browser or computer/);
      const messages = (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages;
      expect(messages.some((message: { kind: string }) => message.kind === "signin")).toBe(false);
    } finally {
      if (botId) await api("DELETE", `/api/bots/${botId}`);
    }
  });

  it("supersedes an earlier pending credential card when the same key is asked for again", async () => {
    let botId: string | undefined;
    try {
      expect((await api("PUT", "/api/config", { box: { token: "" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      const token = await mintTestCapability(BASE, bot.id, bot.threadId);
      const request = (reason: string) => fetch(`${BASE}/api/internal/request-credential`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          fromBotId: bot.id,
          fromThreadId: bot.threadId,
          credentialId: "openaiImageApiKey",
          reason,
        }),
      });

      const first = await request("needed for the first task");
      expect(first.status).toBe(201);
      const firstCard = (await first.json()) as { messageId: string };
      const second = await request("needed for the second task");
      expect(second.status).toBe(201);
      const secondCard = (await second.json()) as { messageId: string };
      expect(secondCard.messageId).not.toBe(firstCard.messageId);

      const state = (await api("GET", "/api/bots?messages=20")).body.bots
        .find((candidate: { id: string }) => candidate.id === bot.id);
      const card = (id: string) => state?.messages
        .find((message: { id: string }) => message.id === id);
      expect(card(firstCard.messageId)?.secret).toMatchObject({ superseded: true });
      expect(card(secondCard.messageId)?.secret?.superseded).toBeUndefined();

      const stale = await api("POST", `/api/bots/${bot.id}/secret-cards/${firstCard.messageId}/dismiss`, {
        threadId: bot.threadId,
      });
      expect(stale.status).toBe(409);
      expect(stale.body.error).toMatch(/superseded by a newer one/i);
      const fresh = await api("POST", `/api/bots/${bot.id}/secret-cards/${secondCard.messageId}/dismiss`, {
        threadId: bot.threadId,
      });
      expect(fresh).toMatchObject({ status: 200, body: { dismissed: true } });
    } finally {
      if (botId) await api("DELETE", `/api/bots/${botId}`);
      await api("PUT", "/api/config", { box: { token: "" } });
    }
  });

  it("leaves the earlier pending credential card actionable when the fresh card append fails", async () => {
    let botId: string | undefined;
    try {
      expect((await api("PUT", "/api/config", { box: { token: "" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      const token = await mintTestCapability(BASE, bot.id, bot.threadId);
      // The held lock stalls the server's event loop for SQLite's 5 s busy timeout, as long as Node's 5 s keep-alive
      // timeout, so the server closes every idle pooled connection as it wakes, racing a request sent on one (ECONNRESET).
      const unpooled = (method: string, path: string, headers: Record<string, string> = {}, body?: string) =>
        new Promise<{ status: number; body: any }>((resolve, reject) => {
          const sent = httpRequest(`${BASE}${path}`, { method, agent: false, headers }, (response) => {
            let text = "";
            response.setEncoding("utf8");
            response.on("data", (chunk) => { text += chunk; });
            response.on("end", () => resolve({ status: response.statusCode ?? 0, body: text ? JSON.parse(text) : null }));
          });
          sent.on("error", reject);
          sent.end(body);
        });
      const request = (reason: string) => unpooled("POST", "/api/internal/request-credential",
        { authorization: `Bearer ${token}`, "content-type": "application/json" },
        JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId, credentialId: "openaiImageApiKey", reason }));

      const first = await request("needed for the first task");
      expect(first.status).toBe(201);
      const firstCard = first.body as { messageId: string };

      // A second connection holds the database write lock, so the fresh card's append fails mid-request. It waits for
      // a write the harness may still be finishing from the first card instead of failing at once.
      const lockDb = new DatabaseSync(join(home, ".openmausbot", "messages.db"), { timeout: 5_000 });
      lockDb.exec("BEGIN IMMEDIATE");
      try {
        const failed = await request("needed for the second task");
        expect(failed.status).toBeGreaterThanOrEqual(500);
      } finally {
        lockDb.exec("COMMIT");
        lockDb.close();
      }

      const card = async (id: string) => (await unpooled("GET", "/api/bots?messages=20")).body.bots
        .find((candidate: { id: string }) => candidate.id === bot.id)?.messages
        .find((message: { id: string }) => message.id === id);
      expect((await card(firstCard.messageId))?.secret?.superseded).toBeUndefined();

      const third = await request("needed for the third task");
      expect(third.status).toBe(201);
      const thirdCard = third.body as { messageId: string };
      expect((await card(firstCard.messageId))?.secret).toMatchObject({ superseded: true });
      expect((await card(thirdCard.messageId))?.secret?.superseded).toBeUndefined();
    } finally {
      if (botId) await api("DELETE", `/api/bots/${botId}`);
      await api("PUT", "/api/config", { box: { token: "" } });
    }
  });

  it("keeps credential-card ownership stable while an encrypted phone save is in flight", async () => {
    const isolatedHome = mkdtempSync(join(tmpdir(), "omb-phone-secret-races-"));
    const isolatedData = join(isolatedHome, ".openmausbot");
    const isolatedStatic = join(isolatedHome, "static");
    const isolatedGate = join(isolatedHome, "credential-gate");
    const isolatedPort = await freePortBlock([0, 1]);
    const isolatedDump = join(isolatedHome, "fake-claude-dump.json");
    const releaseFile = join(isolatedGate, "release");
    mkdirSync(join(isolatedStatic, "assets"), { recursive: true });
    mkdirSync(isolatedData, { recursive: true });
    mkdirSync(isolatedGate, { recursive: true });
    writeFileSync(join(isolatedStatic, "index.html"), "<!doctype html><title>Phone secret race test</title>");
    writeFileSync(join(isolatedStatic, "assets", "smoke.css"), "body{}");
    writeFileSync(join(isolatedData, "config.json"), JSON.stringify({
      instances: {
        claude: { driver: "claudeAgent", displayName: "Fixture Claude", config: { cli: FAKE_CLAUDE_CLI } },
      },
    }));

    // Models Electron's private utility-process bridge: both saves pause after decryption, before the config commit.
    const desktopPrelude = `data:text/javascript,${encodeURIComponent(`
      const { existsSync, writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const identity = ${JSON.stringify(PHONE_SECRET_TEST_IDENTITY)};
      const gate = ${JSON.stringify(isolatedGate)};
      const release = ${JSON.stringify(releaseFile)};
      const { EventEmitter } = await import("node:events");
      const messages = new EventEmitter();
      let saves = Promise.resolve();
      const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      Object.defineProperty(process, "parentPort", {
        value: {
          on(event, callback) {
            if (event !== "message") return;
            messages.on(event, callback);
            queueMicrotask(() => callback({ data: identity }));
          },
          postMessage(message) {
            if (message?.type !== "openmausbot:phone-secret-save") return;
            writeFileSync(join(gate, message.requestId + ".started"), message.target);
            saves = saves.then(async () => {
              while (!existsSync(release)) await delay(10);
              try {
                const patch = message.target === "openaiImageApiKey"
                  ? { imageGen: { key: message.value } }
                  : null;
                if (!patch) throw new Error("unsupported test credential target");
                const response = await fetch(
                  "http://127.0.0.1:" + process.env.OMB_PORT + "/api/config?secretStorage=external",
                  {
                    method: "PUT",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(patch),
                  },
                );
                const body = await response.json().catch(() => null);
                if (!response.ok) throw new Error(body?.error || "credential config failed");
                messages.emit("message", { data: {
                  type: "openmausbot:phone-secret-save-result",
                  requestId: message.requestId,
                  ok: true,
                } });
              } catch (error) {
                messages.emit("message", { data: {
                  type: "openmausbot:phone-secret-save-result",
                  requestId: message.requestId,
                  ok: false,
                  error: error instanceof Error ? error.message : String(error),
                } });
              }
            });
          },
        },
      });
    `)}`;
    let isolatedStderr = "";
    const isolatedChild = spawn(
      process.execPath,
      ["--import", desktopPrelude, join(SERVER_DIR, "index.ts")],
      {
        cwd: ROOT,
        env: {
          ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
          ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
          ...(process.env.NODE_COMPILE_CACHE ? { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE } : {}),
          HOME: isolatedHome,
          USERPROFILE: isolatedHome,
          OMB_PORT: String(isolatedPort),
          OMB_WEBHOOK_PORT: String(isolatedPort + 1),
          OMB_STATIC_DIR: isolatedStatic,
          FAKE_CLAUDE_MODE: "hang",
          FAKE_CLAUDE_DUMP: isolatedDump,
          OMB_TEST_INTERNAL_CAPABILITY_KEY: TEST_CAPABILITY_KEY,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    isolatedChild.stderr!.on("data", (chunk) => (isolatedStderr += chunk));
    const isolatedApi = async (method: string, path: string, body?: unknown): Promise<{
      status: number;
      body: any;
    }> => {
      const response = await fetch(`http://127.0.0.1:${isolatedPort}${path}`, {
        method,
        headers: body ? { "content-type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: response.status, body: await response.json() };
    };
    const requestCredential = async (
      botId: string,
      threadId: string,
    ): Promise<{ messageId: string }> => {
      const token = await mintTestCapability(`http://127.0.0.1:${isolatedPort}`, botId, threadId);
      const response = await fetch(`http://127.0.0.1:${isolatedPort}/api/internal/request-credential`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          fromBotId: botId,
          fromThreadId: threadId,
          credentialId: "openaiImageApiKey",
          reason: "needed for this task",
        }),
      });
      expect(response.status).toBe(201);
      return response.json() as Promise<{ messageId: string }>;
    };
    const provideRequests: Array<Promise<Response>> = [];
    const earlyProvisionStatuses: number[] = [];

    try {
      await waitForIsolatedServer(isolatedChild, isolatedPort, () => isolatedStderr);
      const createBot = async () => (await isolatedApi("POST", "/api/bots", {
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
        requireAvailableModel: true,
      })).body.bot;
      const direct = await createBot();
      const channelOwner = await createBot();
      const channelPeer = await createBot();
      expect((await isolatedApi("PATCH", `/api/bots/${channelPeer.id}`, { chiefOfStaff: true })).status).toBe(200);
      const roomChiefToken = await mintTestCapability(`http://127.0.0.1:${isolatedPort}`, channelPeer.id, channelPeer.threadId);

      const directOriginalThread = direct.threadId as string;
      const directAlternate = await isolatedApi("POST", `/api/bots/${direct.id}/tasks`, { title: "Alternate" });
      expect(directAlternate.status).toBe(201);
      expect((await isolatedApi(
        "POST",
        `/api/bots/${direct.id}/tasks/${directOriginalThread}`,
      )).status).toBe(200);

      const group = (await isolatedApi("POST", "/api/groups", {
        name: "Credential ownership",
        memberIds: [channelOwner.id, channelPeer.id],
        setup: { bulletin: "", defaultResponder: { kind: "member", botId: channelOwner.id } },
      })).body.group;
      const groupOriginalThread = group.threadId as string;
      const groupAlternate = await isolatedApi("POST", `/api/groups/${group.id}/tasks`, { title: "Alternate" });
      expect(groupAlternate.status).toBe(201);
      expect((await isolatedApi(
        "POST",
        `/api/groups/${group.id}/tasks/${groupOriginalThread}`,
      )).status).toBe(200);

      expect((await isolatedApi(
        "POST",
        `/api/bots/${direct.id}/messages`,
        { text: "request a private key" },
      )).status).toBe(202);
      await readJsonFileWhenReady(isolatedDump);
      const directRequest = await requestCredential(direct.id, directOriginalThread);
      expect((await isolatedApi("POST", `/api/bots/${direct.id}/interrupt`, {})).status).toBe(200);
      await expect.poll(async () => {
        const state = (await isolatedApi("GET", "/api/bots?messages=0")).body;
        return state.bots.find((bot: { id: string }) => bot.id === direct.id)?.busy;
      }).toBe(false);
      expect((await isolatedApi("POST", `/api/groups/${group.id}/messages`, { text: "request a private key in the room" })).status).toBe(202);
      await expect.poll(async () => (await isolatedApi("GET", "/api/bots?messages=0")).body.groups
        .find((candidate: { id: string }) => candidate.id === group.id)?.busyBotId, { timeout: 10_000 }).toBe(channelOwner.id);
      const groupRequest = await requestCredential(channelOwner.id, groupOriginalThread);
      expect((await isolatedApi("POST", `/api/groups/${group.id}/interrupt`, {})).status).toBe(200);
      await expect.poll(async () => {
        const state = (await isolatedApi("GET", "/api/bots?messages=0")).body;
        return {
          working: state.groups.find((candidate: { id: string }) => candidate.id === group.id)?.working,
          busy: state.bots.find((bot: { id: string }) => bot.id === channelOwner.id)?.busy,
        };
      }, { timeout: 10_000 }).toEqual({ working: false, busy: false });

      const state = (await isolatedApi("GET", "/api/bots?messages=20")).body;
      const directState = state.bots.find((bot: { id: string }) => bot.id === direct.id);
      const directCard = directState.messages.find(
        (message: { id: string }) => message.id === directRequest.messageId,
      );
      const directUser = directState.messages.find(
        (message: { role: string; text?: string }) => message.role === "user" && message.text === "request a private key",
      );
      const groupCard = state.groups
        .find((candidate: { id: string }) => candidate.id === group.id).messages
        .find((message: { id: string }) => message.id === groupRequest.messageId);
      expect(directCard?.secret?.requestKey).toEqual(expect.any(String));
      expect(directUser?.id).toEqual(expect.any(String));
      expect(groupCard).toMatchObject({ from: { botId: channelOwner.id } });

      const deviceId = "paired-phone";
      const directEnvelope = await sealPhoneSecretForTest({
        version: 1,
        keyId: PHONE_SECRET_TEST_IDENTITY.keyId,
        deviceId,
        botId: direct.id,
        threadId: directOriginalThread,
        messageId: directRequest.messageId,
        target: "openaiImageApiKey",
        requestKey: directCard.secret.requestKey,
      }, "sk-test-direct");
      const groupEnvelope = await sealPhoneSecretForTest({
        version: 1,
        keyId: PHONE_SECRET_TEST_IDENTITY.keyId,
        deviceId,
        botId: channelOwner.id,
        threadId: groupOriginalThread,
        messageId: groupRequest.messageId,
        target: "openaiImageApiKey",
        requestKey: groupCard.secret.requestKey,
      }, "sk-test-channel");
      const provide = (botId: string, messageId: string, envelope: PhoneSecretContext) => fetch(
        `http://127.0.0.1:${isolatedPort}/api/bots/${botId}/secret-cards/${messageId}/provide`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-openmausbot-companion": "1",
            "x-openmausbot-companion-device": deviceId,
          },
          body: JSON.stringify(Object.fromEntries(
            Object.entries(envelope).filter(([key]) => key !== "botId" && key !== "messageId"),
          )),
        },
      );
      // On a third bot, before any credential is configured, so the ownership fixtures below keep their cards.
      const raceBot = await createBot();
      const raceThread = raceBot.threadId as string;
      const supersededRequest = await requestCredential(raceBot.id, raceThread);
      const raceCard = async (messageId: string) => (await isolatedApi("GET", "/api/bots?messages=20")).body.bots
        .find((bot: { id: string }) => bot.id === raceBot.id).messages
        .find((message: { id: string }) => message.id === messageId);
      const supersededEnvelope = await sealPhoneSecretForTest({
        version: 1,
        keyId: PHONE_SECRET_TEST_IDENTITY.keyId,
        deviceId,
        botId: raceBot.id,
        threadId: raceThread,
        messageId: supersededRequest.messageId,
        target: "openaiImageApiKey",
        requestKey: (await raceCard(supersededRequest.messageId)).secret.requestKey,
      }, "sk-test-superseded");
      const supersededProvide = provide(raceBot.id, supersededRequest.messageId, supersededEnvelope);
      await expect.poll(() => readdirSync(isolatedGate).filter((name) => name.endsWith(".started")).length).toBe(1);
      const freshRequest = await requestCredential(raceBot.id, raceThread);
      writeFileSync(releaseFile, "release");
      const rejected = await supersededProvide;
      expect(rejected.status).toBe(409);
      expect(await rejected.json()).toMatchObject({ error: expect.stringMatching(/superseded by a newer one/i) });
      expect((await raceCard(supersededRequest.messageId)).secret).toMatchObject({ superseded: true });
      expect((await raceCard(supersededRequest.messageId)).secret.provided).not.toBe(true);
      const freshEnvelope = await sealPhoneSecretForTest({
        version: 1,
        keyId: PHONE_SECRET_TEST_IDENTITY.keyId,
        deviceId,
        botId: raceBot.id,
        threadId: raceThread,
        messageId: freshRequest.messageId,
        target: "openaiImageApiKey",
        requestKey: (await raceCard(freshRequest.messageId)).secret.requestKey,
      }, "sk-test-fresh-card");
      const freshProvide = await provide(raceBot.id, freshRequest.messageId, freshEnvelope);
      expect(freshProvide.status).toBe(200);
      expect(await freshProvide.json()).toEqual({ provided: true, resumed: false });
      // Hand the gate back: the ownership fixtures' saves must start held, with no started markers.
      for (const name of readdirSync(isolatedGate)) rmSync(join(isolatedGate, name));
      provideRequests.push(...[
        provide(direct.id, directRequest.messageId, directEnvelope),
        provide(channelOwner.id, groupRequest.messageId, groupEnvelope),
      ].map((request) => request.then((response) => {
        earlyProvisionStatuses.push(response.status);
        return response;
      })));
      await expect.poll(
        () => ({
          started: readdirSync(isolatedGate).filter((name) => name.endsWith(".started")).length,
          earlyProvisionStatuses,
        }),
        { timeout: 20_000 },
      ).toEqual({ started: 2, earlyProvisionStatuses: [] });

      const expectLocked = async (result: Promise<{ status: number; body: any }>) => {
        const response = await result;
        expect(response.status).toBe(409);
        expect(response.body.error).toMatch(/securely saving a credential/i);
      };
      await expectLocked(isolatedApi("POST", `/api/bots/${direct.id}/messages/${directUser.id}/edit`, {
        text: "rewind under the save",
      }));
      await expectLocked(isolatedApi("POST", `/api/bots/${direct.id}/active-branch`, {
        messageId: directRequest.messageId,
      }));
      await expectLocked(isolatedApi("POST", `/api/bots/${direct.id}/tasks`, { title: "Race" }));
      await expectLocked(isolatedApi(
        "POST",
        `/api/bots/${direct.id}/tasks/${directAlternate.body.task.threadId}`,
      ));
      await expectLocked(isolatedApi("DELETE", `/api/bots/${direct.id}/tasks/${directOriginalThread}`));
      await expectLocked(isolatedApi("DELETE", `/api/bots/${direct.id}`));

      await expectLocked(isolatedApi("POST", `/api/groups/${group.id}/tasks`, { title: "Race" }));
      await expectLocked(isolatedApi(
        "POST",
        `/api/groups/${group.id}/tasks/${groupAlternate.body.task.threadId}`,
      ));
      await expectLocked(isolatedApi("DELETE", `/api/groups/${group.id}/tasks/${groupOriginalThread}`));
      await expectLocked(isolatedApi("PATCH", `/api/groups/${group.id}`, {
        memberIds: [channelPeer.id],
      }));
      const chiefRosterChange = await chiefRoomRequest(`http://127.0.0.1:${isolatedPort}`, roomChiefToken, "manage-room", {
        roomId: group.id, action: "set_members", memberIds: [channelOwner.id, channelPeer.id],
      });
      expect(chiefRosterChange.status).toBe(409);
      expect(chiefRosterChange.body.error).toMatch(/securely saving a credential/i);
      await expectLocked(isolatedApi("DELETE", `/api/groups/${group.id}`));
      await expectLocked(isolatedApi("DELETE", `/api/bots/${channelOwner.id}`));
      await expectLocked(isolatedApi("DELETE", `/api/bots/${channelPeer.id}`));

      writeFileSync(releaseFile, "release");
      const completed = await Promise.all(provideRequests);
      for (const response of completed) expect(response.status).toBe(200);
      expect(await completed[0]!.json()).toEqual({ provided: true, resumed: false });
      expect(await completed[1]!.json()).toEqual({ provided: true, resumed: false });

      const exactRetry = await provide(direct.id, directRequest.messageId, directEnvelope);
      expect(exactRetry.status).toBe(200);
      expect(await exactRetry.json()).toEqual({ provided: true, resumed: false });
      const replacementEnvelope = await sealPhoneSecretForTest({
        version: 1,
        keyId: PHONE_SECRET_TEST_IDENTITY.keyId,
        deviceId,
        botId: direct.id,
        threadId: directOriginalThread,
        messageId: directRequest.messageId,
        target: "openaiImageApiKey",
        requestKey: directCard.secret.requestKey,
      }, "sk-test-replacement");
      const replacement = await provide(direct.id, directRequest.messageId, replacementEnvelope);
      expect(replacement.status).toBe(409);
      expect(await replacement.json()).toMatchObject({ error: expect.stringMatching(/already completed/i) });
    } finally {
      writeFileSync(releaseFile, "release");
      await Promise.allSettled(provideRequests);
      await waitForExit(isolatedChild, { signal: "SIGTERM" });
      await removeTempDir(isolatedHome);
    }
    expectStoppedTestServerCleanly(isolatedChild, isolatedStderr);
  }, 45_000);

  it("reports a failed routine once, not twice", async () => {
    // A routine reports through onDispatchError too, so this pins the count, not merely the presence.
    let botId: string | undefined;
    let routineId: string | undefined;
    let stream: Awaited<ReturnType<typeof openSse>> | undefined;
    try {
      expect((await api("PUT", "/api/config", { box: { token: "" } })).status).toBe(200);
      const bot = (await api("POST", "/api/bots")).body.bot;
      botId = bot.id;
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud" })).status).toBe(200);
      const created = await api("POST", "/api/routines", {
        name: "Cloud check",
        prompt: "look at the cloud desktop",
        target: "bot",
        botId: bot.id,
        runOn: "maus",
        enabled: true,
        schedule: { type: "daily", time: "10:00", weekdays: [1, 2, 3, 4, 5] },
      });
      expect(created.status).toBe(201);
      routineId = created.body.routine.id;
      stream = await openSse(`${BASE}/api/events`);
      await stream.until((frame) => frame.kind === "hello");
      expect((await api("POST", `/api/routines/${created.body.routine.id}/run`)).status).toBe(201);
      await stream.until(
        (frame) =>
          frame.kind === "notify" &&
          frame.notification?.kind === "routine-failed" &&
          frame.notification?.botId === bot.id,
        5_000,
      );
      const buzzes = stream.frames.filter(
        (frame: { kind?: string; notification?: { kind?: string; botId?: string } }) =>
          frame.kind === "notify" && frame.notification?.botId === bot.id,
      );
      expect(buzzes.map((frame: { notification: { kind: string } }) => frame.notification.kind)).toEqual([
        "routine-failed",
      ]);
    } finally {
      stream?.close();
      if (routineId) await api("DELETE", `/api/routines/${routineId}`);
      if (botId) await api("DELETE", `/api/bots/${botId}`);
      await api("PUT", "/api/config", { box: { token: "" } });
    }
  });

  it("creates a fully configured bot in one request and greets with its final name", async () => {
    const created = await api("POST", "/api/bots", {
      name: "  Pathfinder  ",
      title: "Researcher",
      description: "Maps the problem before acting.",
      section: "  Work  ",
      modelSelection: { instanceId: "  ghost  ", model: "  ghost-1  ", effort: "high" },
    });
    expect(created.status).toBe(201);
    const bot = created.body.bot;
    try {
      expect(bot).toMatchObject({
        name: "Pathfinder",
        title: "Researcher",
        description: "Maps the problem before acting.",
        section: "Work",
        modelSelection: { instanceId: "ghost", model: "ghost-1", effort: "high" },
      });
      expect(bot.messages[0].text).toContain("Pathfinder");
      expect(bot.messages[0].text).not.toContain("Maus");
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("opts MCP-style model writes into the current live catalog without narrowing general writes", async () => {
    const instances = (await api("GET", "/api/instances")).body.instances;
    const claude = instances.find((instance: { instanceId: string }) => instance.instanceId === "claude");
    expect(claude.snapshot.state).toBe("available");
    const customModel = `${claude.models.default}-custom`;
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const general = await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: customModel },
      });
      expect(general.status).toBe(200);
      expect(general.body.bot.modelSelection.model).toBe(customModel);

      const strictPatch = await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: customModel },
        requireAvailableModel: true,
      });
      expect(strictPatch.status).toBe(400);
      expect(strictPatch.body.error).toMatch(/not offered/i);

      const beforeIds = (await api("GET", "/api/bots?messages=0")).body.bots.map(
        (candidate: { id: string }) => candidate.id,
      );
      const strictCreate = await api("POST", "/api/bots", {
        name: "Should not exist",
        modelSelection: { instanceId: "claude", model: customModel },
        requireAvailableModel: true,
      });
      expect(strictCreate.status).toBe(400);
      const afterIds = (await api("GET", "/api/bots?messages=0")).body.bots.map(
        (candidate: { id: string }) => candidate.id,
      );
      expect(afterIds).toEqual(beforeIds);

      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        requireAvailableModel: "yes",
      })).status).toBe(400);
      expect((await api("POST", "/api/bots", {
        name: "Missing selection",
        requireAvailableModel: true,
      })).status).toBe(400);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("rejects incomplete model selections instead of persisting a broken bot", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    try {
      const missingModel = await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "ghost" },
      });
      expect(missingModel.status).toBe(400);
      expect(missingModel.body.error).toContain("modelSelection.model");

      const missingInstance = await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { model: "ghost-1" },
      });
      expect(missingInstance.status).toBe(400);
      expect(missingInstance.body.error).toContain("modelSelection.instanceId");

      const reread = (await api("GET", "/api/bots?messages=0")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      );
      expect(reread.modelSelection).toEqual(bot.modelSelection);
    } finally {
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("switches a bot's selected task without stopping its running task", async () => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    let runningTask = bot.threadId;
    try {
      const instances = (await api("GET", "/api/instances")).body.instances;
      const claude = instances.find((instance: { instanceId: string }) => instance.instanceId === "claude");
      expect(claude.snapshot.state).toBe("available");
      expect((await api("PATCH", `/api/bots/${bot.id}`, {
        modelSelection: { instanceId: "claude", model: claude.models.default },
      })).status).toBe(200);

      const originalTask = bot.threadId;
      const created = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Running task" });
      expect(created.status).toBe(201);
      runningTask = created.body.task.threadId;
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "keep running" })).status).toBe(202);

      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body.bots.find(
          (candidate: { id: string }) => candidate.id === bot.id,
        );
        return state?.busy;
      }).toBe(true);

      const switched = await api("POST", `/api/bots/${bot.id}/tasks/${originalTask}`);
      expect(switched.status).toBe(200);
      const current = (await api("GET", "/api/bots?messages=0")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      );
      expect(current.threadId).toBe(originalTask);
      expect(current.tasks.find((task: { threadId: string }) => task.threadId === runningTask)?.busy).toBe(true);
      expect(current.tasks.find((task: { threadId: string }) => task.threadId === originalTask)?.busy).toBe(false);
      expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: runningTask })).status).toBe(200);
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      )?.tasks.find((task: { threadId: string }) => task.threadId === runningTask)?.busy).toBe(false);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: runningTask });
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it.each(["tasks", "active-branch"])("rechecks bot state after a delayed body for %s", async (operation) => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const claude = (await api("GET", "/api/instances")).body.instances.find(
      (instance: { instanceId: string }) => instance.instanceId === "claude",
    );
    expect((await api("PATCH", `/api/bots/${bot.id}`, {
      modelSelection: { instanceId: "claude", model: claude.models.default },
    })).status).toBe(200);
    const before = (await api("GET", "/api/bots")).body.bots.find(
      (candidate: { id: string }) => candidate.id === bot.id,
    );
    const held = await delayedJsonBody("POST", `/api/bots/${bot.id}/${operation}`,
      operation === "tasks" ? { title: "Delayed task" } : { messageId: before.messages[0].id });
    try {
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "keep running" })).status).toBe(202);
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      )?.busy).toBe(true);
      const completed = await held.finish();
      const current = (await api("GET", "/api/bots")).body.bots.find(
        (candidate: { id: string }) => candidate.id === bot.id,
      );
      if (operation === "tasks") {
        expect(completed.status).toBe(201);
        expect(current.threadId).toBe(completed.body.task.threadId);
        expect(current.tasks).toHaveLength(before.tasks.length + 1);
        expect(completed.body.bot.modelSelection).toEqual(before.modelSelection);
        expect(completed.body.task.modelSelection).toEqual(before.modelSelection);
        expect(completed.body.task.busy).toBe(false);
      } else {
        expect(completed.status).toBe(409);
        expect(completed.body.error).toMatch(/working/i);
        expect(current.threadId).toBe(before.threadId);
        expect(current.tasks).toHaveLength(before.tasks.length);
      }
      expect(current.tasks.find((task: { threadId: string }) => task.threadId === before.threadId)?.busy).toBe(true);
      const running = (await api("GET", `/api/threads/${before.threadId}/messages`)).body;
      expect(running.activeLeafId).not.toBe(before.messages[0].id);
      expect(running.messages.some((message: { text?: string }) => message.text === "keep running")).toBe(true);
    } finally {
      held.close();
      await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: before.threadId });
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it.each(["POST", "PATCH"])("rechecks channel state after a delayed body for %s tasks", async (method) => {
    const bot = (await api("POST", "/api/bots")).body.bot;
    const claude = (await api("GET", "/api/instances")).body.instances.find(
      (instance: { instanceId: string }) => instance.instanceId === "claude",
    );
    expect((await api("PATCH", `/api/bots/${bot.id}`, {
      modelSelection: { instanceId: "claude", model: claude.models.default },
    })).status).toBe(200);
    const room = (await api("POST", "/api/groups", {
      name: "Delayed task changes",
      memberIds: [bot.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } },
    })).body.group;
    const held = await delayedJsonBody(method,
      `/api/groups/${room.id}/tasks${method === "PATCH" ? `/${room.threadId}` : ""}`,
      { title: "Delayed task" });
    try {
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "keep running" })).status).toBe(202);
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.groups.find(
        (candidate: { id: string }) => candidate.id === room.id,
      )?.working).toBe(true);
      const finished = await held.finish();
      const current = (await api("GET", "/api/bots?messages=0")).body.groups.find(
        (candidate: { id: string }) => candidate.id === room.id,
      );
      const running = current.tasks.find((task: { threadId: string }) => task.threadId === room.threadId);
      expect(running.working).toBe(true);
      if (method === "POST") {
        expect(finished.status).toBe(201);
        expect(current.tasks).toHaveLength(2);
      } else {
        // A person may rename a thread while its turn runs; the turn's own titles leave that name alone.
        expect(finished.status).toBe(200);
        expect(current.tasks).toHaveLength(1);
        expect(running).toMatchObject({ title: "Delayed task", titleMode: "manual" });
      }
    } finally {
      held.close();
      await api("POST", `/api/groups/${room.id}/interrupt`, {});
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.groups.find(
        (candidate: { id: string }) => candidate.id === room.id,
      )?.working, { timeout: 5_000 }).toBe(false);
      await api("DELETE", `/api/groups/${room.id}`);
      await api("DELETE", `/api/bots/${bot.id}`);
    }
  });
});
