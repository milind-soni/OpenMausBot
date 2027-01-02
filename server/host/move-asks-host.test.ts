import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS } from "../routes/pass.ts";
import { Store, type Message } from "../store.ts";
import type { MovePlace } from "../../shared/move-ask.ts";
import { arrivalText, createMoveAsks, type MoveAsksDeps } from "./move-asks-host.ts";

const CLOUD = { key: "cloud", kind: "my-cloud", name: "My Cloud" } as const;
const PLACES: MovePlace[] = [{ ...CLOUD, state: "ready" }, { key: "s11111111", kind: "own-server", name: "hetzner-1", state: "ready" }];
const OWNER = { kind: "loopback", scopes: ["admin", "client"], desktopMain: true } as unknown as RequestAuth;
const PHONE = { kind: "loopback", scopes: ["admin", "client"], companionDevice: "phone-1" } as unknown as RequestAuth;
const PAGE = { kind: "loopback", scopes: ["admin", "client"] } as unknown as RequestAuth;
/** This server, and another computer of the person's, by their servers' ids. */
const LAPTOP = "env-laptop", MINI = "env-mini";
const settled = () => new Promise((resolve) => setImmediate(resolve));

function fixture() {
  const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  const bot = store.createBot({ name: "Scout" });
  const threadId = store.createTask(bot.id, "Report", false)!.threadId;
  const turn = { botId: bot.id, threadId, generation: "g1" };
  const say = (text: string, over: Partial<Message> = {}) => store.appendMessage(threadId, { role: "user", kind: "text", text, ...over } as Parameters<Store["appendMessage"]>[1]);
  const line = say("I'm getting on a plane, keep going without my laptop");
  const world = {
    active: true, fromPerson: true, owners: true, moves: true, busy: false, queued: false, promotions: true, known: true, now: Date.now(), desktop: false,
    request: { messageId: line.id, generations: new Set(["g1"]), personLine: true } as ReturnType<MoveAsksDeps["request"]>,
  };
  const started: Array<{ text: string; opts: unknown }> = [], told = vi.fn(() => true);
  let fails: Error | null = null;
  const deps: MoveAsksDeps = {
    store, active: () => world.active, request: () => world.request, fromPerson: () => world.fromPerson, ownersLine: () => world.owners, moves: () => world.moves,
    busy: () => world.busy, queued: () => world.queued, get desktop() { return world.desktop; }, owner: (auth) => (auth === OWNER ? { person: "me" } : null), tellApp: told, promotions: () => world.promotions, self: LAPTOP, known: () => world.known, now: () => world.now, log: () => {},
    continueRequest: async (_bot, text, opts) => { if (fails) throw fails; started.push({ text, opts }); },
  };
  let asks = createMoveAsks(deps);
  const card = () => store.messagesFor(threadId).filter((message) => message.card?.moveAsk);
  const ask = () => card().at(-1)!.card!.moveAsk!;
  const id = () => card().at(-1)!.card!.requestId!;
  async function api(auth: RequestAuth, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
    let said: { status: number; body: any } = { status: 0, body: null };
    const answer = await asks.routes({ req: { resume() {} }, res: {}, path, method, auth, json: (_res: unknown, status: number, value: unknown) => { said = { status, body: value }; }, readBody: async () => body } as never);
    return answer === PASS ? { status: -1, body: null } : said;
  }
  return {
    store, bot, threadId, turn, line, say, world, started, told, card, ask, id,
    raise: (body: unknown = { note: "Finish the report" }) => asks.raise(turn, body),
    raiseWith: (places: MovePlace[] | null, body: unknown = { note: "Finish the report" }, copies = false) => asks.raise(turn, body, places && { places, ...(copies ? { copies } : {}) }),
    call: async (body: unknown = { note: "Finish the report" }) => {
      let said: { status: number; body: any } = { status: 0, body: null };
      await asks.internal({ method: "POST", path: "/api/internal/move-asks", res: {} as never, turn, readBody: async () => body, json: ((_res: unknown, status: number, value: unknown) => { said = { status, body: value }; }) as never });
      return said;
    },
    places: (places: unknown) => api(OWNER, "POST", "/api/move-asks", { places }),
    listing: async () => (await api(OWNER, "GET", "/api/move-asks")).body,
    act: (act: Record<string, unknown>, auth = OWNER) => api(auth, "POST", `/api/move-asks/${id()}`, act),
    list: async () => (await api(OWNER, "GET", "/api/move-asks")).body.asks,
    refusal: (auth: RequestAuth, behavior: string) => asks.respondRefusal(auth, threadId, id(), behavior),
    answer: (behavior: string) => asks.answer(threadId, id(), behavior),
    stop: () => asks.cancel(threadId),
    restart: () => { asks = createMoveAsks(deps); },
    fail: (error: Error) => { fails = error; },
    get asks() { return asks; },
  };
}

describe("someone with no My Cloud yet", () => {
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));
  const SETUP: MovePlace = { ...CLOUD, state: "setup" }, BOX: MovePlace = { key: "s11111111", kind: "own-server", name: "hetzner-1", state: "offline" };
  /** The person asks again, and the bot asks for the card in the turn that answers it. */
  const again = (f: ReturnType<typeof fixture>, text = "I'm off now, keep going") => { f.world.request = { ...f.world.request!, messageId: f.say(text).id }; };

  it("the tool waits for the app's places, and only for the owner's own turn", async () => {
    const f = fixture();
    const call = f.call();
    await settled();
    expect(f.card()).toEqual([]);
    expect((await f.listing()).wanted).toBe(true);
    expect((await f.places([{ ...CLOUD, state: "ready" }])).status).toBe(200);
    expect((await call).status).toBe(200);
    expect(f.ask()).toMatchObject({ state: "asking", place: CLOUD });
    expect((await f.listing()).wanted).toBeUndefined();
    const other = fixture();
    other.world.owners = false;
    expect((await other.call()).status, "refused without asking the app").toBe(403);
    expect(other.told).not.toHaveBeenCalled();
  });

  it("the card offers one; with nowhere to go and no offer to make, the bot answers in words", () => {
    const f = fixture();
    expect(f.raiseWith([SETUP]).body.text, "no move is promised, only a copy").toMatch(/It moves nothing: don't say or promise.+once their My Cloud is ready they can copy you there with your chats and memory/u);
    expect(f.ask()).toEqual({ state: "asking", note: "Finish the report", offer: true });
    expect(f.card()[0]!.card, "a phone is not offered it").toMatchObject({ title: "Scout works only while your computer is on", subtitle: "To answer, open this chat in the app on your computer.", options: ["Cancel"] });
    expect(f.raiseWith([SETUP]).body.text, "called twice").toContain("It moves nothing");
    expect(f.card()).toHaveLength(1);
    for (const [places, promotions] of [[[], true], [[SETUP], false]] as const) {
      const none = fixture();
      none.world.promotions = promotions;
      expect(none.raiseWith([...places])).toMatchObject({ status: 200, body: { text: expect.stringContaining("No card was shown") } });
      expect(none.card()).toEqual([]);
    }
  });

  it("after Not now it rests two weeks, unless they name My Cloud or a place of theirs; a real move is never held back", () => {
    const f = fixture();
    f.raiseWith([SETUP]);
    // Not now counts from the press: this card had waited a week.
    f.world.now += 7 * 24 * 60 * 60_000;
    f.answer("deny");
    expect(f.ask().state).toBe("declined");
    again(f);
    f.world.now += 13 * 24 * 60 * 60_000;
    expect(f.raiseWith([SETUP]).body.text).toContain("Don't bring up MausBot Cloud");
    expect(f.card()).toHaveLength(1);
    f.raiseWith([SETUP], { to: "my cloud", note: "Go on" });
    expect(f.card(), "the bot named it, not they").toHaveLength(1);
    again(f, "Then move to My Cloud");
    f.raiseWith([SETUP], { to: "my cloud", note: "Go on" });
    expect(f.card(), "they named it").toHaveLength(2);
    again(f);
    f.raiseWith([SETUP, BOX], { to: "hetzner-1", note: "Go on" });
    expect(f.card(), "the card says why it can't take it").toHaveLength(3);
    again(f);
    f.raiseWith([{ ...CLOUD, state: "ready" }]);
    expect(f.card()).toHaveLength(4);
    expect(f.ask()).not.toHaveProperty("offer");
    again(f);
    f.world.now += 2 * 24 * 60 * 60_000;
    f.raiseWith([SETUP]);
    expect(f.card(), "rested").toHaveLength(5);
  });
});

describe("someone whose My Cloud takes no move of this computer's bots", () => {
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));
  const VPS: MovePlace = { key: "s11111111", kind: "own-server", name: "hetzner-1", state: "ready" }, WHERE = "Settings → Import & export → Copy to My Cloud, then Copy my bots to My Cloud";

  it("a bot asked to go there says what works instead: a copy, and where it is made", () => {
    for (const [places, to] of [[[], "my cloud"], [[], undefined], [[VPS], "the cloud"], [[{ ...VPS, state: "offline" }], undefined]] as const) {
      const f = fixture(), text = String(f.raiseWith([...places], { note: "Go on", ...(to ? { to } : {}) }, true).body.text);
      expect(text, String(to)).toContain(WHERE);
      expect(text).toContain("you can't move to My Cloud");
      expect(f.card()).toEqual([]);
    }
  });

  it("another place of theirs is still asked about", () => {
    for (const to of [undefined, "hetzner-1"]) {
      const f = fixture();
      expect(f.raiseWith([VPS], { note: "Go on", ...(to ? { to } : {}) }, true).body.text).toContain("now asks them to confirm");
      expect(f.ask().place).toMatchObject({ key: VPS.key });
    }
  });

  it("MausBot names the copy too, and only where there is one", () => {
    for (const copies of [true, false]) {
      const f = fixture();
      f.world.desktop = true;
      f.store.patchBot(f.bot.id, { defaultBot: {} } as never);
      const text = String(f.raiseWith([], {}, copies).body.text);
      expect(text.includes(WHERE)).toBe(copies);
      expect(f.card()).toEqual([]);
    }
  });
});

describe("MausBot and a Chief of Staff, which go nowhere by themselves", () => {
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));
  const SETUP: MovePlace = { ...CLOUD, state: "setup" }, BOX: MovePlace = { key: "s11111111", kind: "own-server", name: "hetzner-1", state: "offline" };
  const helper = (patch: Record<string, unknown> = { defaultBot: {} }) => { const f = fixture(); f.world.desktop = true; f.store.patchBot(f.bot.id, patch as never); return f; };

  it.each([["the MausBot", { defaultBot: {} }], ["a Chief of Staff", { chiefOfStaff: true }]])("%s offers a My Cloud to someone with no place of theirs, and promises no move", (_who, patch) => {
    const f = helper(patch);
    expect(f.asks.offered(f.bot.id)).toBe("offer");
    const said = f.raiseWith([SETUP], {});
    expect(said).toMatchObject({ status: 200, body: { text: expect.stringContaining("It moves nothing") } });
    expect(f.ask()).toEqual({ state: "asking", note: "", offer: true, stays: true });
    expect(f.card()[0]!.card, "a phone is not offered it").toMatchObject({ title: "Scout works only while your computer is on", subtitle: "To answer, open this chat in the app on your computer.", options: ["Cancel"] });
    expect(f.raiseWith([SETUP], {}).body, "called twice").toEqual(said.body);
    expect(f.card()).toHaveLength(1);
  });

  it("no card with a My Cloud or another place of theirs, promotional messages off, or no word from the app; only what works is named", () => {
    const f = helper();
    const none = (places: MovePlace[] | null) => { const said = f.raiseWith(places, {}); expect(said.status).toBe(200); expect(f.card()).toEqual([]); return String(said.body.text); };
    const alone = none([{ ...CLOUD, state: "ready" }]);
    expect(alone).toContain("My Cloud has a MausBot of its own that they can ask there");
    expect(alone, "no other bot could move").not.toContain("Move to");
    f.store.createBot({ name: "Rover" });
    expect(none([{ ...CLOUD, state: "ready" }])).toContain("right-click a bot's name in the sidebar and choose Move to, or that My Cloud has");
    expect(none([{ ...CLOUD, state: "ready" }, { ...BOX, state: "ready" }])).toContain("My Cloud and hetzner-1 each have a MausBot of its own");
    f.world.promotions = false;
    const nothing = none([SETUP]);
    f.world.promotions = true;
    // One that can't take a bot now is still a place of theirs, and nothing about it works today.
    for (const places of [null, [], [BOX], [SETUP, BOX]]) expect(none(places)).toBe(nothing);
    expect(nothing).not.toMatch(/Cloud|Move to|MausBot of/u);
  });

  it("after Not now it rests two weeks with every other offer, unless the person names My Cloud themselves", () => {
    const f = helper();
    f.raiseWith([SETUP], {});
    f.answer("deny");
    expect(f.ask().state).toBe("declined");
    expect(f.card()[0]!.card).toMatchObject({ title: "Not now", options: [] });
    expect(f.raiseWith([SETUP], {}).body.text).toContain("already answered");
    const again = (text: string) => { f.world.request = { ...f.world.request!, messageId: f.say(text).id }; };
    again("I'm off now, keep going");
    f.world.now += 13 * 24 * 60 * 60_000;
    expect(f.raiseWith([SETUP], {}).body.text).toContain("Don't bring up MausBot Cloud");
    expect(f.card()).toHaveLength(1);
    for (const text of ["Deploy it to Google Cloud and keep going", "Then put it in the cloud", "> Keep your bots working with MausBot Cloud\nno, just keep going", 'Sum this up: <attached-file path="/tmp/my cloud.txt" name="my cloud.txt" />', "<attached_file name='x'>my cloud is up</attached_file> go on", "I said no to MausBot Cloud, just keep going", "Put it in my cloud storage"]) {
      again(text);
      expect(f.raiseWith([SETUP], {}).body.text, text).toContain("Don't bring up MausBot Cloud");
    }
    expect(f.card()).toHaveLength(1);
    again("Then use MausBot Cloud");
    f.raiseWith([SETUP], {});
    expect(f.card()).toHaveLength(2);
    f.answer("deny");
    again("No, I don't want my cloud, just keep going");
    f.raiseWith([SETUP], {});
    expect(f.card(), "never right after a Not now").toHaveLength(2);
    again("I'm off again");
    f.world.now += 15 * 24 * 60 * 60_000;
    f.raiseWith([SETUP], {});
    expect(f.card()).toHaveLength(3);
  });

  it("the card never becomes a move, whoever says yes, and is over once the app says so", async () => {
    const f = helper();
    f.raiseWith([SETUP], {});
    await f.act({ act: "suggest", places: [{ ...CLOUD, state: "ready" }] });
    expect(f.ask()).not.toHaveProperty("place");
    expect((await f.act({ act: "accept", place: CLOUD, by: LAPTOP })).status).toBe(409);
    for (const auth of [PHONE, PAGE, OWNER]) expect(f.refusal(auth, "allow")).toContain("Confirm it in the app");
    f.answer("allow");
    expect(f.ask().state).toBe("asking");
    expect((await f.act({ act: "cancel" })).body.ask.state).toBe("ended");
    expect(f.card()[0]!.card).toMatchObject({ title: "No longer needed", options: [], dismissed: true });
  });

  it("the person's next message ends it", async () => {
    const f = helper();
    f.raiseWith([SETUP], {});
    f.say("Never mind, add the chart first");
    await settled();
    expect(f.ask().state).toBe("ended");
  });

  it("only the person's own message brings it up, and only on their computer", () => {
    for (const change of [{ owners: false }, { fromPerson: false }]) {
      const f = helper();
      Object.assign(f.world, change);
      expect(f.raiseWith([SETUP], {}).status).toBe(403);
      expect(f.card()).toEqual([]);
    }
    const f = helper();
    f.world.desktop = false;
    expect(f.asks.offered(f.bot.id)).toBe(false);
    expect(f.raiseWith([SETUP], {}).status).toBe(403);
  });
});

describe("who may ask", () => {
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

  it("a turn answering the owner's own message puts up one card, moves nothing and returns at once", () => {
    const f = fixture();
    const said = f.raise({ to: "my cloud", note: "Finish the report" });
    expect(said.status).toBe(200);
    expect(said.body.text).toContain("end your turn");
    expect(f.ask()).toEqual({ state: "asking", to: "my cloud", note: "Finish the report" });
    expect(f.card()[0]).toMatchObject({ role: "bot", kind: "options", requestMessageId: f.line.id, card: { tool: "move_bot", title: "Where should Scout move?", subtitle: "To move Scout, open this chat in the app on your computer.", options: ["Cancel"] } });
    expect(f.card()[0]!.card).not.toHaveProperty("requestType");
    expect(f.told).toHaveBeenCalledTimes(1);
    expect(f.started).toEqual([]);
  });

  it.each([
    ["a webhook, the Bot API or a routine", (f: ReturnType<typeof fixture>) => { f.world.request = { ...f.world.request!, automation: "webhook" }; }],
    ["another bot's hand-off, or a card's continuation", (f: ReturnType<typeof fixture>) => { const { personLine: _personLine, ...request } = f.world.request!; f.world.request = request; }],
    ["an outside runtime or a guest", (f: ReturnType<typeof fixture>) => { f.world.fromPerson = false; }],
    ["a line not proven the owner's", (f: ReturnType<typeof fixture>) => { f.world.owners = false; }],
    ["a request that was stopped", (f: ReturnType<typeof fixture>) => { f.world.request = { ...f.world.request!, stopped: true }; }],
    ["another turn's generation", (f: ReturnType<typeof fixture>) => { f.world.request = { ...f.world.request!, generations: new Set(["g0"]) }; }],
    ["no request at all", (f: ReturnType<typeof fixture>) => { f.world.request = undefined; }],
    ["a relayed line", (f: ReturnType<typeof fixture>) => { f.world.request = { ...f.world.request!, messageId: f.say("move", { relayed: true }).id }; }],
    ["a line another bot sent", (f: ReturnType<typeof fixture>) => { f.world.request = { ...f.world.request!, messageId: f.say("move", { peerAsk: { botId: "b2", name: "Rex" } }).id }; }],
    ["a line an automation wrote", (f: ReturnType<typeof fixture>) => { f.world.request = { ...f.world.request!, messageId: f.say("move", { automated: true }).id }; }],
    ["a place other people sign in to", (f: ReturnType<typeof fixture>) => { f.world.moves = false; }],
  ])("%s never does", (_name, change) => {
    const f = fixture();
    change(f);
    expect(f.raise().status).toBe(403);
    expect(f.card()).toEqual([]);
    expect(f.told).not.toHaveBeenCalled();
  });

  it("the Chief of Staff, the helper every place has and a bot on its way are told why, and never offered the tool", () => {
    const f = fixture();
    expect(f.asks.offered(f.bot.id)).toBe(true);
    for (const patch of [{ chiefOfStaff: true }, { chiefOfStaff: false, movedTo: { state: "moving", at: 1, team: { id: "my-cloud", name: "My Cloud" } } }] as const) {
      f.store.patchBot(f.bot.id, patch as never);
      expect(f.raise().status).toBe(403);
      expect(f.asks.offered(f.bot.id)).toBe(false);
    }
    expect(f.card()).toEqual([]);
  });

  it("a bot made on a My Cloud no computer sent a bot to is told that none can move it", () => {
    const f = fixture();
    f.world.known = false;
    expect(f.raise()).toMatchObject({ status: 200, body: { text: expect.stringContaining("you were made on My Cloud") } });
    expect(f.card()).toEqual([]);
  });

  it("says what a note is when there is none", () => {
    const f = fixture();
    for (const note of [undefined, "", "  \u202e ", 4]) expect(f.raise({ note })).toMatchObject({ status: 400, body: { error: expect.stringContaining('"note"') } });
  });

  it("asks once per message: again rewrites the open card, and Not now is not asked again", () => {
    const f = fixture();
    f.raise();
    f.raise({ to: "hetzner", note: "Finish chapter two" });
    expect(f.card()).toHaveLength(1);
    expect(f.ask()).toMatchObject({ to: "hetzner", note: "Finish chapter two" });
    f.answer("deny");
    expect(f.ask().state).toBe("declined");
    expect(f.raise()).toMatchObject({ status: 200, body: { text: expect.stringContaining("Not now") } });
    expect(f.card()).toHaveLength(1);
  });

  it("keeps direction marks and line breaks out of what the card shows", () => {
    const f = fixture();
    f.raise({ note: "Finish\n\u202ethe report", to: "my\tcloud" });
    expect(f.ask()).toMatchObject({ note: "Finish the report", to: "my cloud" });
  });
});

describe("who may say yes", () => {
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

  it("only the app as its owner: a page, a phone and a bot's shell can't reach the routes", async () => {
    const f = fixture();
    f.raise();
    for (const auth of [PAGE, PHONE]) expect((await f.act({ act: "accept", place: CLOUD, by: LAPTOP }, auth)).status).toBe(403);
    expect(f.ask().state).toBe("asking");
    expect((await f.act({ act: "accept", place: CLOUD, by: LAPTOP })).body.ask).toMatchObject({ state: "waiting", place: CLOUD });
  });

  it("the phone paired with this computer may once the app named the place, and nothing else may answer yes", async () => {
    const f = fixture();
    f.raise();
    expect(f.refusal(PHONE, "allow")).toContain("on your computer");
    expect(f.answer("allow")).toBe(true);
    expect(f.ask().state, "no place yet, so a yes moves nothing").toBe("asking");
    await f.act({ act: "suggest", places: PLACES });
    // Named, but nobody read yet what of the bot's project goes along: a phone can't agree to what it doesn't say.
    expect(f.card()[0]!.card).toMatchObject({ title: "Move Scout to My Cloud?", options: ["Cancel"], subtitle: "To move Scout, open this chat in the app on your computer." });
    expect(f.refusal(PHONE, "allow")).toContain("on your computer");
    f.answer("allow");
    expect(f.ask().state).toBe("asking");
    const code = { goes: true, lines: ["The code in ~/book goes along."], folder: `folder:${"a".repeat(64)}` };
    expect((await f.act({ act: "code", place: "cloud", code: { ...code, folder: "~/book" } })).status, "which folder it is, never by its name").toBe(400);
    expect((await f.act({ act: "code", place: "s11111111", code })).body.ask, "of another place").not.toHaveProperty("code");
    await f.act({ act: "code", place: "cloud", code });
    expect(f.card()[0]!.card).toMatchObject({ title: "Move Scout to My Cloud?", options: ["Move", "Cancel"], subtitle: "The code in ~/book goes along. It starts once Scout is done answering. Keep your computer awake until the move is done." });
    expect(f.refusal(PAGE, "allow")).toContain("on your computer");
    expect(f.refusal({ kind: "session", scopes: ["admin"] } as unknown as RequestAuth, "answer")).toContain("on your computer");
    expect(f.refusal({ ...PHONE, trust: "service" } as unknown as RequestAuth, "allow")).toContain("on your computer");
    expect(f.refusal(PAGE, "deny")).toBeNull();
    expect(f.refusal(PHONE, "allow")).toBeNull();
    f.answer("allow");
    expect(f.ask(), "this computer's own app runs it").toMatchObject({ state: "waiting", place: CLOUD, by: LAPTOP, phone: true, code });
    expect(f.told).toHaveBeenCalledTimes(2);
    expect((await f.act({ act: "accept", place: CLOUD, by: MINI })).status, "one computer runs it").toBe(409);
  });

  it("two computers show it: the first yes stands, and the other's own words for itself are never read as this one", async () => {
    const f = fixture();
    f.raise();
    const mini = { key: "computer", kind: "this-computer", name: "Mac mini" };
    expect((await f.act({ act: "accept", place: mini, by: MINI })).body.ask).toMatchObject({ state: "waiting", by: MINI, place: { key: "computer", kind: "home-computer", name: "Mac mini" } });
    expect(f.card()[0]!.card).toMatchObject({ title: "Move Scout to Mac mini?", subtitle: "Moves to Mac mini once it's done answering" });
    expect((await f.act({ act: "accept", place: mini, by: LAPTOP })).status).toBe(409);
    expect((await f.act({ act: "accept", place: mini, by: MINI })).status, "pressed twice").toBe(200);
    f.told.mockClear();
    // Its app couldn't: the card asks again, and this computer's app is asked to name a place a phone here could confirm.
    expect((await f.act({ act: "refused", error: "Mac mini can't take it." })).body.ask).toEqual({ state: "asking", note: "Finish the report", error: "Mac mini can't take it.", was: [expect.any(String)] });
    expect(f.told).toHaveBeenCalledTimes(1);
  });

  it("asked again after a try that didn't start, what was read of the project is read again before a phone may agree", async () => {
    const f = fixture();
    f.raise();
    await f.act({ act: "suggest", places: PLACES });
    await f.act({ act: "code", place: "cloud", code: null });
    expect(f.card()[0]!.card!.options).toEqual(["Move", "Cancel"]);
    f.answer("allow");
    f.told.mockClear();
    await f.act({ act: "refused", error: "Its code can't go along." });
    expect(f.ask()).toMatchObject({ state: "asking", place: CLOUD, error: "Its code can't go along." });
    expect(f.ask()).not.toHaveProperty("code");
    expect(f.card()[0]!.card!.options).toEqual(["Cancel"]);
    expect(f.told).toHaveBeenCalledTimes(1);
  });

  it("asked again, the card is a new request: a yes from a phone that still shows the old one agrees to nothing it didn't say", async () => {
    const f = fixture();
    f.raise();
    await f.act({ act: "suggest", places: PLACES });
    await f.act({ act: "code", place: "cloud", code: { goes: true, lines: ["The code in ~/book goes along."] } });
    const shown = f.id();
    await f.act({ act: "accept", place: CLOUD, by: LAPTOP });
    await f.act({ act: "go" });
    await f.act({ act: "refused", error: "Older commits in ~/book contain .env, and those go along." });
    await f.act({ act: "code", place: "cloud", code: { goes: true, lines: ["The code in ~/book goes along.", "Older commits in ~/book contain .env, and those go along."] } });
    expect(f.asks.respondRefusal(PHONE, f.threadId, shown, "allow")).toBe("This card is no longer open.");
    expect(f.asks.answer(f.threadId, shown, "allow")).toBe(false);
    expect(f.ask()).toMatchObject({ state: "asking", was: [shown] });
    expect(f.card()).toHaveLength(1);
    // The bot asks once more in the same turn: that says something else as well.
    const second = f.id();
    f.raise({ to: "hetzner-1", note: "Go on" });
    expect(f.asks.answer(f.threadId, second, "allow")).toBe(false);
    expect(f.ask()).toMatchObject({ state: "asking", was: [shown, second], to: "hetzner-1" });
    await f.act({ act: "suggest", places: PLACES });
    await f.act({ act: "code", place: "s11111111", code: null });
    expect(f.refusal(PHONE, "allow")).toBeNull();
    // A no is one, whichever it still shows.
    expect(f.asks.respondRefusal(PHONE, f.threadId, shown, "deny")).toBeNull();
    expect(f.asks.answer(f.threadId, shown, "deny")).toBe(true);
    expect(f.ask().state).toBe("declined");
  });

  it("suggests the place the person named, and none when none or several fit", async () => {
    const f = fixture();
    f.raise({ to: "my vps", note: "Go on" });
    await f.act({ act: "suggest", places: PLACES });
    expect(f.ask().place).toEqual({ key: "s11111111", kind: "own-server", name: "hetzner-1" });
    await f.act({ act: "suggest", places: [PLACES[0]!, { ...PLACES[1]!, state: "offline" }] });
    expect(f.ask()).not.toHaveProperty("place");
    expect(f.card()[0]!.card!.options).toEqual(["Cancel"]);
  });
});

describe("before it moves", () => {
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));
  const accepted = async () => { const f = fixture(); f.raise(); await f.act({ act: "accept", place: CLOUD, by: LAPTOP }); return f; };

  it("waits for the reply to end, then turns into a move once", async () => {
    const f = await accepted();
    f.world.busy = true;
    expect((await f.act({ act: "go" })).body.ask.state).toBe("waiting");
    f.world.busy = false;
    expect((await f.act({ act: "go" })).body.ask.state).toBe("moving");
    expect((await f.act({ act: "go" })).body.ask.state).toBe("moving");
    expect(await f.list()).toMatchObject([{ id: f.id(), botId: f.bot.id, threadId: f.threadId, bot: "Scout", ask: { state: "moving" } }]);
  });

  it.each(["asking", "waiting"])("a message from the person while it is %s cancels it, and the card says so", async (state) => {
    const f = fixture();
    f.raise();
    if (state === "waiting") await f.act({ act: "accept", place: CLOUD, by: LAPTOP });
    f.say("Wait, one more thing");
    await settled();
    expect(f.ask().state).toBe("overtaken");
    expect(f.card()[0]!.card).toMatchObject({ dismissed: true, options: [], subtitle: "Not moved, because you wrote a new message." });
    expect((await f.act({ act: "go" })).body.ask.state).toBe("overtaken");
    expect((await f.act({ act: "accept", place: CLOUD, by: LAPTOP })).status).toBe(409);
  });

  it("a message still waiting to run cancels it too, and one from a bot doesn't", async () => {
    const f = await accepted();
    f.say("status?", { peerAsk: { botId: "b2", name: "Rex" } });
    await settled();
    expect(f.ask().state).toBe("waiting");
    f.world.queued = true;
    expect((await f.act({ act: "go" })).body.ask.state).toBe("overtaken");
  });

  it("Stop ends it, and once it moves a message or Stop no longer changes it", async () => {
    const f = await accepted();
    f.stop();
    expect(f.ask().state).toBe("ended");
    const g = await accepted();
    await g.act({ act: "go" });
    g.say("hello?");
    await settled();
    g.stop();
    expect(g.ask().state).toBe("moving");
  });

  it("waits on while the app can't say yet whether the move may begin, with Cancel and the person's word as before", async () => {
    for (const [no, state] of [[(f: Awaited<ReturnType<typeof accepted>>) => void f.say("No, stay here after all."), "overtaken"], [(f: Awaited<ReturnType<typeof accepted>>) => void f.answer("deny"), "cancelled"]] as const) {
      const f = await accepted();
      expect((await f.act({ act: "go", wait: true })).body.ask.state).toBe("waiting");
      no(f);
      await settled();
      expect((await f.act({ act: "go", wait: true })).body.ask.state).toBe(state);
      expect((await f.act({ act: "go" })).body.ask.state).toBe(state);
    }
  });

  it("asked again before the move begins, a message since or one that still waits ends it; once the bot is held it doesn't", async () => {
    for (const queued of [false, true]) {
      const f = await accepted();
      await f.act({ act: "go" });
      if (queued) f.world.queued = true; else f.say("No, stay here after all.");
      await settled();
      expect((await f.act({ act: "go" })).body.ask.state).toBe("overtaken");
      expect(f.card()[0]!.card).toMatchObject({ dismissed: true, subtitle: "Not moved, because you wrote a new message." });
    }
    const held = await accepted();
    await held.act({ act: "go" });
    held.say("hello?");
    held.store.patchBot(held.bot.id, { movedTo: { state: "moving", team: { id: "my-cloud", name: "My Cloud" } } } as never);
    expect((await held.act({ act: "go" })).body.ask.state).toBe("moving");
  });

  it("a refused start puts the card back with the app's sentence, to try again", async () => {
    const f = await accepted();
    await f.act({ act: "go" });
    expect((await f.act({ act: "refused", error: "Update hetzner-1 to move bots here." })).body.ask).toMatchObject({ state: "asking", error: "Update hetzner-1 to move bots here." });
    expect(f.card()[0]!.card).not.toHaveProperty("dismissed");
    expect((await f.act({ act: "accept", place: CLOUD, by: LAPTOP })).body.ask).not.toHaveProperty("error");
  });

  it("a bot that arrives by another move has no card left that asks; one whose own move this is waits for its word", async () => {
    const f = await accepted();
    await f.act({ act: "go" });
    f.asks.landed(f.bot.id);
    expect(f.ask().state).toBe("moving");
    await f.act({ act: "refused", error: "Remove the copy on My Cloud, then try again." });
    f.asks.landed("another");
    expect(f.ask()).toMatchObject({ state: "asking", error: expect.any(String) });
    f.asks.landed(f.bot.id);
    expect(f.ask().state).toBe("ended");
    expect(f.ask()).not.toHaveProperty("error");
    expect(f.card()[0]!.card).toMatchObject({ dismissed: true });
    expect(f.started).toEqual([]);
  });

  it("one on its way that nobody speaks of within a minute ends too, a later one does not, and its move's word still counts after that", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const f = await accepted();
      await f.act({ act: "go" });
      f.asks.landed(f.bot.id);
      await vi.advanceTimersByTimeAsync(59_000);
      expect(f.ask().state).toBe("moving");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(f.ask().state).toBe("ended");
      expect((await f.act({ act: "arrived", place: CLOUD })).body.ask).toMatchObject({ state: "moved", wentOn: true });
      expect(f.ask()).not.toHaveProperty("landed");
      expect(f.started).toHaveLength(1);
      const late = await accepted();
      late.asks.landed("another");
      await vi.advanceTimersByTimeAsync(61_000);
      expect(late.ask().state).toBe("waiting");
    } finally { vi.useRealTimers(); }
  });

  it("keeps an accepted card over a restart, and a new line still cancels it", async () => {
    const f = await accepted();
    f.restart();
    expect(await f.list()).toMatchObject([{ ask: { state: "waiting", place: CLOUD } }]);
    f.say("never mind");
    await settled();
    expect(f.ask().state).toBe("overtaken");
  });

  it("tells a client what to send, and answers for a card that is gone", async () => {
    const f = fixture();
    f.raise();
    expect(await f.act({ act: "fly" })).toMatchObject({ status: 400, body: { error: expect.stringContaining("accept") } });
    expect((await f.act({ act: "accept", place: { key: "https://x", kind: "my-cloud", name: "x" }, by: LAPTOP })).status).toBe(400);
  });
});

describe("where it arrived", () => {
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));
  /** The card as a move carried it: still asking, waiting or moving in the copy. */
  const carried = async () => { const f = fixture(); f.raise(); await f.act({ act: "accept", place: CLOUD, by: LAPTOP }); await f.act({ act: "go" }); return f; };

  it("goes on once with the note in the same conversation, whatever is asked again", async () => {
    const f = await carried();
    expect((await f.act({ act: "arrived", place: CLOUD })).body.ask).toMatchObject({ state: "moved", wentOn: true });
    expect((await f.act({ act: "arrived", place: CLOUD })).body.ask).toMatchObject({ state: "moved", wentOn: true });
    f.restart();
    await f.act({ act: "arrived", place: CLOUD });
    expect(f.started).toEqual([{ text: arrivalText("My Cloud", "Finish the report"), opts: { threadId: f.threadId, cardContinuation: true, requestMessageId: f.line.id } }]);
  });

  it("stays quiet when the person wrote first there, and still says it arrived", async () => {
    const f = await carried();
    f.say("I'm here already");
    expect((await f.act({ act: "arrived", place: CLOUD })).body.ask).toEqual({ state: "moved", note: "Finish the report", place: CLOUD, by: LAPTOP });
    expect(f.started).toEqual([]);
  });

  it.each(["asking", "declined", "cancelled", "overtaken", "ended"])("a card that is %s there never has the bot go on", async (state) => {
    const f = fixture();
    f.raise();
    if (state === "declined") f.answer("deny");
    if (state === "cancelled") { await f.act({ act: "accept", place: CLOUD, by: LAPTOP }); f.answer("deny"); }
    if (state === "overtaken") { f.say("wait"); await settled(); }
    if (state === "ended") f.stop();
    expect(await f.act({ act: "arrived", place: CLOUD })).toMatchObject({ status: 409, body: { over: true } });
    expect((await f.act({ act: "moved", wentOn: true })).body.ask.state).toBe(state);
    expect(f.ask().state).toBe(state);
    expect(f.started).toEqual([]);
  });

  it("does nothing while the bot doesn't live there", async () => {
    const f = await carried();
    f.store.patchBot(f.bot.id, { movedTo: { state: "moving", at: 1, team: { id: "computer-1", name: "Mac" } } } as never);
    expect((await f.act({ act: "arrived", place: CLOUD })).status).toBe(409);
    expect(f.ask().state).toBe("moving");
    expect(f.started).toEqual([]);
  });

  it("says when it couldn't go on by itself", async () => {
    const f = await carried();
    f.fail(new Error("Choose an AI first."));
    await f.act({ act: "arrived", place: CLOUD });
    await settled();
    expect(f.ask()).toMatchObject({ state: "moved", wentOn: false });
  });

  it("the place it left is told the same, without a turn", async () => {
    const f = await carried();
    expect((await f.act({ act: "moved", wentOn: true })).body.ask).toMatchObject({ state: "moved", wentOn: true });
    expect(f.started).toEqual([]);
    expect(await f.list()).toEqual([]);
  });
});
