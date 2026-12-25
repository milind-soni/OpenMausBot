import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ track: vi.fn(), openBot: vi.fn() }));
vi.mock("@/lib/analytics", () => ({ track: fixture.track }));
vi.mock("@/state/thread-navigation", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/thread-navigation")>(), openBot: fixture.openBot,
}));

import type { Action, Bot } from "@/state/store";
import { setTeamChats } from "@/state/team-chats";
import { setTeamPeople, type TeamPeople } from "@/state/team-people";
import { botLimitReason, closeBotLimit, createdPausedBot } from "./bot-limit";
import { startingTemplate, makeNewBot, setNewBotNameAsker, suggestedColor, type BotDefaultsAnswer, type NewBotAnswer } from "./new-bot";
import { teamSide } from "@/state/team-side";

const ME = { email: "ada@acme.test", name: "Ada", role: "member", you: true as const };
const BOB = { email: "bob@acme.test", name: "Bob", role: "admin" };
const team: TeamPeople = { people: [ME, BOB], me: ME, admin: true, needsYou: [] };

function server(answer: Partial<BotDefaultsAnswer> = {}, fail?: { on: "POST" | "PATCH" | "PUT"; error: string }, paused = false) {
  const calls: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
  let bot: Bot | null = null;
  const request = vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = JSON.parse(String(init?.body ?? "{}"));
    calls.push({ method, path, body });
    if (path === "/api/bot-defaults") {
      return { defaults: { profile: {}, memory: {}, skills: [], routines: [] }, modelSelection: { instanceId: "claude", model: "sonnet" }, suggestedName: "Pixel", ...answer };
    }
    if (fail?.on === method) throw new Error(fail.error);
    if (path === "/api/bots" && method === "POST") {
      bot = { id: "created", threadId: "created-main", name: body.name, title: "", description: "", soul: "", color: "green", notifications: true,
        unread: false, messages: [], section: body.section, modelSelection: body.modelSelection ?? { instanceId: "", model: "" } } as Bot;
      return paused ? { bot, paused: true } : { bot };
    }
    if (path === "/api/bots/created" && method === "PATCH") { bot = { ...bot!, ...body }; return { bot }; }
    return {};
  });
  return { calls, request: request as never, created: () => calls.find((call) => call.method === "POST" && call.path === "/api/bots")?.body };
}

async function newBot(request: never, action: Partial<Extract<Action, { type: "newBot" }>> = {}, bots: Bot[] = []) {
  const dispatch = vi.fn<(action: Action) => void>();
  await makeNewBot({ type: "newBot", ...action }, bots, dispatch, false, request);
  return dispatch.mock.calls.map(([sent]) => sent);
}

beforeEach(() => { fixture.track.mockReset(); fixture.openBot.mockReset(); });
afterEach(() => { vi.unstubAllGlobals(); setTeamPeople(null); setTeamChats(null); closeBotLimit(); setNewBotNameAsker(null); });

describe("New bot", () => {
  it("leaves an older server's refusal of a sixth Starter bot to the popup: no error line beside it, and no onError", async () => {
    const onError = vi.fn();
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === "/api/bot-defaults") return { defaults: { profile: {}, memory: {}, skills: [], routines: [] }, modelSelection: { instanceId: "claude", model: "sonnet" }, suggestedName: "Pixel" };
      if (init?.method === "POST") throw Object.assign(new Error("You've reached the 5 bots Starter includes."), { body: { code: "bot_limit" } });
      return {};
    });
    expect(await newBot(request as never, { onError })).toEqual([]);
    expect(onError).not.toHaveBeenCalled();
    expect(fixture.track).not.toHaveBeenCalled();
  });

  it("makes a Starter bot past the five awake, opens its chat, and offers to swap it in", async () => {
    const { request } = server({}, undefined, true);
    const sent = await newBot(request);
    expect(sent[0]).toMatchObject({ type: "botAdded", bot: { id: "created" } });
    expect([botLimitReason(), createdPausedBot()]).toEqual(["created", "created"]);
  });

  it("opens no popup for a bot made awake", async () => {
    await newBot(server().request);
    expect(botLimitReason()).toBeNull();
  });

  it("makes a User's own bot on a team with one bare request: no defaults read, no department, nobody named to look after it", async () => {
    setTeamPeople({ ...team, admin: false });
    const { calls, request } = server();
    const sent = await newBot(request, { section: "Sales" });
    expect(calls).toEqual([{ method: "POST", path: "/api/bots", body: {} }]);
    expect(sent[0]).toMatchObject({ type: "botAdded", bot: { id: "created" } });
  });

  it("makes a bot at once from the New bot defaults and opens its chat", async () => {
    const { calls, request, created } = server();
    const sent = await newBot(request);
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(["GET /api/bot-defaults", "POST /api/bots", "PATCH /api/bots/created"]);
    expect(created()).toMatchObject({ name: "Pixel", modelSelection: { instanceId: "claude", model: "sonnet" }, requireAvailableModel: true, useDefaults: false });
    expect(created()).not.toHaveProperty("reportsTo");
    expect(sent).toEqual([{ type: "botAdded", bot: expect.objectContaining({ id: "created", name: "Pixel" }), preserveSelection: false }]);
    expect(fixture.track.mock.calls).toEqual([["bot_created", { source: "blank" }]]);
  });

  it("on a team, asks for the bot's name before making anything, and makes nothing when the person backs out", async () => {
    setTeamPeople(team);
    const ask = vi.fn<(department: string | undefined) => Promise<NewBotAnswer | null>>()
      .mockResolvedValueOnce({ name: "Quotes", audience: "me" }).mockResolvedValueOnce(null);
    setNewBotNameAsker(ask);
    const named = server();
    const sent = await newBot(named.request);
    expect(named.created()).toMatchObject({ name: "Quotes" });
    expect(sent.slice(0, 2), "nothing is under way while the person types").toEqual([{ type: "botCreationPending", on: false }, { type: "botCreationPending", on: true }]);
    const cancelled = server();
    expect(await newBot(cancelled.request)).toEqual([{ type: "botCreationPending", on: false }]);
    expect(cancelled.calls.map((call) => call.path), "only the defaults the question names its department from").toEqual(["/api/bot-defaults"]);
  });

  it("asks who can use it with the department it is made in, and files it there unless it is only the person's", async () => {
    setTeamPeople(team);
    setTeamChats({ teamId: "acme", member: true, opened: [] });
    const ask = vi.fn<(department: string | undefined) => Promise<NewBotAnswer | null>>();
    setNewBotNameAsker(ask);
    ask.mockResolvedValueOnce({ name: "Echo", audience: "department" });
    const inMarketing = server();
    await newBot(inMarketing.request, { section: "Marketing" });
    expect(ask).toHaveBeenLastCalledWith("Marketing");
    expect(inMarketing.created()).toMatchObject({ name: "Echo", section: "Marketing" });
    expect(inMarketing.created(), "the department's list gives it to its people; nothing wider is asked").not.toHaveProperty("visibility");
    expect(teamSide(), "it opens where the department's people read it").toBe("team");

    ask.mockResolvedValueOnce({ name: "Notes", audience: "me" });
    const mine = server();
    await newBot(mine.request, { section: "Marketing" });
    expect(mine.created()).toMatchObject({ name: "Notes", section: "" });
    expect(mine.created()).not.toHaveProperty("visibility");

    ask.mockResolvedValueOnce({ name: "Herald", audience: "everyone" });
    const open = server();
    await newBot(open.request, { section: "Marketing" });
    expect(open.created()).toMatchObject({ name: "Herald", section: "Marketing", visibility: "everyone" });

    ask.mockResolvedValueOnce({ name: "Filed", audience: "department" });
    const fromDefaults = server({ defaults: { profile: { section: "Sales" }, memory: {}, skills: [], routines: [] } });
    await newBot(fromDefaults.request);
    expect(ask, "New bot from anywhere names the department its defaults file it in").toHaveBeenLastCalledWith("Sales");
    expect(fromDefaults.created()).toMatchObject({ section: "Sales" });
  });

  it("files a Lead's new bot in their department, and shares it with everyone only when asked, through the routes they may use", async () => {
    setTeamPeople({ ...team, admin: false });
    setNewBotNameAsker(async () => ({ name: "Echo", audience: "department" }));
    const lead = server();
    await newBot(lead.request, { section: "Marketing" });
    expect(lead.calls.map((call) => [call.method, call.path, call.body])).toEqual([
      ["POST", "/api/bots", { name: "Echo" }],
      ["PUT", "/api/sidebar-sections/bots?section=Marketing", { addBotIds: ["created"], removeBotIds: [] }],
    ]);
    setNewBotNameAsker(async () => ({ name: "Herald", audience: "everyone" }));
    const open = server();
    await newBot(open.request);
    expect(open.calls.map((call) => [call.method, call.path, call.body])).toEqual([
      ["POST", "/api/bots", { name: "Herald" }],
      ["PUT", "/api/bots/created/access", { everyone: "chat", people: {} }],
    ]);
  });

  it("makes the bot in the colour picked, over the look the defaults give it", async () => {
    setTeamPeople(team);
    const ask = vi.fn(async () => ({ name: "Quotes", audience: "me" as const, color: "teal" as const }));
    setNewBotNameAsker(ask);
    const admins = server({ defaults: { profile: { color: "red", mascotBody: "star", mascotBodyColor: "#112233" }, memory: {}, skills: [], routines: [] } });
    await newBot(admins.request);
    expect(ask).toHaveBeenCalledWith(undefined, { color: "red", mascotBody: "star", mascotBodyColor: "#112233" });
    const look = admins.calls.find((call) => call.method === "PATCH")!.body;
    expect(look).toMatchObject({ color: "teal", mascotBody: "star" });
    expect(look).not.toHaveProperty("mascotBodyColor");
    setTeamPeople({ ...team, admin: false });
    const members = server();
    await newBot(members.request);
    expect(members.calls).toEqual([{ method: "POST", path: "/api/bots", body: { name: "Quotes", settings: { color: "teal" } } }]);
  });

  it("says a failure in the dialog that is still open, and makes the bot from its next answer", async () => {
    setTeamPeople({ ...team, admin: false });
    const close = vi.fn(() => true);
    const again = server();
    let fails = true;
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (fails && init?.method === "POST") throw new Error("offline");
      return (again.request as (path: string, init?: RequestInit) => Promise<unknown>)(path, init);
    });
    const retry = vi.fn(async (): Promise<NewBotAnswer | null> => { fails = false; return { name: "Quotes 2", audience: "me", dialog: { close, retry } }; });
    setNewBotNameAsker(async () => ({ name: "Quotes", audience: "me", dialog: { close, retry } }));
    const sent = await newBot(request as never);
    expect(retry).toHaveBeenCalledExactlyOnceWith("Couldn't make a new bot: offline");
    expect(again.created()).toEqual({ name: "Quotes 2" });
    expect(sent.map((action) => action.type)).toEqual(["botCreationPending", "botCreationPending", "botCreationPending", "botCreationPending", "botAdded"]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("closed while the bot was being made: the bot joins the list without taking the screen, and a failure is still said", async () => {
    setTeamPeople({ ...team, admin: false });
    setTeamChats({ teamId: "acme", member: true, opened: [] });
    setNewBotNameAsker(async () => ({ name: "Quotes", audience: "me", dialog: { close: () => false, retry: () => null } }));
    expect((await newBot(server().request)).at(-1)).toMatchObject({ type: "botAdded", preserveSelection: true });
    expect(fixture.openBot).not.toHaveBeenCalled();
    expect((await newBot(server({}, { on: "POST", error: "offline" }).request)).at(-1)).toEqual({ type: "error", message: "Couldn't make a new bot: offline" });
  });

  it("in the team layout never says a failure in the browser's words, and tells when a bot is made but not shared", async () => {
    setTeamPeople({ ...team, admin: false });
    setTeamChats({ teamId: "acme", member: true, opened: [], oneList: true });
    const retry = vi.fn(() => null);
    setNewBotNameAsker(async () => ({ name: "Quotes", audience: "everyone", dialog: { close: () => true, retry } }));
    const last = async (on: "POST" | "PUT", error: string) => (await newBot(server({}, { on, error }).request)).at(-1);
    expect(await last("POST", "Failed to fetch")).toEqual({ type: "error", message: "That didn't go through. Try again." });
    expect(retry).toHaveBeenLastCalledWith("That didn't go through. Try again.");
    expect(await last("POST", "the bot limit is 200")).toEqual({ type: "error", message: "Couldn't make a new bot: the bot limit is 200" });
    expect(await last("PUT", "Failed to fetch")).toEqual({ type: "error", message: "Quotes is made, but not shared yet. Open Share to try again." });
  });

  it("in the team layout opens a shared bot on its maker's own conversation, never on a Team side", async () => {
    setTeamPeople({ ...team, admin: false });
    setTeamChats({ teamId: "acme", member: true, opened: [], oneList: true });
    setNewBotNameAsker(async () => ({ name: "Quotes", audience: "everyone" }));
    await newBot(server().request);
    expect(fixture.openBot).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ id: "created" }), false);
    expect(teamSide()).toBe("me");
  });

  it("closes the dialog for the popup that explains the bot limit", async () => {
    setTeamPeople({ ...team, admin: false });
    const dialog = { close: vi.fn(() => true), retry: vi.fn(() => null) };
    setNewBotNameAsker(async () => ({ name: "Quotes", audience: "me", dialog }));
    const refused = vi.fn(async () => { throw Object.assign(new Error("limit"), { body: { code: "bot_limit" } }); });
    expect((await newBot(refused as never)).map((action) => action.type)).toEqual(["botCreationPending", "botCreationPending"]);
    expect([dialog.close.mock.calls.length, dialog.retry.mock.calls.length]).toEqual([1, 0]);
  });

  it("off a team, never asks: the bot is made at once with a suggested name", async () => {
    const ask = vi.fn(async () => ({ name: "Quotes", audience: "me" as const }));
    setNewBotNameAsker(ask);
    const { request, created } = server();
    await newBot(request);
    expect(ask).not.toHaveBeenCalled();
    expect(created()).toMatchObject({ name: "Pixel" });
  });

  it("names the bot so it never repeats one already here", async () => {
    const taken = [{ name: "Helper" }, { name: "helper 2" }] as Bot[];
    const named = server({ defaults: { profile: { name: "Helper" }, memory: {}, skills: [], routines: [] } });
    await newBot(named.request, {}, taken);
    expect(named.created()).toMatchObject({ name: "Helper 3" });
  });

  it("with no AI set up, still makes the bot, without one, for the first AI connected later", async () => {
    const { calls, request, created } = server({ modelSelection: { instanceId: "", model: "" } });
    const sent = await newBot(request);
    expect(created()).not.toHaveProperty("modelSelection");
    expect(created()).not.toHaveProperty("requireAvailableModel");
    expect(calls.find((call) => call.method === "PATCH")!.body).not.toHaveProperty("modelSelection");
    expect(sent.map((action) => action.type)).toEqual(["botAdded"]);
  });

  it("on a team, makes it in this place, reporting to the department's person or else to its creator, in their own chat", async () => {
    setTeamPeople(team);
    setTeamChats({ teamId: "acme", member: true, opened: [] });
    const sales = [{ id: "closer", name: "Closer", section: "Sales", reportsTo: BOB.email }] as Bot[];
    const inSales = server();
    const sent = await newBot(inSales.request, { section: "Sales" }, sales);
    expect(inSales.created()).toMatchObject({ section: "Sales", reportsTo: BOB.email });
    expect(sent[0]).toMatchObject({ type: "botAdded", preserveSelection: false });
    expect(fixture.openBot).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ id: "created" }), false);
    const general = server();
    await newBot(general.request, {}, sales);
    expect(general.created()).toMatchObject({ reportsTo: ME.email });
  });

  it("keeps a department dialog where it is", async () => {
    setTeamChats({ teamId: "acme", member: true, opened: [] });
    const onCreated = vi.fn();
    const sent = await newBot(server().request, { section: "Sales", preserveSelection: true, onCreated });
    expect(sent).toEqual([expect.objectContaining({ type: "botAdded", preserveSelection: true })]);
    expect(fixture.openBot).not.toHaveBeenCalled();
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: "created" }));
  });

  it.each(["POST", "PATCH"] as const)("a failure (%s) shows one plain error and leaves no bot behind", async (on) => {
    const { calls, request } = server({}, { on, error: "this workspace is limited to 200 bots" });
    const sent = await newBot(request);
    expect(sent).toEqual([{ type: "error", message: "Couldn't make a new bot: this workspace is limited to 200 bots" }]);
    if (on === "PATCH") expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: "/api/bots/created" });
    expect(fixture.track).not.toHaveBeenCalled();
    const onError = vi.fn();
    expect(await newBot(server({}, { on, error: "offline" }).request, { onError })).toEqual([]);
    expect(onError).toHaveBeenCalledWith("Couldn't make a new bot: offline");
  });

  it("starts a bot whose defaults say Auto on this computer on Ask, and says so", async () => {
    const { calls, request } = server({ defaults: { profile: { approvalMode: "auto", computer: "local" }, memory: {}, skills: [], routines: [] } });
    const sent = await newBot(request);
    expect(calls.find((call) => call.method === "PATCH")!.body).toMatchObject({ approvalMode: "ask" });
    expect(sent.at(-1)).toEqual({ type: "notice", notice: { kind: "note", botName: null,
      text: "Pixel will ask before acting. To let it act on this computer by itself, choose Approve for me in its settings." } });
  });

  it("from a paired device, sends one request and leaves the defaults to the host", async () => {
    vi.stubGlobal("window", { ogb: { remoteClient: { active: true } } });
    const { calls, request } = server();
    const sent = await newBot(request, { section: "Sales" });
    expect(calls).toEqual([{ method: "POST", path: "/api/bots", body: { section: "Sales" } }]);
    expect(sent.map((action) => action.type)).toEqual(["botAdded"]);
  });
});

it("suggests a colour no bot here wears, and any plain one once all are worn", () => {
  const worn = (["green", "blue", "red", "orange", "purple", "cyan", "pink", "yellow", "teal"] as const).map((color) => ({ color }));
  expect(suggestedColor(worn)).toBe("coral");
  expect(["silver", "chrome"]).not.toContain(suggestedColor([...worn, { color: "coral" }], () => 0.999));
});

it("omits persistent only when seeding the defaults editor", () => {
  const model = { instanceId: "codex", model: "astra" };
  const answer: BotDefaultsAnswer = { defaults: { profile: {}, memory: {}, skills: [], routines: [] },
    modelSelection: { ...model, effort: "persistent" }, suggestedName: "Scout" };
  expect(startingTemplate(answer, false).profile.modelSelection).toEqual(model);
  expect(startingTemplate(answer, true).profile.modelSelection).toEqual({ ...model, effort: "persistent" });
});

it("restores Persistent on creation from the mirrored template without changing the editor", async () => {
  const model = { instanceId: "codex", model: "astra" };
  const answer: BotDefaultsAnswer = { defaults: { profile: { modelSelection: model }, memory: {}, skills: [], routines: [] },
    modelSelection: { ...model, effort: "persistent" }, suggestedName: "Scout" };
  const { request, created } = server(answer);
  await newBot(request);
  expect(created()).toMatchObject({ modelSelection: answer.modelSelection });
  expect(startingTemplate(answer, false).profile.modelSelection).toEqual(model);
  for (const override of [{ ...model, effort: "high" as const }, { ...model, variant: "fast" },
    { ...model, instanceId: "other" }, { ...model, model: "other" }]) {
    answer.defaults.profile.modelSelection = override;
    expect(startingTemplate(answer, true).profile.modelSelection).toEqual(override);
  }
});
