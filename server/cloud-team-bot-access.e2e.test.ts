// Who may see, chat with and change each bot on a real Team Cloud: Acme's Owner (Olive), an Admin (Ada) and four Users,
// each paired with the Admin's signed claim. One bot, Payroll, is shared with Bob to view, Cara to chat and Dan to edit;
// Eve is not added. Every route a member reaches is tried as each of them, the live stream follows a change, sharing
// moves with the bot's owner, and bots set up before levels keep exactly the access they had. The engine is the
// synthetic Claude CLI.
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { sessionCookieName } from "./request-auth.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const OLIVE = { email: "olive@acme.test", role: "owner" as const };
const ADA = { email: "ada@acme.test", role: "admin" as const };
const BOB = { email: "bob@acme.test", role: "member" as const };
const CARA = { email: "cara@acme.test", role: "member" as const };
const DAN = { email: "dan@acme.test", role: "member" as const };
const EVE = { email: "eve@acme.test", role: "member" as const };

type Bot = { id: string; name: string; threadId: string; mainThreadId?: string; yourAccess?: string; access?: { everyone: string; people: Record<string, string> }; visibility?: unknown; soul?: string };

let fx: CloudSendFixture, team: CloudTeamFixture;
const token: Record<string, string> = {};
let payroll: Bot, mirror: Bot, helpdesk: Bot;
let room = "", roomThread = "", adaRoutine = "", caraRoutine = "", lastLine = "";

const as = (who: string, method: string, path: string, body?: unknown) => team.as(token[who]!, method, path, body);
const bots = async (who: string) => (await as(who, "GET", "/api/bots")).body.bots as Bot[];
const botOf = async (who: string, id: string) => (await bots(who)).find((bot) => bot.id === id);
const share = (who: string, botId: string, access: { everyone: string; people: Record<string, string> }) => as(who, "PUT", `/api/bots/${botId}/access`, access);

async function until(done: () => Promise<boolean> | boolean, timeoutMs = 60_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await done())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
const idle = async () => (await bots("ada")).every((bot) => !(bot as { busy?: boolean }).busy);

/** One person's live stream: every frame it was sent. With a cursor it is a window that comes back after losing its connection. */
async function listen(who: string, since?: string) {
  const controller = new AbortController();
  const stream = await fetch(`${team.base}/api/events${since ? `?since=${encodeURIComponent(since)}` : ""}`, { headers: { ...fx.edge, authorization: `Bearer ${token[who]}`, accept: "text/event-stream" }, signal: controller.signal });
  expect(stream.status).toBe(200);
  const reader = stream.body!.getReader();
  const decoder = new TextDecoder();
  let text = "", ended = false;
  const done = (async () => { for (;;) { const { value, done } = await reader.read(); if (done) { ended = true; return; } text += decoder.decode(value, { stream: true }); } })().catch(() => {});
  await until(() => text.includes("\"hello\""), 10_000);
  const frames = () => text.split("\n\n").flatMap((part) => {
    const data = part.split("\n").find((line) => line.startsWith("data: "));
    try { return data ? [JSON.parse(data.slice(6)) as Record<string, any>] : []; } catch { return []; }
  });
  const cursor = () => [...text.matchAll(/^id: (.+)$/gm)].at(-1)?.[1] ?? (frames()[0]!.cursor as string);
  return { frames, cursor, ended: () => ended, close: async () => { controller.abort(); await done; } };
}

beforeAll(async () => {
  fx = await launchCloudSendFixture({ env: { OMB_BUG_REPORT_URL: "http://127.0.0.1:9/devs-sink" }, onePasswordToken: `ops_fake-team-${randomBytes(8).toString("hex")}`, team: { id: "team-acme-1", name: "Acme", alone: true, env: { OMB_BOT_BOX: "0" } } });
  team = fx.team!;
  for (const [who, member] of Object.entries({ olive: OLIVE, ada: ADA, bob: BOB, cara: CARA, dan: DAN, eve: EVE })) {
    const paired = await team.pair(member);
    expect(paired.token, JSON.stringify(paired.body)).toBeTruthy();
    token[who] = paired.token!;
  }
  const create = async (body: Record<string, unknown>) => {
    const created = await as("ada", "POST", "/api/bots", body);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return created.body.bot as Bot;
  };
  payroll = await create({ name: "Payroll" });
  mirror = await create({ name: "Payroll Mirror" });
  helpdesk = await create({ name: "Helpdesk" });
  const levels = { everyone: "none", people: { [BOB.email]: "view", [CARA.email]: "chat", [DAN.email]: "edit" } };
  expect((await share("ada", payroll.id, levels)).status).toBe(200);
  expect((await share("ada", mirror.id, levels)).status).toBe(200);
  const made = await as("ada", "POST", "/api/groups", { memberIds: [payroll.id, mirror.id], name: "Pay desk", setup: { bulletin: "", defaultResponder: { kind: "everyone" } } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  room = made.body.group.id;
  roomThread = made.body.group.threadId;
  const sent = await as("ada", "POST", `/api/bots/${payroll.id}/messages`, { text: "Payroll runs on the 25th." });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  await until(idle);
  const lines = (await as("ada", "GET", `/api/threads/${payroll.threadId}/messages`)).body.messages as Array<{ id: string }>;
  lastLine = lines.at(-1)!.id;
  const routine = (botId: string) => ({ name: "Weekly pay check", prompt: "Check this week's pay runs.", botId, resultsThreadId: null, schedule: { type: "interval", everyMinutes: 1440, anchorAt: Date.now() + 86_400_000 } });
  const adas = await as("ada", "POST", "/api/routines", routine(payroll.id));
  expect(adas.status, JSON.stringify(adas.body)).toBe(201);
  adaRoutine = adas.body.routine.id;
  const own = await as("cara", "POST", "/api/routines", routine(payroll.id));
  expect(own.status, JSON.stringify(own.body)).toBe(201);
  caraRoutine = own.body.routine.id;
}, hostTimeout(180_000));

afterAll(async () => {
  await fx?.close();
});

describe("a team bot shared with a level per person", () => {
  it("binds direct speech to the confirming session and requires chat access", async () => {
    const path = `/api/bots/${mirror.id}/speech`;
    const call = { threadId: mirror.threadId, callId: "direct_call_12345678" };
    const speech = (who: string, extra = {}) => as(who, "POST", path, { ...call, ...extra });
    expect((await speech("bob")).status).toBe(403);
    const snapshot = await speech("cara");
    expect(snapshot.status).toBe(200);
    expect(snapshot.body.people).toEqual(expect.arrayContaining([expect.objectContaining({ email: BOB.email })]));
    const line = { audience: snapshot.body.audience, text: "Hello", sendId: "direct_line_12345678" };
    expect((await speech("ada", line)).status).toBe(409);
    expect((await speech("bob", line)).status).toBe(403);
    expect((await speech("cara", line)).status).toBe(403);
    await until(idle);
  });

  it("keeps room meetings unavailable on Team Cloud", async () => {
    const result = await as("ada", "POST", `/api/groups/${room}/meetings`, {
      client: "team-meeting-window", title: "Meeting", sendId: "team-meeting-start",
    });
    expect(result.status).toBe(409);
    expect(result.body.code).toBe("meetings_local_only");
  });

  it("checks chat access and refuses remote speech into the hosted room feed", async () => {
    const path = `/api/groups/${room}/speech`;
    const descriptor = await fetch(team.base + "/.well-known/openmausbot/environment", { headers: fx.edge });
    const { environmentId } = await descriptor.json() as { environmentId: string };
    const name = sessionCookieName(Number(new URL(team.base).port), environmentId);
    const speech = (who: string, line?: object) => fetch(team.base + path, {
      method: line ? "POST" : "GET", redirect: "error",
      headers: { origin: team.base, "x-forwarded-for": fx.edge["x-forwarded-for"], cookie: `${name}=${token[who]}`, "content-type": "application/json" },
      body: line ? JSON.stringify(line) : undefined,
    });
    expect((await speech("bob")).status).toBe(403);
    expect((await speech("cara")).status).toBe(400);
    const target = { threadId: roomThread, meetingId: "meeting-fake" };
    expect((await speech("cara", target)).status).toBe(409);
    const line = { ...target, audience: "a".repeat(64), text: "Hello both" };
    expect((await speech("bob", line)).status).toBe(403);
    expect((await speech("cara", line)).status).toBe(409);
  });

  it("gives nobody a bot's code through a move, not even the Owner: a team's bots don't move that way", async () => {
    const there = { git: "ok", ignoresCase: false, pathRoom: 3_900, freeBytes: null, tip: null, branch: null }, route = `/api/bot-moves/${payroll.id}/code`;
    for (const who of ["olive", "ada", "dan", "bob", "eve"]) {
      for (const [method, what, body] of [["GET", "/there"], ["POST", "/look", { v: 1, ask: who, there }], ["POST", "/pack", { v: 1, ask: who, id: who, there }], ["GET", `/part?id=${who}&offset=0&length=1`], ["POST", "/place", { v: 1, ask: who, id: who }], ["DELETE", `?id=${who}`]] as const) {
        expect([403, 404], `${who} ${method} ${what}`).toContain((await as(who, method, `${route}${what}`, body)).status);
      }
    }
  });

  it("lists the bot with each person's own level, its sharing only to those who can edit it, and not at all for Eve", async () => {
    expect((await botOf("bob", payroll.id))).toMatchObject({ yourAccess: "view" });
    expect((await botOf("cara", payroll.id))).toMatchObject({ yourAccess: "chat" });
    expect((await botOf("dan", payroll.id))).toMatchObject({ yourAccess: "edit", access: { everyone: "none", people: { [BOB.email]: "view", [CARA.email]: "chat", [DAN.email]: "edit" } } });
    expect((await botOf("ada", payroll.id))).toMatchObject({ yourAccess: "edit", access: { everyone: "none" } });
    expect((await botOf("olive", payroll.id))).toMatchObject({ yourAccess: "edit" });
    for (const who of ["bob", "cara"]) {
      const copy = (await botOf(who, payroll.id))!;
      expect(copy.access, who).toBeUndefined();
      expect(copy.visibility, who).toBeUndefined();
    }
    expect(await botOf("eve", payroll.id)).toBeUndefined();
    expect((await as("eve", "GET", `/api/threads/${payroll.threadId}/messages`)).status).toBe(404);
    expect((await as("eve", "PUT", `/api/bots/${payroll.id}/access`, { everyone: "chat", people: {} })).status).toBe(404);
  });

  const chatRoutes = (): Array<[string, string, unknown?]> => [
    ["POST", `/api/bots/${payroll.id}/messages`, { text: "What is my pay date?" }],
    ["POST", `/api/bots/${payroll.id}/messages`, { text: "In the main chat", threadId: payroll.threadId }],
    ["POST", `/api/bots/${payroll.id}/tasks`, { title: "Mine" }],
    ["POST", `/api/bots/${payroll.id}/interrupt`, { threadId: payroll.threadId }],
    ["POST", `/api/bots/${payroll.id}/compact`, { threadId: payroll.threadId }],
    ["POST", `/api/bots/${payroll.id}/start-fresh`, { threadId: payroll.threadId }],
    ["POST", `/api/bots/${payroll.id}/context`, { threadId: payroll.threadId }],
    ["POST", `/api/bots/${payroll.id}/respond`, { requestId: "x", behavior: "deny", threadId: payroll.threadId }],
    ["POST", `/api/bots/${payroll.id}/messages/${lastLine}/edit`, { text: "Edited", threadId: payroll.threadId }],
    ["POST", `/api/bots/${payroll.id}/always-allow`, { threadId: payroll.threadId, requestId: "x" }],
    ["POST", `/api/bots/${payroll.id}/setup-request`, { text: "Set me up" }],
    ["POST", `/api/bots/${payroll.id}/browser/action`, { action: "back" }],
    ["POST", `/api/threads/${payroll.threadId}/respond`, { requestId: "x", behavior: "deny" }],
    ["POST", `/api/threads/${payroll.threadId}/undo`, { requestId: "x" }],
    ["POST", `/api/threads/${payroll.threadId}/messages/${lastLine}/reactions`, { emoji: "👍", on: true }],
    ["PATCH", `/api/bots/${payroll.id}`, { color: "teal" }],
    ["PATCH", `/api/bots/${payroll.id}/profile`, { avatarFocusX: 0.4 }],
    ["POST", "/api/routines", { name: "Mine", prompt: "Hello", botId: payroll.id, schedule: { type: "once", at: Date.now() + 86_400_000 } }],
    ["POST", "/api/routines", { name: "Room's", prompt: "Hello", groupId: room, schedule: { type: "once", at: Date.now() + 86_400_000 } }],
    ["POST", `/api/routines/${adaRoutine}/run`],
    ["POST", "/api/groups", { memberIds: [payroll.id, mirror.id], name: "Mine" }],
    ["POST", `/api/groups/${room}/messages`, { text: "Hello both" }],
    ["POST", `/api/groups/${room}/tasks`, { title: "Ours" }],
    ["POST", `/api/groups/${room}/interrupt`],
    ["PATCH", `/api/groups/${room}`, { name: "Renamed" }],
  ];

  it("lets Bob, who can view, read the bot, its chat and its room, and refuses every way of writing to it", async () => {
    for (const [method, path] of [
      ["GET", `/api/threads/${payroll.threadId}/messages`], ["GET", `/api/threads/${payroll.threadId}/export`],
      ["GET", `/api/threads/${roomThread}/messages`],
      ["GET", "/api/routines"],
    ] as const) {
      expect((await as("bob", method, path)).status, `${method} ${path}`).toBe(200);
    }
    expect((await as("bob", "POST", `/api/bots/${payroll.id}/read`, { threadId: payroll.threadId })).status).toBe(200);
    expect((await as("bob", "POST", `/api/bots/${payroll.id}/tasks/${payroll.threadId}`)).status).toBe(200);
    expect((await as("bob", "POST", `/api/groups/${room}/tasks/${roomThread}`)).status).toBe(200);
    expect((await as("bob", "PATCH", `/api/bots/${payroll.id}`, { unread: false })).status).toBe(200);
    expect((await as("bob", "POST", `/api/groups/${room}/read`)).status).toBe(200);
    for (const [method, path, body] of chatRoutes()) {
      const res = await as("bob", method, path, body);
      expect(res.status, `${method} ${path}: ${JSON.stringify(res.body)}`).toBe(403);
      expect(String(res.body.error), `${method} ${path}`).toMatch(/view|change/);
    }
    expect((await as("bob", "PATCH", `/api/routines/${caraRoutine}`, { enabled: false })).status).toBe(403);
    expect((await as("bob", "DELETE", `/api/routines/${adaRoutine}`)).status).toBe(403);
    expect((await as("bob", "PATCH", `/api/bots/${payroll.id}`, { soul: "Be brief." })).status).toBe(403);
    expect((await as("bob", "PUT", `/api/bots/${payroll.id}/access`, { everyone: "chat", people: {} })).status).toBe(403);
    // Nothing behind the refusals changed.
    expect((await botOf("ada", payroll.id))?.access?.everyone).toBe("none");
    expect((await as("ada", "GET", "/api/routines")).body.routines.filter((one: { botId?: string }) => one.botId === payroll.id)).toHaveLength(2);
  });

  it("lets Cara chat and keep her own routine, but not change the bot, its sharing or someone else's routine", async () => {
    const sent = await as("cara", "POST", `/api/bots/${payroll.id}/messages`, { text: "When is payday?", threadId: payroll.threadId });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    await until(idle);
    const task = await as("cara", "POST", `/api/bots/${payroll.id}/tasks`, { title: "Mine" });
    expect(task.status, JSON.stringify(task.body)).toBe(201);
    const said = await as("cara", "POST", `/api/groups/${room}/messages`, { text: "Hello both" });
    expect(said.status, JSON.stringify(said.body)).toBe(202);
    await until(idle);
    // Her own place in the list is hers; how the bot looks is everyone's, so changing it takes "Can edit".
    expect((await as("cara", "PATCH", `/api/bots/${payroll.id}`, { pinned: true })).status).toBe(200);
    expect((await as("cara", "PATCH", `/api/routines/${caraRoutine}`, { name: "My pay check" })).status).toBe(200);
    expect((await as("cara", "POST", `/api/routines/${caraRoutine}/run`)).status).toBe(201);
    for (const [method, path, body] of [
      ["PATCH", `/api/bots/${payroll.id}`, { soul: "Be brief." }],
      ["PATCH", `/api/bots/${payroll.id}`, { color: "teal" }],
      ["PATCH", `/api/bots/${payroll.id}`, { composio: true }],
      ["PATCH", `/api/bots/${payroll.id}/profile`, { soul: "Be brief." }],
      ["PATCH", `/api/bots/${payroll.id}/profile`, { mascotBody: "obj-bull" }],
      ["PUT", `/api/bots/${payroll.id}/access`, { everyone: "chat", people: {} }],
      ["PATCH", `/api/bots/${payroll.id}/access`, { everyone: "chat" }],
      ["PATCH", `/api/routines/${adaRoutine}`, { enabled: false }],
      ["DELETE", `/api/routines/${adaRoutine}`],
    ] as const) {
      const res = await as("cara", method, path, body);
      expect(res.status, `${method} ${path}: ${JSON.stringify(res.body)}`).toBe(403);
    }
    await until(idle);
  });

  it("lets Dan, who can edit, change its instructions, apps and sharing, and nothing an admin keeps", async () => {
    const changed = await as("dan", "PATCH", `/api/bots/${payroll.id}`, { soul: "Answer pay questions briefly.", composio: false, mcpServers: [] });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body.bot).toMatchObject({ soul: "Answer pay questions briefly.", yourAccess: "edit" });
    const profile = await as("dan", "PATCH", `/api/bots/${payroll.id}/profile`, { description: "Pay questions" });
    expect(profile.status, JSON.stringify(profile.body)).toBe(200);
    for (const field of [{ approvalMode: "full" }, { cwd: "/tmp" }, { computer: "off" }, { section: "Finance" }, { chiefOfStaff: true }, { visibility: "everyone" }, { access: { everyone: "edit", people: {} } }]) {
      const res = await as("dan", "PATCH", `/api/bots/${payroll.id}`, field);
      expect(res.status, `${JSON.stringify(field)}: ${JSON.stringify(res.body)}`).toBe(403);
    }
    expect((await as("dan", "PATCH", `/api/routines/${adaRoutine}`, { enabled: false })).status).toBe(200);
    expect((await as("dan", "PUT", `/api/bots/${payroll.id}/access`, { everyone: "none", people: { [BOB.email]: "view", [CARA.email]: "chat", [DAN.email]: "edit", "stranger@elsewhere.test": "chat" } })).status).toBe(400);
    expect((await botOf("dan", payroll.id))?.soul).toBe("Answer pay questions briefly.");
    const share = (who: string, people: Record<string, string | null>) => as(who, "PATCH", `/api/bots/${payroll.id}/access`, { people });
    const before = (await botOf("ada", payroll.id))!.access!, added = { "eve@acme.test": "view" as const };
    expect((await Promise.all([share("dan", added), share("ada", { [BOB.email]: "chat" })])).map((answer) => answer.status)).toEqual([200, 200]);
    expect((await botOf("ada", payroll.id))?.access).toEqual({ ...before, people: { ...before.people, ...added, [BOB.email]: "chat" } });
    await Promise.all([share("ada", { "eve@acme.test": null }), share("dan", { [BOB.email]: before.people[BOB.email]! })]);
    expect((await botOf("ada", payroll.id))?.access).toEqual(before);
  });

  it("lets Admins and the bot's editors manage its Bot API, and its calls run as outside work the team can read", async () => {
    const path = `/api/bots/${mirror.id}/bot-api`;
    expect((await as("eve", "GET", path)).status).toBe(404);
    for (const who of ["bob", "cara"]) {
      expect((await as(who, "POST", path, { enabled: true })).status, who).toBe(403);
      expect((await as(who, "POST", `${path}/new-key`)).status, who).toBe(403);
    }
    expect((await as("cara", "GET", path)).body).toMatchObject({ enabled: false, canManage: false });
    const on = await as("dan", "POST", path, { enabled: true });
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    expect((await as("ada", "POST", `${path}/new-key`)).status).toBe(200);
    const rekeyed = await as("dan", "POST", `${path}/new-key`);
    const key = rekeyed.body.key as string;

    const hooks = `${team.base.replace(/:(\d+)$/, (_, port) => `:${Number(port) + 1}`)}/hooks/api/bots/${mirror.id}/messages`;
    const answered = await fetch(hooks, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ message: "What is the pay date?" }) });
    const body = await answered.json() as { reply?: string; thread: string };
    expect(answered.status, JSON.stringify(body)).toBe(200);
    expect(body.reply).toBeTruthy();
    const task = (await botOf("cara", mirror.id) as unknown as { tasks: Array<{ threadId: string; botApi?: boolean; approvalMode?: string }> }).tasks.find((one) => one.threadId === body.thread);
    expect(task).toMatchObject({ botApi: true, approvalMode: "ask" });
    expect((await as("cara", "GET", `/api/threads/${body.thread}/messages`)).body.messages.find((line: { role: string }) => line.role === "user")).toMatchObject({ text: "What is the pay date?", via: "api" });
    expect((await as("cara", "GET", path)).body.calls).toEqual([]);
    expect((await as("dan", "GET", path)).body.calls[0]).toMatchObject({ statusCode: 200, preview: "What is the pay date?" });
    const activity = JSON.stringify((await as("ada", "GET", "/api/admin-activity?what=bot-api")).body);
    expect(activity).toContain("bot-api.on");
    expect(activity).toContain("bot-api.new-key");
    expect(activity).not.toContain(key);
    expect((await as("dan", "POST", path, { enabled: false })).body).toMatchObject({ enabled: false });
    await until(idle);
  });

  it("follows the Admin's signed plan on Bot API without a restart, and an Admin that sends none means not Starter", async () => {
    const path = `/api/bots/${mirror.id}/bot-api`;
    expect((await team.signed("POST", "/api/cloud/plan", { v: 1, cancelled: false })).status).toBe(200);
    expect((await as("ada", "GET", path)).body).toMatchObject({ included: true });
    const key = (await as("ada", "POST", path, { enabled: true })).body.key as string;
    const hooks = `${team.base.replace(/:(\d+)$/, (_, port) => `:${Number(port) + 1}`)}/hooks/api/bots/${mirror.id}/messages`;
    const send = () => fetch(hooks, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ message: "Plan check", wait: 0 }) });

    expect((await team.signed("POST", "/api/cloud/plan", { v: 1, tier: "starter" })).status).toBe(200);
    expect((await as("ada", "GET", "/api/config")).body).toMatchObject({ cloudStarter: true, cloudPlan: "starter" });
    const refused = await send();
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "Bot API comes with a higher plan. Upgrade this Cloud to use it." });
    expect((await as("ada", "POST", `${path}/new-key`)).status).toBe(403);

    expect((await team.signed("POST", "/api/cloud/plan", { v: 1, tier: "pro", trial: true })).status).toBe(200);
    expect((await as("ada", "GET", "/api/config")).body).toMatchObject({ cloudStarter: false, cloudPlan: "pro", cloudTrial: true });
    expect((await team.signed("POST", "/api/cloud/plan", { v: 1, tier: "pro", trial: false })).status).toBe(200);
    expect((await as("ada", "GET", "/api/config")).body).toMatchObject({ cloudPlan: "pro", cloudTrial: false });
    expect((await send()).status).toBeLessThan(300);
    await until(idle);
    expect((await as("ada", "POST", path, { enabled: false })).status).toBe(200);
  });

  it("refuses a Bot API turn every way out, and a teammate who leaves takes the key they made", async () => {
    const fenced = (await as("ada", "POST", "/api/bots", { name: "Fenced" })).body.bot as Bot;
    const path = `/api/bots/${fenced.id}/bot-api`;
    const FINN = { email: "finn@acme.test", role: "member" as const };
    token.finn = (await team.pair(FINN)).token!;
    expect((await share("ada", fenced.id, { everyone: "none", people: { [FINN.email]: "edit" } })).status).toBe(200);
    expect((await as("ada", "PATCH", `/api/bots/${fenced.id}`, { approvalMode: "full", applyToAllThreads: true })).status).toBe(200);
    const key = (await as("finn", "POST", path, { enabled: true })).body.key as string;
    const hooks = `${team.base.replace(/:(\d+)$/, (_, port) => `:${Number(port) + 1}`)}/hooks/api/bots/${fenced.id}/messages`;
    const send = () => fetch(hooks, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ message: "Fence check" }) });
    const answered = await send();
    expect(answered.status).toBe(200);
    const thread = (await answered.json() as { thread: string }).thread;
    const turnToken = await team.capability(fenced.id, thread);
    const internal = (method: string, route: string, body?: unknown) => fetch(`${team.base}${route}${route.includes("?") ? "&" : "?"}fromBotId=${fenced.id}`, {
      method, headers: { authorization: `Bearer ${turnToken}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const ways: Array<[string, string, unknown?]> = [
      ["POST", "/api/internal/threads", { fromBotId: fenced.id, fromThreadId: thread, title: "Own", message: "Run a shell" }],
      ["GET", "/api/internal/threads"],
      ["POST", "/api/internal/trigger-requests", { action: "create", when: "schedule", name: "Later", prompt: "x" }],
      ["POST", "/api/internal/routine-requests", { name: "Later", prompt: "x" }],
      ["POST", "/api/internal/webhook-requests", { name: "In", prompt: "x" }],
      ["POST", "/api/internal/profile-requests", { soul: "new" }],
      ["POST", "/api/internal/model-requests", { model: "x" }],
      ["POST", "/api/internal/skills", { action: "create" }],
      ["POST", "/api/internal/memory", { text: "x" }],
      ["POST", "/api/internal/team-memory", { text: "x" }],
      ["GET", "/api/internal/session-search?q=pay"],
      ["GET", "/api/internal/session-read?threadId=x"],
      ["POST", "/api/internal/coordinate-bots", { to: "x" }],
      ["POST", "/api/internal/create-bot", { name: "x" }],
      ["POST", "/api/internal/post-to-room", { text: "x" }],
      ["POST", "/api/internal/manage-room", {}],
      ["POST", "/api/internal/fill-login", {}],
      ["POST", "/api/internal/retry-thread", {}],
      ["POST", "/api/internal/computer/select", {}],
      ["POST", "/api/internal/computer/mcp", {}],
      ["POST", "/api/internal/browser/mcp", {}],
      ["POST", "/api/internal/connectors/mcp", {}],
      ["POST", "/api/internal/phone/claim", {}],
      ["GET", "/api/internal/shared-computers"],
      ["POST", "/api/internal/vm-exec", { command: "id" }],
      ["POST", "/api/internal/team-setup-requests", {}],
    ];
    for (const [method, route, body] of ways) {
      const refused = await internal(method, route, body);
      expect(refused.status, `${method} ${route}`).toBe(403);
      expect((await refused.json() as { error: string }).error, `${method} ${route}`).toMatch(/came in through the Bot API/);
    }
    const before = (await botOf("ada", fenced.id) as unknown as { tasks: unknown[] }).tasks.length;
    expect((await botOf("ada", fenced.id) as unknown as { tasks: unknown[] }).tasks).toHaveLength(before);

    // The same token on the person's own conversation is not fenced: the gate is the thread, not the bot.
    const own = await team.capability(fenced.id, fenced.threadId);
    const search = await fetch(`${team.base}/api/internal/session-search?fromBotId=${fenced.id}&q=Fence`, { headers: { authorization: `Bearer ${own}`, "content-type": "application/json" } });
    expect(search.status).toBe(200);
    expect((await search.json() as { hits: Array<{ threadId: string }> }).hits.map((hit) => hit.threadId)).not.toContain(thread);

    expect((await team.signed("POST", "/api/cloud/team/member-left", { v: 1, email: FINN.email })).status).toBeLessThan(300);
    expect((await send()).status).toBe(403);
    await until(idle);
  });

  it("relays another app's message only for a person who can chat with the bot", async () => {
    const relay = async (email: string | undefined, n: number) => {
      const leaf = (await as("ada", "GET", `/api/threads/${payroll.threadId}/messages?limit=1`)).body.activeLeafId ?? null;
      const mode = ((await botOf("ada", payroll.id)) as { approvalMode?: string }).approvalMode;
      const res = await fetch(`${team.base}/api/bots/${payroll.id}/messages/guarded`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ threadId: payroll.threadId, sendId: `slackjob_bot_access_${n}`, text: "From the other app", expectedActiveLeafId: leaf, expectedApprovalMode: mode,
          ...(email ? { onBehalfOf: { email } } : {}) }),
      });
      return { status: res.status, body: await res.json() as { error?: string } };
    };
    expect(await relay(BOB.email, 1)).toMatchObject({ status: 403 });
    expect(await relay(EVE.email, 2)).toMatchObject({ status: 403 });
    expect(await relay(undefined, 3)).toMatchObject({ status: 403 });
    const cara = await relay(CARA.email, 4);
    expect(cara.status, JSON.stringify(cara.body)).toBe(202);
    await until(idle);
    expect((await relay(ADA.email, 5)).status).toBe(202);
    await until(idle);
  });

  it("sends a level change down each person's live stream, and a removal ends their stream and takes the bot away", async () => {
    const bob = await listen("bob");
    try {
      const raised = await share("dan", payroll.id, { everyone: "none", people: { [BOB.email]: "chat", [CARA.email]: "chat", [DAN.email]: "edit" } });
      expect(raised.status, JSON.stringify(raised.body)).toBe(200);
      await until(() => bob.frames().some((frame) => frame.kind === "bot" && frame.bot?.id === payroll.id && frame.bot.yourAccess === "chat"), 10_000);
      expect(bob.frames().filter((frame) => frame.kind === "bot" && frame.bot?.id === payroll.id).every((frame) => frame.bot.access === undefined)).toBe(true);
      expect(bob.ended()).toBe(false);
      expect((await as("bob", "POST", `/api/bots/${payroll.id}/tasks`, { title: "Now I can" })).status).toBe(201);
    } finally {
      await bob.close();
    }
    const again = await listen("bob");
    try {
      expect((await share("ada", payroll.id, { everyone: "none", people: { [CARA.email]: "chat", [DAN.email]: "edit", [EVE.email]: "view" } })).status).toBe(200);
      await until(() => again.ended(), 10_000);
      expect((await bots("bob")).some((bot) => bot.id === payroll.id)).toBe(false);
      expect((await as("bob", "GET", `/api/threads/${payroll.threadId}/messages`)).status).toBe(404);
      expect((await as("bob", "POST", `/api/bots/${payroll.id}/messages`, { text: "Still here?" })).status).toBe(404);
      expect((await botOf("eve", payroll.id))).toMatchObject({ yourAccess: "view" });
      expect((await as("eve", "POST", `/api/bots/${payroll.id}/tasks`, { title: "Not yet" })).status).toBe(403);
    } finally {
      await again.close();
    }
  });

  it("ends only the streams of the people a sharing change concerns, all of each person's, and every member's when it opens to everyone", async () => {
    const people = (levels: Record<string, string>) => ({ everyone: "none", people: levels });
    expect((await share("ada", helpdesk.id, { everyone: "view", people: {} })).status).toBe(200);
    expect((await share("ada", payroll.id, people({ [BOB.email]: "view", [CARA.email]: "chat", [DAN.email]: "chat" }))).status).toBe(200);
    const started = await as("cara", "POST", `/api/bots/${payroll.id}/tasks`, { title: "Cara and Dan" });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const conversation = started.body.task.threadId as string;
    const between = await as("cara", "POST", `/api/bots/${payroll.id}/tasks/${conversation}/share`, { with: { email: DAN.email } });
    expect(between.status, JSON.stringify(between.body)).toBe(200);
    const desk = await as("ada", "POST", "/api/groups", { memberIds: [payroll.id, mirror.id], name: "Pay desk 2", setup: { bulletin: "", defaultResponder: { kind: "everyone" } } });
    expect(desk.status, JSON.stringify(desk.body)).toBe(201);
    const deskThread = desk.body.group.threadId as string;
    const reads = async (who: string, threadId: string) => (await as(who, "GET", `/api/threads/${threadId}/messages`)).status;

    const windows = [["ada", "ada"], ["bob", "bob"], ["bob's phone", "bob"], ["cara", "cara"], ["dan", "dan"], ["eve", "eve"]] as const;
    const open = new Map<string, Awaited<ReturnType<typeof listen>>>();
    const openAll = async () => { for (const [name, who] of windows) if (open.get(name)?.ended() !== false) open.set(name, await listen(who)); };
    let turn = 0;
    /** The windows a change to Payroll's sharing ended; every other one was sent the event that came next. */
    const ended = async (access: unknown, method = "PUT") => {
      await openAll();
      expect((await as("ada", method, `/api/bots/${payroll.id}/access`, access)).status).toBe(200);
      const title = `Desk ${turn += 1}`;
      expect((await as("ada", "PATCH", `/api/bots/${helpdesk.id}`, { title })).status).toBe(200);
      const next = (stream: Awaited<ReturnType<typeof listen>>) => stream.frames().some((frame) => frame.kind === "bot" && frame.bot?.id === helpdesk.id && frame.bot.title === title);
      await until(() => [...open.values()].every((stream) => stream.ended() || next(stream)), 10_000);
      return windows.map(([name]) => name).filter((name) => open.get(name)!.ended());
    };
    try {
      expect(await reads("bob", deskThread)).toBe(200);
      expect(await ended(people({ [CARA.email]: "chat", [DAN.email]: "chat" })), "Bob loses it and its room").toEqual(["bob", "bob's phone"]);
      expect(await botOf("bob", payroll.id)).toBeUndefined();
      expect(await reads("bob", deskThread)).toBe(404);

      expect(await ended(people({ [BOB.email]: "view", [CARA.email]: "chat", [DAN.email]: "chat" })), "Bob gains it").toEqual(["bob", "bob's phone"]);
      expect(await botOf("bob", payroll.id)).toMatchObject({ yourAccess: "view" });

      expect(await ended(people({ [CARA.email]: "view", [DAN.email]: "chat" })), "Cara keeps it at another level").toEqual(["bob", "bob's phone", "cara"]);
      expect(await botOf("cara", payroll.id)).toMatchObject({ yourAccess: "view" });

      expect(await reads("dan", conversation)).toBe(200);
      expect(await ended(people({ [CARA.email]: "view" })), "Dan loses the conversation Cara shared with them").toEqual(["dan"]);
      expect(await reads("dan", conversation)).toBe(404);
      expect(await reads("cara", conversation)).toBe(200);

      expect(await ended({ everyone: "view", people: {} }), "it opens to everyone").toEqual(["bob", "bob's phone", "cara", "dan", "eve"]);
      expect(await botOf("eve", payroll.id)).toMatchObject({ yourAccess: "view" });

      expect(await ended({ everyone: "none", people: { [BOB.email]: "view", [DAN.email]: "chat" } }, "PATCH"), "only the people added see it again").toEqual(["bob", "bob's phone", "cara", "dan", "eve"]);
      expect(await ended({ people: { [CARA.email]: "chat" } }, "PATCH"), "one change: Cara is added").toEqual(["cara"]);
      expect(await ended({ people: { [DAN.email]: null } }, "PATCH"), "and Dan is taken out").toEqual(["dan"]);
      expect([(await botOf("bob", payroll.id))?.yourAccess, (await botOf("cara", payroll.id))?.yourAccess, await botOf("dan", payroll.id)]).toEqual(["view", "chat", undefined]);
    } finally {
      for (const stream of open.values()) await stream.close();
    }
  });

  it("cuts someone taken out off in every open window at once, and a window whose connection had dropped comes back to nothing of the bot", async () => {
    const people = (levels: Record<string, string>) => ({ everyone: "none", people: levels });
    expect((await share("ada", payroll.id, people({ [BOB.email]: "view", [CARA.email]: "chat" }))).status).toBe(200);
    const [laptop, phone, tablet, cara, carasPhone] = await Promise.all(["bob", "bob", "bob", "cara", "cara"].map((who) => listen(who)));
    const back: Array<Awaited<ReturnType<typeof listen>>> = [];
    const titled = async (id: string, title: string) => expect((await as("ada", "PATCH", `/api/bots/${id}`, { title })).status).toBe(200);
    const heard = (stream: Awaited<ReturnType<typeof listen>>, title: string) => stream.frames().some((frame) => frame.kind === "bot" && frame.bot?.title === title);
    try {
      await titled(payroll.id, "Pays on the 25th");
      await until(() => [laptop, phone, tablet, cara, carasPhone].every((stream) => heard(stream!, "Pays on the 25th")), 10_000);
      await Promise.all([tablet!.close(), carasPhone!.close()]);

      expect((await share("ada", payroll.id, people({ [CARA.email]: "chat" }))).status).toBe(200);
      await titled(payroll.id, "Pays a day late");
      await until(() => heard(cara!, "Pays a day late"), 10_000);
      await until(() => laptop!.ended() && phone!.ended(), 2_000);
      expect(cara!.ended()).toBe(false);
      expect([laptop, phone].some((stream) => heard(stream!, "Pays a day late"))).toBe(false);

      for (const stream of [laptop, phone, tablet]) back.push(await listen("bob", stream!.cursor()));
      await titled(payroll.id, "Pays two days late");
      await titled(helpdesk.id, "Back at the desk");
      await until(() => back.every((stream) => heard(stream, "Back at the desk")), 10_000);
      for (const stream of back) {
        expect(stream.frames()[0]).toMatchObject({ kind: "hello", resumed: false });
        expect(JSON.stringify(stream.frames())).not.toContain(payroll.id);
        expect(JSON.stringify(stream.frames())).not.toContain("days late");
      }
      expect(await botOf("bob", payroll.id)).toBeUndefined();
      expect((await as("bob", "GET", `/api/threads/${payroll.threadId}/messages`)).status).toBe(404);

      const returned = await listen("cara", carasPhone!.cursor());
      back.push(returned);
      expect(returned.frames()[0]).toMatchObject({ kind: "hello", resumed: false });
      expect(await botOf("cara", payroll.id)).toMatchObject({ yourAccess: "chat", title: "Pays two days late" });
    } finally {
      for (const stream of [laptop, phone, tablet, cara, carasPhone, ...back]) await stream!.close();
      await share("ada", payroll.id, { everyone: "view", people: {} });
    }
  });

  const onlyCara: Array<[string, () => ReturnType<typeof as>]> = [
    ["sharing", () => share("ada", payroll.id, { everyone: "none", people: { [CARA.email]: "chat" } })],
    ["visibility", () => as("ada", "PATCH", `/api/bots/${payroll.id}`, { visibility: { people: [CARA.email] } })],
  ];
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each(onlyCara)("cuts someone taken out off although saving the bot's %s fails, and keeps everyone else connected", async (_written, write) => {
    const people = (levels: Record<string, string>) => ({ everyone: "none", people: levels });
    expect((await share("ada", payroll.id, people({ [BOB.email]: "view", [CARA.email]: "chat" }))).status).toBe(200);
    const [laptop, phone, cara] = await Promise.all(["bob", "bob", "cara"].map((who) => listen(who)));
    const data = join(team.home, ".openmausbot");
    try {
      chmodSync(data, 0o555);
      const refused = await write();
      chmodSync(data, 0o755);
      expect(refused.status, JSON.stringify(refused.body)).toBe(500);
      await until(() => laptop!.ended() && phone!.ended(), 2_000);
      expect(await botOf("bob", payroll.id)).toBeUndefined();
      expect((await as("bob", "GET", `/api/threads/${payroll.threadId}/messages`)).status).toBe(404);

      expect((await as("ada", "PATCH", `/api/bots/${payroll.id}`, { title: "Saved again" })).status).toBe(200);
      await until(() => cara!.frames().some((frame) => frame.kind === "bot" && frame.bot?.title === "Saved again"), 10_000);
      expect(cara!.ended()).toBe(false);
    } finally {
      chmodSync(data, 0o755);
      for (const stream of [laptop, phone, cara]) await stream!.close();
      await share("ada", payroll.id, { everyone: "view", people: {} });
    }
  });

  it("lets everyone in the team view a bot set to Everyone · Can view, and admins edit it whatever its sharing", async () => {
    expect((await share("ada", helpdesk.id, { everyone: "view", people: { [CARA.email]: "chat" } })).status).toBe(200);
    expect((await botOf("eve", helpdesk.id))).toMatchObject({ yourAccess: "view" });
    expect((await botOf("cara", helpdesk.id))).toMatchObject({ yourAccess: "chat" });
    expect((await as("eve", "POST", `/api/bots/${helpdesk.id}/messages`, { text: "Hi" })).status).toBe(403);
    expect((await as("ada", "PATCH", `/api/bots/${helpdesk.id}`, { soul: "Help." })).status).toBe(200);
    expect((await share("olive", helpdesk.id, { everyone: "chat", people: {} })).status).toBe(200);
    expect((await botOf("eve", helpdesk.id))).toMatchObject({ yourAccess: "chat" });
  });
});

describe("the owner of a bot", () => {
  it("can always edit it, sees it while only the people added do, and keeps editing after handing it on", async () => {
    const made = await as("ada", "POST", "/api/bots", { name: "Bob's desk", reportsTo: BOB.email });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const desk = made.body.bot as Bot;
    expect((await share("ada", desk.id, { everyone: "none", people: {} })).status).toBe(200);
    expect((await botOf("bob", desk.id))).toMatchObject({ yourAccess: "edit" });
    expect(await botOf("cara", desk.id)).toBeUndefined();
    expect((await as("bob", "PATCH", `/api/bots/${desk.id}`, { soul: "Bob's way." })).status).toBe(200);
    const handed = await as("bob", "PUT", `/api/bots/${desk.id}/reports-to`, { email: CARA.email });
    expect(handed.status, JSON.stringify(handed.body)).toBe(200);
    expect((await botOf("cara", desk.id))).toMatchObject({ yourAccess: "edit" });
    expect((await botOf("bob", desk.id))).toMatchObject({ yourAccess: "edit" });
    expect((await botOf("ada", desk.id))?.access?.people).toEqual({ [BOB.email]: "edit" });
  });

  it("keeps a person's own MausBot private to them", async () => {
    const own = (await bots("eve")).find((bot) => (bot as { defaultBot?: { person?: string } }).defaultBot?.person === EVE.email);
    expect(own).toMatchObject({ yourAccess: "edit" });
    expect(await botOf("cara", own!.id)).toBeUndefined();
  });
});

describe("copying connected-app access to several bots", () => {
  const APPLY = "/api/bots/access/bulk-apply", UNDO = "/api/bots/access/bulk-undo";
  const READS = { gmail: "read" };
  type AppsBot = Bot & { connectorScopes?: { apps: Record<string, string> }; defaultBot?: { person?: string } };
  let source: AppsBot, target: AppsBot, chatOnly: AppsBot, adminsOnly: AppsBot, caras: AppsBot;
  const appsOf = async (who: string, id: string) => (await botOf(who, id) as AppsBot | undefined)?.connectorScopes?.apps;
  const apply = (who: string, sourceBotId: string, targetBotIds: string[]) => as(who, "POST", APPLY, { sourceBotId, targetBotIds, confirmWiden: true });

  beforeAll(async () => {
    const create = async (name: string, access: { everyone: string; people: Record<string, string> }, apps: Record<string, string>) => {
      const made = await as("ada", "POST", "/api/bots", { name });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      expect((await share("ada", made.body.bot.id, access)).status).toBe(200);
      expect((await as("ada", "PATCH", `/api/bots/${made.body.bot.id}`, { connectorScopes: { apps } })).status).toBe(200);
      return made.body.bot as AppsBot;
    };
    const dans = { everyone: "none", people: { [DAN.email]: "edit", [BOB.email]: "chat" } };
    source = await create("Mail reader", dans, READS);
    target = await create("Mail helper", dans, {});
    chatOnly = await create("Front desk", { everyone: "chat", people: {} }, {});
    adminsOnly = await create("Board papers", { everyone: "none", people: {} }, {});
    caras = (await bots("cara") as AppsBot[]).find((bot) => bot.defaultBot?.person === CARA.email)!;
    expect(caras, "Cara has a MausBot of her own").toBeTruthy();
  });

  it.each(["olive", "ada", "dan"])("copies and undoes for %s, who can edit every bot in it", async (who) => {
    const copied = await apply(who, source.id, [target.id]);
    expect(copied.status, JSON.stringify(copied.body)).toBe(200);
    expect(copied.body).toMatchObject({ changed: 1, bots: [{ id: target.id }] });
    expect(await appsOf(who, target.id)).toEqual(READS);
    const undone = await as(who, "POST", UNDO, { token: copied.body.undoToken });
    expect(undone.status, JSON.stringify(undone.body)).toBe(200);
    expect(await appsOf(who, target.id)).toEqual({});
  });

  it("refuses a bot the person sees but cannot edit, as the source, a target or in an Undo, and changes nothing", async () => {
    for (const [who, from, to] of [["bob", source.id, [target.id]], ["dan", source.id, [target.id, chatOnly.id]], ["dan", chatOnly.id, [target.id]]] as const) {
      expect((await apply(who, from, [...to])).status, `${who}: ${from} to ${to.join()}`).toBe(403);
    }
    expect(await appsOf("ada", target.id)).toEqual({});
    const adas = await apply("ada", source.id, [target.id, chatOnly.id, adminsOnly.id]);
    expect(adas.body).toMatchObject({ changed: 3 });
    for (const who of ["bob", "dan"]) expect((await as(who, "POST", UNDO, { token: adas.body.undoToken })).status, who).toBe(403);
    expect(await appsOf("ada", target.id)).toEqual(READS);
    expect((await as("ada", "POST", UNDO, { token: adas.body.undoToken })).status).toBe(200);
    for (const bot of [target, chatOnly, adminsOnly]) expect(await appsOf("ada", bot.id)).toEqual({});
  });

  it("answers for a bot hidden from the person exactly as for an id no bot has, as the source or among the targets", async () => {
    const carasBefore = await botOf("cara", caras.id);
    for (const [who, hidden] of [["olive", caras], ["ada", caras], ["dan", caras], ["bob", caras], ["dan", adminsOnly], ["bob", adminsOnly]] as const) {
      const missing = randomUUID();
      expect(await botOf(who, hidden.id), `${who} is not shown ${hidden.name}`).toBeUndefined();
      for (const ask of [(id: string) => apply(who, id, [target.id]), (id: string) => apply(who, source.id, [id]),
        (id: string) => apply(who, source.id, [target.id, id]), (id: string) => apply(who, source.id, [chatOnly.id, id])]) {
        const told = await ask(hidden.id);
        expect(told, `${who}, ${hidden.name}`).toEqual(await ask(missing));
        expect([403, 404]).toContain(told.status);
      }
    }
    expect(await appsOf("ada", target.id)).toEqual({});
    expect(await botOf("cara", caras.id)).toEqual({ ...carasBefore, asOf: expect.any(String) });
  });

  it("lets Cara copy to and from her own MausBot, and nobody undo it for her", async () => {
    const own = await share("ada", source.id, { everyone: "none", people: { [CARA.email]: "edit", [DAN.email]: "edit", [BOB.email]: "chat" } });
    expect(own.status).toBe(200);
    const before = await appsOf("cara", caras.id);
    const copied = await apply("cara", source.id, [caras.id]);
    expect(copied.status, JSON.stringify(copied.body)).toBe(200);
    expect(await appsOf("cara", caras.id)).toEqual(READS);
    for (const who of ["olive", "ada", "dan"]) {
      const refused = await as(who, "POST", UNDO, { token: copied.body.undoToken });
      expect(refused.status, who).toBe(403);
      expect(JSON.stringify(refused.body)).not.toContain(caras.name);
    }
    expect((await as("cara", "POST", UNDO, { token: copied.body.undoToken })).status).toBe(200);
    expect(await appsOf("cara", caras.id)).toEqual(before);
    // The admins' Activity lists the copies to team bots, and none to her own.
    for (const who of ["olive", "ada"]) {
      const activity = JSON.stringify((await as(who, "GET", "/api/admin-activity?limit=200")).body);
      expect(activity, who).toContain("bot.access.bulk-apply");
      expect(activity, who).toContain(target.id);
      expect(activity, who).not.toContain(caras.id);
    }
  });
});

describe("bots set up before levels", () => {
  it("keep what their visibility gave: everyone can chat, listed people can chat, and admins only stays admins only", async () => {
    const make = async (name: string, visibility: unknown) => {
      const created = await as("ada", "POST", "/api/bots", { name, visibility });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      return created.body.bot as Bot;
    };
    const open = await make("Open desk", "everyone");
    const listed = await make("Listed desk", { people: [BOB.email, "@acme.test"] });
    const board = await make("Board desk", "admins");
    expect((await botOf("ada", open.id))?.access).toEqual({ everyone: "chat", people: {} });
    expect((await botOf("eve", open.id))).toMatchObject({ yourAccess: "chat" });
    expect((await botOf("ada", listed.id))?.access).toEqual({ everyone: "none", people: { [BOB.email]: "chat", "@acme.test": "chat" } });
    expect((await botOf("cara", listed.id))).toMatchObject({ yourAccess: "chat" });
    expect((await as("cara", "POST", `/api/bots/${listed.id}/tasks`, { title: "As before" })).status).toBe(201);
    expect((await botOf("ada", board.id))?.access).toEqual({ everyone: "none", people: {} });
    expect(await botOf("bob", board.id)).toBeUndefined();
    expect((await botOf("olive", board.id))).toMatchObject({ yourAccess: "edit" });
    // An older app's visibility change on a team sets the matching sharing.
    expect((await as("ada", "PATCH", `/api/bots/${board.id}`, { visibility: { people: [DAN.email] } })).status).toBe(200);
    expect((await botOf("ada", board.id))?.access).toEqual({ everyone: "none", people: { [DAN.email]: "chat" } });
    expect((await botOf("dan", board.id))).toMatchObject({ yourAccess: "chat" });
  });
});

describe("asking to chat", () => {
  type Row = { id: string; kind: string; tab: string; text: string; card?: { requestId?: string; accessRequest?: { botId: string; email: string }; answered?: string; answeredText?: string } };
  const inbox = async (who: string) => (await as(who, "GET", "/api/inbox")).body as { threadId: string; rows: Row[] };
  const asks = async (who: string, botId: string) => (await inbox(who)).rows.filter((row) => row.card?.accessRequest?.botId === botId);
  const answer = async (who: string, row: Row, message: string) => {
    const { threadId } = await inbox(who);
    return as(who, "POST", `/api/threads/${threadId}/respond`, { requestId: row.card!.requestId, behavior: "answer", message });
  };

  it("puts one Allow / Not now card in the owner's inbox; Not now changes nothing, Allow lets them chat at once and tells them", async () => {
    const made = await as("ada", "POST", "/api/bots", { name: "Ledger", reportsTo: DAN.email });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const ledger = made.body.bot as Bot;
    expect((await share("ada", ledger.id, { everyone: "none", people: { [BOB.email]: "view" } })).status).toBe(200);
    expect((await as("cara", "POST", `/api/bots/${ledger.id}/access-request`)).status, "someone who can't see it").toBe(404);
    expect((await as("dan", "POST", `/api/bots/${ledger.id}/access-request`)).status, "its owner edits it already").toBe(409);

    const asked = await as("bob", "POST", `/api/bots/${ledger.id}/access-request`);
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    expect(asked.body.asked).toEqual([{ email: DAN.email, name: "Dan" }]);
    expect((await as("bob", "POST", `/api/bots/${ledger.id}/access-request`)).body.asked, "asking again sends nothing new").toEqual([{ email: DAN.email, name: "Dan" }]);
    expect(await botOf("bob", ledger.id), "his own copy says so, on every device and after a reload").toMatchObject({ yourAccess: "view", accessAsked: ["Dan"] });
    for (const other of ["dan", "ada"]) expect(await botOf(other, ledger.id), other).not.toHaveProperty("accessAsked");
    const [card] = await asks("dan", ledger.id);
    expect(await asks("dan", ledger.id)).toHaveLength(1);
    expect(card).toMatchObject({ kind: "ask", tab: "needs-you", card: { accessRequest: { botId: ledger.id, email: BOB.email } } });
    expect(await asks("ada", ledger.id), "the owner decides, not every admin").toEqual([]);
    const danInbox = (await inbox("dan")).threadId;
    expect((await as("bob", "POST", `/api/threads/${danInbox}/respond`, { requestId: card!.card!.requestId, behavior: "answer", message: "Allow" })).status, "the asker can't answer it").toBe(404);

    expect((await answer("dan", card!, "Not now")).status).toBe(200);
    expect(await botOf("bob", ledger.id)).toMatchObject({ yourAccess: "view" });
    expect(await botOf("bob", ledger.id), "he may ask again").not.toHaveProperty("accessAsked");
    expect((await asks("dan", ledger.id))[0]).toMatchObject({ tab: "done", card: { answeredText: "Not now" } });

    expect((await as("bob", "POST", `/api/bots/${ledger.id}/access-request`)).status, "a new ask after Not now").toBe(201);
    const again = (await asks("dan", ledger.id)).find((row) => !row.card?.answered)!;
    const allowed = await answer("dan", again, "Allow");
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
    expect(allowed.body).toMatchObject({ outcome: "allowed" });
    expect((await botOf("bob", ledger.id))).toMatchObject({ yourAccess: "chat" });
    expect(await botOf("bob", ledger.id)).not.toHaveProperty("accessAsked");
    expect((await botOf("dan", ledger.id))?.access?.people).toEqual({ [BOB.email]: "chat" });
    expect((await as("bob", "POST", `/api/bots/${ledger.id}/tasks`, { title: "Now mine" })).status).toBe(201);
    expect((await inbox("bob")).rows.some((row) => row.kind === "notice" && row.text === "Dan let you chat with Ledger.")).toBe(true);
    expect((await as("bob", "POST", `/api/bots/${ledger.id}/access-request`)).status).toBe(409);
  });

  it("lets only someone who can edit the bot allow it", async () => {
    const made = await as("ada", "POST", "/api/bots", { name: "Atlas", reportsTo: CARA.email });
    const atlas = made.body.bot as Bot;
    expect((await share("ada", atlas.id, { everyone: "none", people: { [EVE.email]: "view" } })).status).toBe(200);
    expect((await as("eve", "POST", `/api/bots/${atlas.id}/access-request`)).status).toBe(201);
    const [card] = await asks("cara", atlas.id);
    // Cara stops owning it before she answers: her Allow no longer lets anyone in.
    expect((await as("ada", "PUT", `/api/bots/${atlas.id}/reports-to`, { email: null })).status).toBe(200);
    expect((await as("ada", "PUT", `/api/bots/${atlas.id}/access`, { everyone: "none", people: { [EVE.email]: "view" } })).status).toBe(200);
    const refused = await answer("cara", card!, "Allow");
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
    expect((await botOf("eve", atlas.id))).toMatchObject({ yourAccess: "view" });
  });

  it("shows each sharing change, answered ask and owner hand-over in the admins' Activity", async () => {
    type Entry = { who: string; action: string; target?: { id: string; name?: string }; after?: Record<string, unknown> };
    const activity = async (who = "ada") => ((await as(who, "GET", "/api/admin-activity?what=visibility")).body.entries ?? []) as Entry[];
    const made = await as("ada", "POST", "/api/bots", { name: "Archive", reportsTo: CARA.email });
    const archive = made.body.bot as Bot;
    expect((await share("ada", archive.id, { everyone: "none", people: { [EVE.email]: "view" } })).status).toBe(200);
    expect((await as("eve", "POST", `/api/bots/${archive.id}/access-request`)).status).toBe(201);
    expect((await answer("cara", (await asks("cara", archive.id))[0]!, "Allow")).status).toBe(200);
    expect((await as("ada", "PUT", `/api/bots/${archive.id}/reports-to`, { email: DAN.email })).status).toBe(200);
    await until(async () => (await activity()).filter((entry) => entry.target?.id === archive.id).length >= 2);
    const rows = (await activity()).filter((entry) => entry.target?.id === archive.id);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: "access.update", target: expect.objectContaining({ name: "Archive" }), after: { access: { everyone: "none", people: { [EVE.email]: "view" } } } }),
      expect.objectContaining({ action: "access.allow", who: expect.stringContaining(CARA.email) }),
    ]));
    await until(async () => ((await as("ada", "GET", "/api/admin-activity?what=bot")).body.entries as Entry[]).some((entry) => entry.action === "owner.update" && entry.target?.id === archive.id));
    expect((await as("bob", "GET", "/api/admin-activity?what=visibility")).status, "a member never reads it").toBe(403);
  });
});
