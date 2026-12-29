import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import { CONVERSATION_SHARES_FILE } from "./host/conversation-shares.ts";
import { createTeamSlackHost } from "./host/team-slack-host.ts";
import { cloudOwnerSession } from "./mcp-link-place.ts";
import type { RequestAuth } from "./request-auth.ts";
import { SessionRegistry } from "./sessions.ts";
import { teamSlackMessageSchema } from "./team-slack.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { ask, label, launchTeamsCloud, messages } from "./testing/msteams-cloud.ts";

let world: Awaited<ReturnType<typeof launchTeamsCloud>>;
let paired: string;
type Bot = { id: string; name: string; defaultBot?: unknown; tasks?: { threadId: string; title: string; shared?: boolean }[] };
async function request<T = unknown>(token: string | null, path: string, body?: unknown) {
  const { fx } = world;
  const response = await fetch(`${fx.cloudBase}${path}`, { method: body ? "POST" : "GET",
    headers: { ...fx.edge, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  return { status: response.status, body: await response.json() as T };
}
const bots = async () => (await request<{ bots: Bot[] }>(world.fx.owner, "/api/bots?messages=0")).body.bots;

beforeAll(async () => {
  world = await launchTeamsCloud("personal");
  const grant = await world.fx.grant(label);
  const session = await request<{ token: string }>(null, "/api/auth/pair", { code: grant.code });
  expect(session.status).toBe(200);
  paired = session.body.token;
  expect((await request(world.fx.owner, "/api/bots", { name: "Scout" })).status).toBe(201);
}, hostTimeout(180_000));
afterAll(async () => { await world?.close(); });

it("lists all the owner's bots and takes private messages for the default and a named bot", async () => {
  const list = await request<{ bots: Bot[] }>(paired, "/api/slack/team/bots");
  const all = await bots();
  expect(list.status).toBe(200);
  expect(list.body.bots.map((bot: Bot) => bot.id).sort()).toEqual(all.map((bot) => bot.id).sort());
  const defaultBot = all.find((bot) => bot.defaultBot)!, scout = all.find((bot) => bot.name === "Scout")!;
  for (const [bot, input] of [[defaultBot, ask("personal", "Private notes")], [scout, ask("personal", "Any news?", { name: "SCOUT" })]] as const) {
    const sent = await request<{ bot: Bot; conversationId: string }>(paired, messages, input);
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    expect(sent.body.bot.id).toBe(bot.id);
    const report = await world.finished(input.id);
    expect(report.conversationId).toBe(sent.body.conversationId);
    expect(report.text).toBe(bot === scout ? "All clear." : "Noted.");
    const task = (await bots()).find((item) => item.id === bot.id)?.tasks?.find((item) => item.threadId === report.conversationId);
    expect(task?.title).toBe(`Teams chat: ${input.text}`);
    expect(task?.shared).toBeUndefined();
  }
  expect(existsSync(world.data(CONVERSATION_SHARES_FILE))).toBe(false);
}, hostTimeout(150_000));

it("rejects channel deliveries and requests with no session", async () => {
  expect(await request(paired, messages, ask("channel", "Any news?"))).toMatchObject({ status: 400, body: { code: "invalid_message" } });
  expect((await request(null, messages, ask("personal", "Private notes"))).status).toBe(403);
});

it("returns not_a_member before reading any bots for a non-owner session", async () => {
  // Personal Cloud HTTP authentication rejects non-admin sessions before they reach the host.
  const dataDir = join(world.fx.root, "non-owner");
  const registry = new SessionRegistry({ file: join(dataDir, "sessions.json") });
  const { token } = registry.issue({ label: "Guest", scopes: ["client"] });
  const auth: RequestAuth = { kind: "session", session: registry.authenticate(token)!, via: "bearer", scopes: ["client"] };
  const unreachable = (): never => { throw new Error("A guest reached the owner's data."); };
  const host = createTeamSlackHost({
    dataDir, cloudHome: { team: null, machineId: "fixture", adminOrigin: "https://cloud.example.test", publicOrigin: "https://home.example.test", bootstrapSecret: randomBytes(32).toString("hex") },
    owner: (by) => cloudOwnerSession(by) ? "owner" : null, setTimer: () => ({}), reporter: unreachable,
    store: { get bots(): never { return unreachable(); }, bot: unreachable, botByThread: unreachable, taskByThread: unreachable, createTask: unreachable, activePath: unreachable, onChange: () => () => {} },
    visibleFor: unreachable, sender: unreachable, trigger: unreachable, actor: unreachable, audienceOf: unreachable,
    starters: { set: unreachable }, shareFromChat: unreachable, discard: unreachable, send: unreachable, busy: unreachable,
    handedOn: unreachable, request: unreachable, stopRefusal: unreachable, removeRefusal: unreachable, stopThread: unreachable, language: unreachable,
  })!;
  const input = teamSlackMessageSchema.parse(ask("personal", "Private notes"));
  for (const result of [host.bots(auth), await host.message(auth, input), await host.stop(auth, input.id)])
    expect(result).toMatchObject({ status: 404, body: { code: "not_a_member" } });
});
