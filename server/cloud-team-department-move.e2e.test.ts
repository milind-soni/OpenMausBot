// A bot leaves a department on a real Team Cloud, by every way there is: the people who had it only through that
// department lose it at once, in every open window, and in one that was away then as soon as it is back. So do those who
// come off the department's list, whose windows load everything again while the others stay open.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "../scripts/testing/cloud-send-fixture.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const PEOPLE = { olive: { email: "olive@acme.test", role: "owner" }, bob: { email: "bob@acme.test", role: "member" }, cara: { email: "cara@acme.test", role: "member" } } as const;
type Who = keyof typeof PEOPLE;
let fx: CloudSendFixture, team: CloudTeamFixture;
const tokens = {} as Record<Who, string>;
const as = (who: Who, method: string, path: string, body?: unknown) => team.as(tokens[who], method, path, body);
const sees = async (who: Who, bot: string) => (await as(who, "GET", `/api/bots/${bot}/bot-api`)).status !== 404 && JSON.stringify((await as(who, "GET", "/api/bots?messages=0")).body).includes(bot);

type Frame = { kind?: string; botId?: string; cursor?: string; resumed?: boolean };
async function listen(who: Who, since?: string) {
  const stop = new AbortController();
  const stream = await fetch(`${team.base}/api/events${since ? `?since=${encodeURIComponent(since)}` : ""}`, { signal: stop.signal, headers: { ...fx.edge, authorization: `Bearer ${tokens[who]}`, accept: "text/event-stream" } });
  expect(stream.status).toBe(200);
  let ended = false, text = "";
  const decoder = new TextDecoder();
  void (async () => { for await (const part of stream.body!) text += decoder.decode(part as Uint8Array, { stream: true }); ended = true; })().catch(() => {});
  const frames = () => text.split("\n\n").slice(0, -1).flatMap((one) => one.split("\n").filter((line) => line.startsWith("data:")).map((line) => JSON.parse(line.slice(5)) as Frame));
  await vi.waitFor(() => expect(frames()[0]?.kind).toBe("hello"), { timeout: hostTimeout(5_000) });
  return { ended: () => ended, frames, close: () => stop.abort() };
}

beforeAll(async () => {
  fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-dept-${randomBytes(8).toString("hex")}`, team: { id: "team-acme-dept", name: "Acme" } });
  team = fx.team!;
  for (const who of Object.keys(PEOPLE) as Who[]) tokens[who] = (await team.pair(PEOPLE[who])).token!;
}, hostTimeout(240_000));
afterAll(async () => { await fx?.close(); });

const query = (section: string) => `section=${encodeURIComponent(section)}`;
const ways: Array<[string, (bot: string, from: string, to: string) => Promise<{ status: number; body: any }>]> = [
  ["its own settings", (bot, _from, to) => as("olive", "PATCH", `/api/bots/${bot}`, { section: to })],
  ["its own settings, into none", (bot) => as("olive", "PATCH", `/api/bots/${bot}`, { section: "" })],
  ["being archived", (bot) => as("olive", "PATCH", `/api/bots/${bot}`, { hidden: true })],
  ["the other department's list", (bot, _from, to) => as("olive", "PUT", `/api/sidebar-sections?${query(to)}`, { addBotIds: [bot], removeBotIds: [] })],
  ["its department's list", (bot, from) => as("olive", "PUT", `/api/sidebar-sections?${query(from)}`, { addBotIds: [], removeBotIds: [bot] })],
  ["a new department", (bot, _from, to) => as("olive", "POST", "/api/sidebar-sections", { name: `${to} new`, botIds: [bot] })],
  ["its department's end", (_bot, from) => as("olive", "DELETE", `/api/sidebar-sections?${query(from)}`)],
];
it.each(ways)("through %s", async (_name, move) => {
  const id = randomBytes(3).toString("hex"), from = `Sales ${id}`, to = `Ops ${id}`;
  const bot = (await as("olive", "POST", "/api/bots", { name: `Payroll ${id}`, visibility: { people: [] } })).body.bot.id as string;
  for (const [name, who, botIds] of [[from, "bob", [bot]], [to, "cara", []]] as const) {
    const made = await as("olive", "POST", "/api/sidebar-sections", { name, botIds, people: [{ name: who, email: PEOPLE[who].email }] });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
  }
  expect([await sees("bob", bot), await sees("cara", bot)]).toEqual([true, false]);
  const away = await listen("bob"), cursor = away.frames()[0]!.cursor!;
  away.close();
  const windows = [await listen("bob"), await listen("cara")] as const;
  try {
    const moved = await move(bot, from, to);
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(await sees("bob", bot)).toBe(false);
    await vi.waitFor(() => expect(windows[0].frames().some((frame) => frame.kind === "bot.deleted" && frame.botId === bot), "Bob's open window drops it").toBe(true), { timeout: hostTimeout(5_000) });
    const back = await listen("bob", cursor);
    expect(back.frames()[0], "his window that was away loads everything again").toMatchObject({ resumed: false });
    back.close();
    expect(windows.map((window) => window.ended()), "nobody's open window reloads").toEqual([false, false]);
  } finally { for (const window of windows) window.close(); }
}, hostTimeout(60_000));

it("a change to a department's people reloads the open windows of those it concerns, and nobody else's", async () => {
  const id = randomBytes(3).toString("hex"), name = `Sales ${id}`, members = `/api/sidebar-sections/members?${query(name)}`;
  const bot = (await as("olive", "POST", "/api/bots", { name: `Quotes ${id}`, visibility: { people: [] } })).body.bot.id as string;
  expect((await as("olive", "POST", "/api/sidebar-sections", { name, botIds: [bot], people: [{ name: "Bob", email: PEOPLE.bob.email }] })).status).toBe(200);
  const cara = PEOPLE.cara.email;
  const changes: Array<[string, "PATCH" | "PUT", unknown, Who[]]> = [
    ["Cara is added", "PATCH", { add: { id: cara, name: "Cara", email: cara } }, ["cara"]],
    ["she gets a role", "PATCH", { change: cara, role: "Quotes" }, []],
    ["she becomes a Lead", "PATCH", { change: cara, lead: true }, ["cara"]],
    ["she is removed", "PATCH", { remove: cara }, ["cara"]],
    ["an older app saves the list without Bob", "PUT", { people: [] }, ["bob"]],
  ];
  for (const [what, method, body, reloads] of changes) {
    const away = await listen("bob"), cursor = away.frames()[0]!.cursor!;
    away.close();
    const windows = new Map<Who, Awaited<ReturnType<typeof listen>>>([["bob", await listen("bob")], ["cara", await listen("cara")]]);
    try {
      const saved = await as("olive", method, members, body);
      expect(saved.status, `${what}: ${JSON.stringify(saved.body)}`).toBe(200);
      const told = (window: Awaited<ReturnType<typeof listen>>) => window.frames().some((frame) => frame.kind === "departmentMeta");
      await vi.waitFor(() => expect([...windows.values()].every((window) => window.ended() || told(window)), what).toBe(true), { timeout: hostTimeout(5_000) });
      expect([...windows].filter(([, window]) => window.ended()).map(([who]) => who), what).toEqual(reloads);
      const back = await listen("bob", cursor);
      expect(back.frames()[0], `${what}: a window that was away loads everything again`).toMatchObject({ resumed: false });
      back.close();
    } finally { for (const window of windows.values()) window.close(); }
    expect(await sees("cara", bot), what).toBe(what !== "she is removed" && what !== "an older app saves the list without Bob");
  }
  expect(await sees("bob", bot)).toBe(false);
}, hostTimeout(60_000));
