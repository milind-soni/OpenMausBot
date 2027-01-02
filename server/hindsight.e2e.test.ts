import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import type { WireBot } from "../shared/wire.ts";
import { CAPTURE_MARKER } from "./memory-capture.ts";

const GOOD = "hsk_good_0123456789abcdefghij";
const PHONE = { "x-openmausbot-companion": "1" };
const MEMORY = "The launch venue is the Blue Room on Pier 7.";
const OWN_MEMORY_RULES = "Your private long-term memory file is";

it("recalls from a local bank without sending a credential", async () => {
  const received: Array<{ path: string; auth?: string }> = [];
  const stub = createServer((req, res) => {
    received.push({ path: req.url ?? "", auth: req.headers.authorization });
    req.resume();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ results: [], success: true }));
  });
  await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve));
  try {
    const fixture = await launchVerificationServer({ ...process.env, OMB_HINDSIGHT_LOCAL_URL: `http://127.0.0.1:${(stub.address() as AddressInfo).port}` });
    try {
      const api = async (path: string, method: string, payload: unknown) => {
        const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
        expect(response.ok).toBe(true);
        return response.json() as Promise<any>;
      };
      await api("/api/config", "PATCH", { hindsight: { enabled: true } });
      const { bot } = await api("/api/bots", "POST", { name: "Memo" });
      const control = (...args: string[]) => runControlOmb([...args, "--bot", bot.id, "--task", bot.threadId, "--url", fixture.info.url]);
      await control("send", "--text", "Where is the launch?");
      expect(await control("wait", "--timeout", "30")).toMatchObject({ status: "settled" });
      expect(received.some(row => row.path.endsWith("/memories/recall"))).toBe(true);
      expect(received.every(row => !row.auth)).toBe(true);
    } finally { await fixture.close(); }
  } finally { await new Promise<void>(resolve => stub.close(() => resolve())); }
}, 90_000);

async function body(req: IncomingMessage): Promise<any> {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : undefined;
}

it("turned on with a checked key, Hindsight's memories reach a 1:1 turn, the exchange is kept, and no MCP server is mounted for it", async () => {
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const stub = createServer(async (req, res) => {
    const path = req.url ?? "";
    calls.push({ method: req.method ?? "", path, body: await body(req) });
    res.setHeader("content-type", "application/json");
    if (req.headers.authorization !== `Bearer ${GOOD}`) return res.writeHead(401).end(JSON.stringify({ detail: "Invalid or expired API key" }));
    if (path === "/v1/default/banks") return res.end(JSON.stringify({ banks: [] }));
    if (path.endsWith("/memories/recall")) return res.end(JSON.stringify({ results: [{ id: "m1", text: MEMORY, type: "world", mentioned_at: "2026-12-01T10:00:00Z" }] }));
    if (path.endsWith("/memories")) return res.end(JSON.stringify({ success: true }));
    res.writeHead(404).end("{}");
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  const scratch = mkdtempSync(join(tmpdir(), "omb-hindsight-"));
  const prompts = join(scratch, "prompts.jsonl");
  const fixture = await launchVerificationServer({ ...process.env, OMB_HINDSIGHT_API_URL: `http://127.0.0.1:${(stub.address() as AddressInfo).port}`, FAKE_CLAUDE_PROMPTS: prompts });
  const control = (...args: string[]) => runControlOmb([...args, "--url", fixture.info.url]);
  const api = async (path: string, method = "GET", payload?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", ...headers }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
    return { status: response.status, body: await response.json() as any };
  };
  const sent = () => { try { return readFileSync(prompts, "utf8"); } catch { return ""; } };
  const turn = async (bot: WireBot, text: string) => {
    await control("send", "--bot", bot.id, "--task", bot.threadId, "--text", text);
    expect(await control("wait", "--bot", bot.id, "--task", bot.threadId, "--timeout", "30")).toMatchObject({ status: "settled" });
  };
  try {
    const refused = await api("/api/config", "PUT", { hindsight: { key: "hsk_wrong_0123456789abcdefghij" } });
    expect(refused).toMatchObject({ status: 400, body: { code: "key_rejected" } });
    expect(refused.body.error).toContain("Hindsight didn't accept this key");
    expect(await api("/api/config", "PUT", { hindsight: { key: "hsk_wrong_0123456789abcdefghij" } }, PHONE), "a phone cannot bypass desktop credential storage")
      .toMatchObject({ status: 403 });

    const saved = await api("/api/config?secretStorage=external", "PUT", { hindsight: { key: GOOD } });
    expect(saved.status).toBe(200);
    expect(saved.body.hindsight).toEqual({ configured: true, last4: "ghij", enabled: false, connect: true });
    expect(JSON.stringify(saved.body)).not.toContain(GOOD);
    const disk = JSON.parse(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8"));
    expect(disk.hindsight, "the desktop's store holds the key, not config.json").toEqual({ key: "" });

    const { body: { bot } } = await api("/api/bots", "POST", { name: "Memo", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } }) as { body: { bot: WireBot } };
    await turn(bot, "Where is the launch party happening?");
    expect(calls.filter((call) => call.path.includes("/banks/")), "nothing reaches Hindsight while it is off").toEqual([]);

    expect((await api("/api/config", "PATCH", { hindsight: { enabled: true } }, PHONE)).body.hindsight, "switched on from a paired phone").toEqual({ configured: true, last4: "ghij", enabled: true, connect: true });
    const before = sent().length;
    await turn(bot, "Where is the launch party happening?");
    const turnText = sent().slice(before);
    expect(turnText).toContain("Recalled from Hindsight");
    expect(turnText).toContain(MEMORY);
    const bank = `mausbot-${bot.id.replace(/[^A-Za-z0-9_-]/g, "-")}`;
    expect(calls.find((call) => call.path === `/v1/default/banks/${bank}/memories/recall`)?.body).toMatchObject({ query: "Where is the launch party happening?" });
    await expect.poll(() => calls.find((call) => call.path === `/v1/default/banks/${bank}/memories`)?.body, { timeout: 10_000 }).toMatchObject({
      async: true,
      items: [{ content: expect.stringContaining("User: Where is the launch party happening?\nMemo: "), context: "MausBot conversation with Memo" }],
    });
    const launched = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"));
    expect(Object.keys(launched.mcpConfig?.mcpServers ?? {}), "Hindsight is reached through its API only").not.toContain("hindsight-memory");
    expect(JSON.stringify(launched)).not.toContain(GOOD);
    expect(JSON.stringify(launched), "its three tools are mounted").toContain('"OMB_HINDSIGHT":"1"');
    expect(JSON.stringify(launched), "Hindsight adds to the bot's own memory by default").toContain(OWN_MEMORY_RULES);

    const replaced = await api("/api/config", "PATCH", { hindsight: { replaceMemory: true, bank: "shared" } });
    expect(replaced.body.hindsight).toEqual({ configured: true, last4: "ghij", enabled: true, connect: true, replacesMemory: true, bank: "shared" });
    const { body: { bots: allBots } } = await api("/api/bots") as { body: { bots: WireBot[] } };
    const chief = allBots.find((candidate) => candidate.chiefOfStaff === true)!;
    expect(chief, "fixture starter bot is Chief of Staff").toBeTruthy();
    const replacedPreview = await api(`/api/bots/${chief.id}/system-prompt`);
    expect(replacedPreview.status).toBe(200);
    expect(JSON.stringify(replacedPreview.body), "Chief system prompt preview omits memory_update when replaced").not.toContain("memory_update action prefer");
    rmSync(fixture.fixtureDumpPath, { force: true });
    await turn(chief, "Check team status.");
    await expect.poll(() => existsSync(fixture.fixtureDumpPath), { timeout: 30_000 }).toBe(true);
    const chiefReplacedLaunch = readFileSync(fixture.fixtureDumpPath, "utf8");
    expect(chiefReplacedLaunch, "Chief live prompt omits memory_update when replaced").not.toContain("memory_update action prefer");
    expect(JSON.stringify(JSON.parse(chiefReplacedLaunch)), "Chief turn disables built-in memory in agents env").toContain('"OMB_MEMORY_ENABLED":"0"');
    rmSync(fixture.fixtureDumpPath, { force: true });
    const callsBefore = calls.length;
    const promptsBefore = sent().length;
    await turn(bot, "Where is the launch after-party happening?");
    expect(sent().slice(promptsBefore)).toContain(MEMORY);
    const shared = "mausbot_shared";
    expect(calls.slice(callsBefore).find((call) => call.path === `/v1/default/banks/${shared}/memories/recall`)?.body).toMatchObject({ query: "Where is the launch after-party happening?" });
    await expect.poll(() => calls.slice(callsBefore).find((call) => call.path === `/v1/default/banks/${shared}/memories`)?.body, { timeout: 10_000 }).toMatchObject({ async: true });
    expect(calls.slice(callsBefore).filter((call) => call.path.includes(`/banks/${bank}/`)), "the bot's own bank is left alone").toEqual([]);
    await expect.poll(() => existsSync(fixture.fixtureDumpPath), { timeout: 30_000 }).toBe(true);
    const replacedLaunch = readFileSync(fixture.fixtureDumpPath, "utf8");
    expect(replacedLaunch, "the bot's own memory is not in the prompt").not.toContain(OWN_MEMORY_RULES);
    expect(JSON.stringify(JSON.parse(replacedLaunch)), "the tools stay mounted while Hindsight is the only memory").toContain('"OMB_HINDSIGHT":"1"');
    expect(Object.keys(JSON.parse(replacedLaunch).mcpConfig?.mcpServers ?? {}), "replace mode adds no Hindsight MCP server either").not.toContain("hindsight-memory");

    // A room recalls from the same bank (shared here) and its bot gets the same tools, while Hindsight is its only memory.
    const { body: { group } } = await api("/api/groups", "POST", { name: "Launch room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } }) as { body: { group: { id: string } } };
    rmSync(fixture.fixtureDumpPath, { force: true });
    const roomCallsBefore = calls.length, roomPromptsBefore = sent().length;
    await control("send-channel", "--channel", group.id, "--text", "Where is the room's launch after-party happening?");
    expect(await control("wait", "--channel", group.id, "--timeout", "30")).toMatchObject({ status: "settled" });
    expect(sent().slice(roomPromptsBefore), "a room turn carries the recalled memories").toContain(MEMORY);
    expect(calls.slice(roomCallsBefore).find((call) => call.path === `/v1/default/banks/${shared}/memories/recall`)?.body).toMatchObject({ query: "Where is the room's launch after-party happening?" });
    await expect.poll(() => existsSync(fixture.fixtureDumpPath), { timeout: 30_000 }).toBe(true);
    const roomLaunch = readFileSync(fixture.fixtureDumpPath, "utf8");
    expect(roomLaunch, "the bot's own memory is not in the room prompt either").not.toContain(OWN_MEMORY_RULES);
    expect(JSON.stringify(JSON.parse(roomLaunch)), "the room's bot has the three tools").toContain('"OMB_HINDSIGHT":"1"');
    expect(calls.slice(roomCallsBefore).filter((call) => call.path.includes(`/banks/${bank}/`)), "a room leaves the bot's own bank alone in shared mode").toEqual([]);

    // A routine that messages the room is an unattended run: no automatic recall, though the tools stay mounted.
    rmSync(fixture.fixtureDumpPath, { force: true });
    const routineCallsBefore = calls.length, routinePromptsBefore = sent().length;
    const routineText = "Post the scheduled launch checklist for the room";
    const { body: { routine } } = await api("/api/routines", "POST", { name: "Room checklist", prompt: routineText, target: "room-message", groupId: group.id, botId: bot.id, runOn: "maus", schedule: { type: "once", at: Date.now() + 3_600_000 } }) as { body: { routine: { id: string } } };
    const { body: { run } } = await api(`/api/routines/${routine.id}/run`, "POST") as { body: { run: { id: string } } };
    const finished = () => ((api("/api/routines") as Promise<{ body: { runs: Array<{ id: string; status: string; threadId?: string }> } }>).then(({ body }) => body.runs.find((candidate) => candidate.id === run.id)));
    await expect.poll(async () => (await finished())?.status, { timeout: 60_000 }).toBe("completed");
    expect(sent().slice(routinePromptsBefore), "the routine's turn ran").toContain(routineText);
    expect(sent().slice(routinePromptsBefore), "a room routine carries no recalled memories").not.toContain(MEMORY);
    expect(calls.slice(routineCallsBefore).filter((call) => call.path.endsWith("/memories/recall")), "a room routine never asks Hindsight to recall").toEqual([]);
    await expect.poll(() => existsSync(fixture.fixtureDumpPath), { timeout: 30_000 }).toBe(true);
    expect(JSON.stringify(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))), "its bot keeps the three tools").toContain('"OMB_HINDSIGHT":"1"');

    // A scheduled room goal is unattended too: its steps never recall, though a person's later reply does.
    rmSync(fixture.fixtureDumpPath, { force: true });
    const goalCallsBefore = calls.length;
    const { body: { routine: goalRoutine } } = await api("/api/routines", "POST", { name: "Room goal", prompt: "Draft the launch plan for the room", target: "room-goal", groupId: group.id, botId: bot.id, runOn: "maus", schedule: { type: "once", at: Date.now() + 3_600_000 }, durationMinutes: 30 }) as { body: { routine: { id: string } } };
    const { body: { run: goalRun } } = await api(`/api/routines/${goalRoutine.id}/run`, "POST") as { body: { run: { id: string } } };
    const goalStatus = () => ((api("/api/routines") as Promise<{ body: { runs: Array<{ id: string; status: string }> } }>).then(({ body }) => body.runs.find((candidate) => candidate.id === goalRun.id)?.status));
    await expect.poll(async () => await goalStatus(), { timeout: 90_000 }).not.toMatch(/^(running|queued|waiting)$/);
    await expect.poll(() => existsSync(fixture.fixtureDumpPath), { timeout: 30_000 }).toBe(true);
    expect(calls.slice(goalCallsBefore).filter((call) => call.path.endsWith("/memories/recall")), "a scheduled room goal never asks Hindsight to recall").toEqual([]);

    // A person's reply in that room after the routine finished is attended again, so it recalls.
    const replyCallsBefore = calls.length, replyPromptsBefore = sent().length;
    const routineThread = (await finished())?.threadId;
    expect(routineThread, "the routine ran in its own room thread").toBeTruthy();
    await control("send-channel", "--channel", group.id, "--task", routineThread!, "--text", "And where is the after-party now?");
    expect(await control("wait", "--channel", group.id, "--task", routineThread!, "--timeout", "30")).toMatchObject({ status: "settled" });
    expect(sent().slice(replyPromptsBefore), "a person's reply after the routine carries the recalled memories").toContain(MEMORY);
    expect(calls.slice(replyCallsBefore).find((call) => call.path === `/v1/default/banks/${shared}/memories/recall`)?.body).toMatchObject({ query: "And where is the after-party now?" });

    await api("/api/config", "PATCH", { hindsight: { replaceMemory: false, bank: "perBot" } });
    const restoredPreview = await api(`/api/bots/${chief.id}/system-prompt`);
    expect(restoredPreview.status).toBe(200);
    expect(JSON.stringify(restoredPreview.body), "Chief system prompt preview restores memory_update when fallback/off").toContain("memory_update action prefer");
    rmSync(fixture.fixtureDumpPath, { force: true });
    const backCallsBefore = calls.length;
    await turn(bot, "Where is the launch after-party happening?");
    expect(calls.slice(backCallsBefore).map((call) => call.path), "switching back recalls from the bot's own bank again").toContain(`/v1/default/banks/${bank}/memories/recall`);
    await expect.poll(() => existsSync(fixture.fixtureDumpPath), { timeout: 30_000 }).toBe(true);
    expect(readFileSync(fixture.fixtureDumpPath, "utf8"), "switching back brings the bot's own memory and bank back").toContain(OWN_MEMORY_RULES);
  } finally {
    await fixture.close();
    await new Promise((resolve) => stub.close(resolve));
    rmSync(scratch, { recursive: true, force: true });
  }
}, 180_000);

it("saves secondary one-to-one chats only when opted in, round-trips the setting, and keeps exclusions and private upkeep unchanged", async () => {
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const stub = createServer(async (req, res) => {
    const path = req.url ?? "";
    calls.push({ method: req.method ?? "", path, body: await body(req) });
    res.setHeader("content-type", "application/json");
    if (path === "/v1/default/banks") return res.end(JSON.stringify({ banks: [] }));
    if (path.endsWith("/memories/recall")) return res.end(JSON.stringify({ results: [] }));
    if (path.endsWith("/memories")) return res.end(JSON.stringify({ success: true }));
    res.writeHead(404).end("{}");
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  const scratch = mkdtempSync(join(tmpdir(), "omb-hindsight-optin-"));
  const routes = join(scratch, "routes.json");
  const textLog = join(scratch, "text-prompts.jsonl");
  writeFileSync(routes, JSON.stringify({
    [CAPTURE_MARKER]: JSON.stringify([{ text: "The main conversation fact is mango", kind: "fact", evidence: "I love mangoes", confidence: 0.9 }]),
  }));
  const fixture = await launchVerificationServer({
    ...process.env,
    OMB_HINDSIGHT_LOCAL_URL: `http://127.0.0.1:${(stub.address() as AddressInfo).port}`,
    FAKE_CLAUDE_TEXT_ROUTES: routes,
    FAKE_CLAUDE_TEXT_LOG: textLog,
  });
  const control = (...args: string[]) => runControlOmb([...args, "--url", fixture.info.url]);
  const api = async (path: string, method = "GET", payload?: unknown) => {
    const response = await fetch(fixture.info.url + path, {
      method,
      headers: { "content-type": "application/json" },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    const value = await response.json() as any;
    return { status: response.status, body: value };
  };
  const ok = async (path: string, method = "GET", payload?: unknown) => {
    const result = await api(path, method, payload);
    expect(result.status, `${method} ${path}: ${JSON.stringify(result.body)}`).toBeLessThan(300);
    return result.body;
  };
  const turn = async (bot: WireBot, threadId: string, text: string) => {
    await control("send", "--bot", bot.id, "--task", threadId, "--text", text);
    expect(await control("wait", "--bot", bot.id, "--task", threadId, "--timeout", "30")).toMatchObject({ status: "settled" });
  };
  const retains = () => calls.filter((call) => call.method === "POST" && call.path.endsWith("/memories"));
  const retained = (marker: string) => retains().some((call) => JSON.stringify(call.body).includes(marker));
  const textPrompts = () => existsSync(textLog)
    ? readFileSync(textLog, "utf8").trim().split("\n").filter(Boolean).map((line) => (JSON.parse(line) as { prompt?: string }).prompt ?? "")
    : [];
  try {
    const { bot } = await ok("/api/bots", "POST", { name: "Memo", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } }) as { bot: WireBot };
    const { task } = await ok(`/api/bots/${bot.id}/tasks`, "POST", { title: "Second chat" }) as { task: { threadId: string } };
    const secondary = task.threadId;
    const bank = `mausbot-${bot.id}`;
    await ok("/api/config", "PUT", { memory: { captureQuietMs: 1_000 } });

    const enabled = await ok("/api/config", "PATCH", { hindsight: { enabled: true } });
    expect(enabled.hindsight).toMatchObject({ enabled: true });
    expect(enabled.hindsight, "saving every one-to-one chat starts off").not.toHaveProperty("saveAllChats");

    await turn(bot, secondary, "DEFAULT-OFF: Where is the first launch?");
    await turn(bot, bot.threadId, "MAIN-ALWAYS: Where is the second launch?");
    await expect.poll(() => retained("MAIN-ALWAYS"), { timeout: 10_000 }).toBe(true);
    expect(retained("DEFAULT-OFF"), "a secondary chat saves nothing while the option is off").toBe(false);

    expect((await api("/api/config", "PATCH", { hindsight: { saveAllChats: "yes" } })).status, "only a boolean is accepted").toBe(400);
    const optedIn = await ok("/api/config", "PATCH", { hindsight: { saveAllChats: true } });
    expect(optedIn.hindsight).toMatchObject({ enabled: true, saveAllChats: true });
    expect(JSON.parse(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8")).hindsight.saveAllChats).toBe(true);
    expect((await ok("/api/config")).hindsight).toMatchObject({ enabled: true, saveAllChats: true });

    const beforeSecondary = retains().length;
    await turn(bot, secondary, "SECONDARY-OPTIN: Remember the Zanzibar budget.");
    await expect.poll(() => retains().slice(beforeSecondary).some((call) => JSON.stringify(call.body).includes("SECONDARY-OPTIN")), { timeout: 10_000 }).toBe(true);
    expect(retains().find((call) => JSON.stringify(call.body).includes("SECONDARY-OPTIN"))?.path).toBe(`/v1/default/banks/${bank}/memories`);

    await turn(bot, secondary, "SECONDARY-PRIVATE: keep this out of the bot's own memory");
    await turn(bot, bot.threadId, "MAIN-UPKEEP: I love mangoes.");
    await expect.poll(() => textPrompts().filter((prompt) => prompt.includes(CAPTURE_MARKER)).some((prompt) => prompt.includes("MAIN-UPKEEP")), { timeout: 20_000 }).toBe(true);
    expect(textPrompts().filter((prompt) => prompt.includes(CAPTURE_MARKER)).some((prompt) => prompt.includes("SECONDARY-PRIVATE")), "memory upkeep still reads the main conversation only").toBe(false);

    await ok(`/api/bots/${bot.id}`, "PATCH", { memoryEnabled: false });
    await turn(bot, secondary, "DISABLED-MEMORY: do not save this.");
    await ok(`/api/bots/${bot.id}`, "PATCH", { memoryEnabled: true });

    const { group } = await ok("/api/groups", "POST", { name: "Launch room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } }) as { group: { id: string } };
    await control("send-channel", "--channel", group.id, "--text", "ROOM-EXCLUDED: what did we say?");
    expect(await control("wait", "--channel", group.id, "--timeout", "30")).toMatchObject({ status: "settled" });

    const { routine } = await ok("/api/routines", "POST", {
      name: "Routine exclusion", prompt: "ROUTINE-EXCLUDED: check the list.", botId: bot.id, schedule: { type: "once", at: Date.now() + 3_600_000 },
    }) as { routine: { id: string } };
    const { run } = await ok(`/api/routines/${routine.id}/run`, "POST") as { run: { id: string } };
    await expect.poll(async () => ((await ok("/api/routines")).runs as Array<{ id: string; status: string }>).find((candidate) => candidate.id === run.id)?.status, { timeout: 60_000 }).toBe("completed");

    const existingRuns = new Set(((await ok("/api/routines?from=0")).runs as Array<{ id: string }>).map((candidate) => candidate.id));
    const { credential } = await ok("/api/webhooks", "POST", { name: "Event", prompt: "UNATTENDED-EXCLUDED: handle the event.", botId: bot.id }) as { credential: { url: string; secret: string } };
    const delivered = await fetch(credential.url, {
      method: "POST",
      headers: { authorization: `Bearer ${credential.secret}`, "content-type": "application/json" },
      body: JSON.stringify({ hello: "world" }),
    });
    expect(delivered.status).toBe(202);
    await expect.poll(async () => ((await ok("/api/routines?from=0")).runs as Array<{ id: string; status: string }>).find((candidate) => !existingRuns.has(candidate.id))?.status, { timeout: 60_000 }).toBe("completed");

    const finalBefore = retains().length;
    await turn(bot, secondary, "FINAL-OPTIN: keep this one.");
    await expect.poll(() => retains().slice(finalBefore).some((call) => JSON.stringify(call.body).includes("FINAL-OPTIN")), { timeout: 10_000 }).toBe(true);
    for (const marker of ["DEFAULT-OFF", "DISABLED-MEMORY", "ROOM-EXCLUDED", "ROUTINE-EXCLUDED", "UNATTENDED-EXCLUDED"]) {
      expect(retained(marker), marker).toBe(false);
    }

    const off = await ok("/api/config", "PATCH", { hindsight: { saveAllChats: false } });
    expect(off.hindsight).not.toHaveProperty("saveAllChats");
    expect(JSON.parse(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8")).hindsight.saveAllChats).toBe(false);
    await turn(bot, secondary, "OFF-AGAIN: do not save this.");
    await turn(bot, bot.threadId, "MAIN-AFTER-OFF: still saved.");
    await expect.poll(() => retained("MAIN-AFTER-OFF"), { timeout: 10_000 }).toBe(true);
    expect(retained("OFF-AGAIN"), "switching it off returns to main-only saving").toBe(false);
  } finally {
    await fixture.close();
    await new Promise<void>((resolve) => stub.close(() => resolve()));
    rmSync(scratch, { recursive: true, force: true });
  }
}, 180_000);
