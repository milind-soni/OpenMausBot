import { canManage, canReach } from "./peer-roster.ts";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MOVE_BOT_FIELDS, moveKindsRoute, type MoveKindsDeps } from "./cloud-send-kinds.ts";
import { chiefLevel, readTeamRolesWith } from "./chief-level.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { defaultBotPatchRefusal, ensureDefaultBot, materializeEmptyDefaultBot } from "./default-bot.ts";
import * as mdb from "./message-db.ts";
import { Store, type BotRecord } from "./store.ts";
import { availableTools, catalogProfileFromEnv } from "./drivers/agents-catalog.ts";
import { createBrief } from "./host/brief.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });
const placeMausBots = (store: Store) => store.bots.filter((bot) => bot.defaultBot && !bot.defaultBot.person);
const intros = (store: Store, bot: BotRecord) => (bot.tasks ?? []).flatMap((task) => store.messagesFor(task.threadId)).filter((message) => message.helperIntro);
const boot = async (store: Store) => ensureDefaultBot(store, { dataDir: DATA_DIR });
/** Who the daily brief comes from, as the server picks it. */
const briefChief = (store: Store) => createBrief({ store, dataDir: DATA_DIR, hosted: false, watching: () => true, mainThread: (id) => store.bot(id)?.threadId,
  threadBusy: () => false, notify: () => {}, runs: () => [], needsYou: () => [], engineName: () => "Claude", hostTimeZone: () => "UTC", language: () => undefined, session: () => null,
  address: () => undefined, failRun: () => {}, keep: () => {}, items: () => null }).chief();
/** A new install from before MausBot was marked: its first bot was MausBot in silver, made its Chief. */
async function seededBefore(store: Store): Promise<BotRecord> {
  const seeded = await store.createBot({ name: "MausBot", color: "silver" });
  await store.setChiefOfStaff(seeded.id);
  return seeded;
}

describe("personal first-use model materialization", () => {
  it("fills an empty MausBot once when first-use selections race", async () => {
    let bot = { id: "maus", defaultBot: {}, modelSelection: { instanceId: "", model: "" } } as BotRecord;
    const applyModelDefault = vi.fn((_id: string, modelSelection: ModelSelection) => {
      bot = { ...bot, modelSelection };
      return bot;
    });
    const store = { bot: () => bot, applyModelDefault };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const choose = async (model: string) => { await gate; return { instanceId: "litellm", model }; };
    const first = materializeEmptyDefaultBot(store, "maus", () => choose("model-a"));
    const second = materializeEmptyDefaultBot(store, "maus", () => choose("model-b"));
    release();
    await Promise.all([first, second]);
    expect(applyModelDefault).toHaveBeenCalledTimes(1);
    expect(bot.modelSelection).toEqual({ instanceId: "litellm", model: "model-a" });
  });

  it("leaves the bot empty when the caller has no usable personal model", async () => {
    const bot = { id: "maus", defaultBot: {}, modelSelection: { instanceId: "", model: "" } } as BotRecord;
    const applyModelDefault = vi.fn();
    const result = await materializeEmptyDefaultBot({ bot: () => bot, applyModelDefault }, "maus", async () => ({ instanceId: "", model: "" }));
    expect(result?.modelSelection).toEqual({ instanceId: "", model: "" });
    expect(applyModelDefault).not.toHaveBeenCalled();
  });
});

describe("MausBot, every person's helper", () => {
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));
  afterEach(() => readTeamRolesWith(() => null));

  it("gives a fresh install one MausBot, its Chief, in chrome, introduced once", async () => {
    const store = new Store(selection);
    await store.seedIfEmpty();
    await boot(store);
    await boot(store);
    const again = new Store(selection);
    await again.seedIfEmpty();
    await boot(again);
    expect(again.bots).toHaveLength(1);
    const maus = placeMausBots(again)[0]!;
    expect(maus).toMatchObject({ name: "MausBot", color: "chrome", chiefOfStaff: true, defaultBot: {} });
    expect(intros(again, maus)).toHaveLength(1);
  });

  it("leaves a Team Cloud member's MausBot uncrowned: only its person's own requests reach a bot everyone sees, and it manages none", async () => {
    const store = new Store(selection);
    await store.seedIfEmpty({ defaultBot: false });
    const own = (await ensureDefaultBot(store, { dataDir: DATA_DIR, person: "ada@acme.test", team: "Acme" }))!;
    expect(own.chiefOfStaff).toBeFalsy();
    const fox = await store.createBot({ name: "Fox", reportsTo: "ada@acme.test" } as never);
    expect(canReach(own, fox)).toBe(false);
    expect(canManage(own, fox)).toBe(false);
  });

  it("gives an existing install without one a MausBot once on update, beside its Chief, which stays exactly as it was", async () => {
    const store = new Store(selection);
    const chief = await store.createBot({ name: "Pixel" });
    await store.setChiefOfStaff(chief.id);
    await store.createBot({ name: "Writer", title: "Writer", soul: "Write." });
    const before = structuredClone(store.bot(chief.id));
    const maus = (await boot(store))!;
    expect(maus).toMatchObject({ name: "MausBot", color: "chrome", defaultBot: {} });
    expect(maus.chiefOfStaff).toBeFalsy();
    expect(chiefLevel(maus)).toBe(true);
    expect(store.bot(chief.id)).toEqual(before);
    expect(intros(store, maus)).toHaveLength(1);
    const restarted = new Store(selection);
    await boot(restarted);
    expect(placeMausBots(restarted).map((bot) => bot.id)).toEqual([maus.id]);
    expect(restarted.bots).toHaveLength(3);
    expect(restarted.bots.filter((bot) => bot.chiefOfStaff).map((bot) => bot.id)).toEqual([chief.id]);
  });

  it("adopts a new install's renamed MausBot with its history instead of making another, and puts the intro on top of a new conversation", async () => {
    const store = new Store(selection);
    const seeded = await seededBefore(store);
    const first = seeded.threadId;
    store.appendMessage(first, { role: "user", kind: "text", text: "Book my flights." });
    await store.patchBot(seeded.id, { name: "Jarvis" });
    const history = store.messagesFor(first).map((message) => message.id);
    await store.createBot({ name: "Writer" });
    const adopted = (await boot(store))!;
    expect(adopted.id).toBe(seeded.id);
    expect(adopted).toMatchObject({ name: "Jarvis", color: "chrome", chiefOfStaff: true, defaultBot: {} });
    expect(store.bots).toHaveLength(2);
    expect(history).toHaveLength(2);
    expect(store.messagesFor(first).map((message) => message.id)).toEqual(history);
    expect(adopted.threadId).not.toBe(first);
    expect(store.messagesFor(adopted.threadId).map((message) => message.helperIntro)).toEqual([true]);
    await boot(new Store(selection));
    expect(intros(new Store(selection), new Store(selection).bot(seeded.id)!)).toHaveLength(1);
  });

  it("keeps the colour the person gave an adopted MausBot", async () => {
    const store = new Store(selection);
    const seeded = await seededBefore(store);
    await store.patchBot(seeded.id, { color: "blue" });
    expect(await boot(store)).toMatchObject({ id: seeded.id, color: "blue" });
  });

  it("makes MausBot the Chief of a place that has none, so the brief has someone to come from", async () => {
    const store = new Store(selection);
    await store.createBot({ name: "Pixel" });
    const maus = (await boot(store))!;
    expect(store.bot(maus.id)?.chiefOfStaff).toBe(true);
    expect(briefChief(store)?.id).toBe(maus.id);
    expect(intros(store, maus)[0]?.text).toContain("Hey! I'm MausBot. I'm new here. I'm here to be your Chief of Staff. I can manage your other bots.");
  });

  it("makes an adopted MausBot the Chief when its place has none left", async () => {
    const store = new Store(selection);
    const seeded = await seededBefore(store);
    await store.setChiefOfStaff(null);
    expect(store.bot(seeded.id)?.chiefOfStaff).toBeFalsy();
    expect((await boot(store))?.id).toBe(seeded.id);
    expect(store.bot(seeded.id)?.chiefOfStaff).toBe(true);
    expect(briefChief(store)?.id).toBe(seeded.id);
  });

  it("leaves a place's own Chief as the Chief, and the brief comes from MausBot, which says so", async () => {
    const store = new Store(selection);
    const chief = await store.createBot({ name: "Clive" });
    await store.setChiefOfStaff(chief.id);
    const maus = (await boot(store))!;
    expect(store.bot(maus.id)?.chiefOfStaff).toBeFalsy();
    expect(briefChief(store)?.id).toBe(maus.id);
    expect(intros(store, maus)[0]?.text).toContain("your helper for everything here");
    expect(intros(store, maus)[0]?.text).toContain("keep an eye on your day");
    expect(intros(store, maus)[0]?.text).not.toContain("Chief of Staff");
  });

  it("keeps a MausBot Chief hidden from the sidebar working as the Chief", async () => {
    const store = new Store(selection);
    const maus = (await boot(store))!;
    await store.patchBot(maus.id, { sidebarHidden: true });
    const restarted = new Store(selection);
    await boot(restarted);
    expect(restarted.bot(maus.id)).toMatchObject({ chiefOfStaff: true, sidebarHidden: true });
    expect(briefChief(restarted)?.id).toBe(maus.id);
  });

  it("shows a hidden MausBot again after a profile rename or a department move", async () => {
    const store = new Store(selection);
    const maus = (await boot(store))!;
    const hiddenAfter = async (change: () => unknown) => {
      await store.patchBot(maus.id, { sidebarHidden: true });
      change();
      return store.bot(maus.id)?.sidebarHidden;
    };
    expect(await hiddenAfter(async () => await store.patchBotProfile(maus.id, { title: "Helper" }))).toBe(true);
    expect(await hiddenAfter(async () => await store.patchBotProfile(maus.id, { name: "Nova" }))).toBe(false);
    expect(await hiddenAfter(async () => await store.setBotsSection([maus.id], "Work"))).toBe(false);
    expect(await hiddenAfter(async () => await store.setBotsSection([maus.id], "Work"))).toBe(true);
    expect(await hiddenAfter(async () => await store.updateTeamMembers("Work", [], [maus.id]))).toBe(false);
    expect(await hiddenAfter(async () => await store.updateTeamMembers("Work", [maus.id], []))).toBe(false);
  });

  it("shows a hidden MausBot again after its department is deleted or a reviewed setup renames it", async () => {
    const store = new Store(selection);
    const maus = (await boot(store))!;
    await store.setBotsSection([maus.id], "Work");
    await store.patchBot(maus.id, { sidebarHidden: true });
    expect(await store.deleteSection("Work")).toBeUndefined();
    expect(store.bot(maus.id)?.sidebarHidden).toBe(false);
    await store.patchBot(maus.id, { sidebarHidden: true });
    await store.applyTeamSetup({ version: 1, requestId: "setup-rename", botId: maus.id, threadId: maus.threadId,
      reason: "Requested", createdAt: 1, requesterRevision: "fixture", newTeams: [], operations: [
        { action: "update", botId: maus.id, fields: { name: "Nova" } },
      ] });
    expect(store.bot(maus.id)).toMatchObject({ name: "Nova", sidebarHidden: false });
  });

  it("knows a renamed MausBot by its mark: no second one on update, Chief tools kept", async () => {
    const store = new Store(selection);
    await store.createBot({ name: "Writer" });
    const chief = await store.createBot({ name: "Clive" });
    await store.setChiefOfStaff(chief.id);
    const maus = (await boot(store))!;
    await store.patchBot(maus.id, { name: "Jarvis", color: "blue" });
    const restarted = new Store(selection);
    boot(restarted);
    expect(placeMausBots(restarted).map((bot) => [bot.id, bot.name])).toEqual([[maus.id, "Jarvis"]]);
    expect(chiefLevel(restarted.bot(maus.id))).toBe(true);
    expect(restarted.bots).toHaveLength(3);
  });

  it("never takes a first bot that is not a new install's MausBot: it gets a MausBot beside it", async () => {
    const store = new Store(selection);
    const pixel = await store.createBot({ name: "Pixel" });
    const maus = (await boot(store))!;
    expect(maus.id).not.toBe(pixel.id);
    expect(store.bot(pixel.id)?.defaultBot).toBeUndefined();
  });

  it("introduces itself once: not again after the asks were answered or dismissed, nor after a restart", async () => {
    const store = new Store(selection);
    const maus = (await boot(store))!;
    const [intro] = intros(store, maus);
    expect(intro?.card?.options).toHaveLength(4);
    store.appendMessage(maus.threadId, { role: "user", kind: "text", text: "What can you do?" });
    expect(store.messagesFor(maus.threadId).find((message) => message.id === intro!.id)?.card?.dismissed).toBe(true);
    for (let restart = 0; restart < 2; restart++) await boot(new Store(selection));
    const after = new Store(selection);
    expect(intros(after, after.bot(maus.id)!)).toHaveLength(1);
  });

  it("never counts its intro as something that needs the person", async () => {
    const store = new Store(selection);
    const maus = (await boot(store))!;
    expect(intros(store, maus)).toHaveLength(1);
    expect(mdb.attentionRows(0).filter((row) => row.kind === "options")).toEqual([]);
  });

  it("is hidden, never deleted or archived, and a hidden MausBot is never made again", async () => {
    const store = new Store(selection);
    const maus = (await boot(store))!;
    const other = await store.createBot({ name: "Writer" });
    await expect(store.deleteBot(maus.id)).rejects.toThrow(/MausBot can't be deleted or archived/);
    expect(store.bot(maus.id)).toBeTruthy();
    expect(defaultBotPatchRefusal(maus, { hidden: true })).toMatch(/Show MausBot in the sidebar/);
    expect(defaultBotPatchRefusal(other, { sidebarHidden: true })).toMatch(/Only MausBot/);
    expect(defaultBotPatchRefusal(maus, { sidebarHidden: "yes" })).toBe("sidebarHidden must be true or false");
    expect(defaultBotPatchRefusal(maus, { sidebarHidden: true })).toBeNull();
    await store.patchBot(maus.id, { sidebarHidden: true });
    const restarted = new Store(selection);
    boot(restarted);
    expect(placeMausBots(restarted).map((bot) => [bot.id, bot.sidebarHidden])).toEqual([[maus.id, true]]);
    await restarted.patchBot(maus.id, { sidebarHidden: false });
    expect(new Store(selection).bot(maus.id)?.sidebarHidden).toBe(false);
  });

  it("demotes to a regular bot on defaultBot: null, then it can be deleted", async () => {
    const store = new Store(selection);
    const maus = (await boot(store))!;
    const other = await store.createBot({ name: "Writer" });
    expect(defaultBotPatchRefusal(maus, { defaultBot: {} })).toMatch(/only be cleared/);
    expect(defaultBotPatchRefusal(maus, { defaultBot: null })).toBeNull();
    expect(defaultBotPatchRefusal(other, { defaultBot: null })).toBeNull();
    await store.patchBot(maus.id, { defaultBot: undefined });
    expect(store.bot(maus.id)?.defaultBot).toBeUndefined();
    await expect(store.deleteBot(maus.id)).resolves.toBe(true);
    expect(store.bot(maus.id)).toBeNull();
  });

  it("is never made twice for one place, even once its mark is gone", async () => {
    const store = new Store(selection);
    const maus = (await boot(store))!;
    await store.patchBot(maus.id, { defaultBot: undefined });
    expect(await boot(store)).toBeNull();
    expect(store.bots).toHaveLength(1);
  });

  it("keeps the oldest when two are marked", async () => {
    const store = new Store(selection);
    const first = (await boot(store))!;
    const second = await store.createBot({ name: "MausBot 2" });
    await store.patchBot(second.id, { defaultBot: {} });
    expect((await boot(store))?.id).toBe(first.id);
    expect(placeMausBots(store).map((bot) => bot.id)).toEqual([first.id]);
  });

  it("gives each Team Cloud member their own private MausBot, and the team no MausBot of its own", async () => {
    const store = new Store(selection);
    await store.seedIfEmpty({ defaultBot: false });
    expect(store.bots).toHaveLength(1);
    expect(store.bots[0]).toMatchObject({ chiefOfStaff: true });
    expect(store.bots[0]?.defaultBot).toBeUndefined();
    const ada = (await ensureDefaultBot(store, { dataDir: DATA_DIR, person: "Ada@Example.com", team: "Acme" }))!;
    const bea = (await ensureDefaultBot(store, { dataDir: DATA_DIR, person: "bea@example.com", team: "Acme" }))!;
    expect((await ensureDefaultBot(store, { dataDir: DATA_DIR, person: "ada@example.com", team: "Acme" }))?.id).toBe(ada.id);
    expect(ada).toMatchObject({ name: "MausBot", defaultBot: { person: "ada@example.com" }, visibility: { people: ["ada@example.com"] } });
    expect(bea).toMatchObject({ defaultBot: { person: "bea@example.com" }, visibility: { people: ["bea@example.com"] } });
    expect(ada.chiefOfStaff).toBeFalsy();
    expect(intros(store, ada)[0]?.text).toContain("On Acme, I'm here for you and look after your own bots.");
    expect(intros(store, ada)[0]?.text).not.toContain("keep an eye on your day");
    expect(store.bots).toHaveLength(3);
  });

  it("holds a Chief's tools, never more than its member: a User's MausBot holds none", async () => {
    const store = new Store(selection);
    const place = (await boot(store))!;
    const member = (await ensureDefaultBot(store, { dataDir: DATA_DIR, person: "user@example.com", team: "Acme" }))!;
    const admin = (await ensureDefaultBot(store, { dataDir: DATA_DIR, person: "admin@example.com", team: "Acme" }))!;
    const tools = (bot: BotRecord) => availableTools(catalogProfileFromEnv({ OMB_CHIEF_OF_STAFF: chiefLevel(bot) ? "1" : "0", OMB_BOT_ID: bot.id })).map((tool) => tool.name);
    expect(tools(place)).toEqual(expect.arrayContaining(["create_bot", "propose_team_setup", "retry_thread", "manage_room"]));
    expect([chiefLevel(member), chiefLevel(admin)]).toEqual([false, false]);
    readTeamRolesWith((email) => email === "admin@example.com" ? "admin" : email === "user@example.com" ? "member" : null);
    expect([chiefLevel(member), chiefLevel(admin)]).toEqual([false, true]);
    expect(tools(member)).not.toContain("create_bot");
    expect(tools(admin)).toContain("create_bot");
  });

  describe("moves", () => {
    const OWNER = { person: "p_owner0000000000000000", name: "Amit" };
    const deps = (store: Store): MoveKindsDeps => ({ dataDir: DATA_DIR, store, routines: () => null, calls: () => null, webhooks: () => null, appEvents: () => null,
      claudeCodeSkills: () => [], instanceExists: () => true, owner: () => OWNER, ownRoutine: () => {} } as unknown as MoveKindsDeps);
    async function arrive(store: Store, id: string, record: Record<string, unknown>, computer?: string, extra: Record<string, unknown> = {}) {
      let status = 0;
      await moveKindsRoute(deps(store), { path: "/api/cloud-send/kind", method: "PUT", url: new URL("http://127.0.0.1/api/cloud-send/kind"), auth: {} as never, req: {} as never,
        res: { setHeader() {} } as never, json: ((_res: unknown, code: number) => { status = code; }) as never,
        readBody: (async () => ({ v: 1, key: `bot:${id}`, dataDir: "/Users/amit/.openmausbot", record, ...(computer ? { computer } : {}), ...extra })) as never });
      return status;
    }
    const fields = (bot: Record<string, unknown>) => Object.fromEntries(MOVE_BOT_FIELDS.map((name) => [name, bot[name] ?? null]));

    it("leaves My Cloud exactly one MausBot when this computer's arrives: My Cloud's unused one is archived, whatever order the Chief comes in", async () => {
      const cloud = new Store(selection);
      await cloud.seedIfEmpty();
      await boot(cloud);
      const starter = placeMausBots(cloud)[0]!;
      const arrivingMaus = await cloud.createBot({ name: "MausBot" }, { id: "desk-maus-000001", seedMessages: false });
      expect(await arrive(cloud, arrivingMaus.id, fields({ defaultBot: {}, sidebarHidden: true, welcomed: true }))).toBe(200);
      expect(placeMausBots(cloud).map((bot) => bot.id)).toEqual([arrivingMaus.id]);
      expect(cloud.bot(arrivingMaus.id)).toMatchObject({ sidebarHidden: true, welcomed: true });
      expect(cloud.bot(starter.id)).toMatchObject({ chiefOfStaff: true });
      expect(cloud.bot(starter.id)?.hidden).toBeFalsy();
      const pixel = await cloud.createBot({ name: "Pixel" }, { id: "desk-chief-00001", seedMessages: false });
      expect(await arrive(cloud, pixel.id, fields({ chiefOfStaff: true }))).toBe(200);
      expect(cloud.bot(starter.id)).toMatchObject({ hidden: true });
      expect(cloud.bot(starter.id)?.defaultBot).toBeUndefined();
      expect(cloud.bots.filter((bot) => bot.chiefOfStaff).map((bot) => bot.id)).toEqual([pixel.id]);
      expect(placeMausBots(cloud).map((bot) => bot.id)).toEqual([arrivingMaus.id]);
    });

    it("still makes one MausBot on My Cloud when this computer's arrives renamed and with its own picture", async () => {
      const cloud = new Store(selection);
      await cloud.seedIfEmpty();
      await boot(cloud);
      const starter = placeMausBots(cloud)[0]!;
      await cloud.patchBot(starter.id, { name: "Starter" });
      const arriving = await cloud.createBot({ name: "Jarvis" }, { id: "desk-maus-000003", seedMessages: false });
      await cloud.patchBot(arriving.id, { avatarUrl: "/api/attachments/jarvis.png", avatarCrop: "circle" });
      expect(await arrive(cloud, arriving.id, fields({ defaultBot: {}, welcomed: true }))).toBe(200);
      expect(placeMausBots(cloud).map((bot) => [bot.id, bot.name, bot.avatarUrl])).toEqual([[arriving.id, "Jarvis", "/api/attachments/jarvis.png"]]);
      expect(cloud.bot(starter.id)?.defaultBot).toBeUndefined();
    });

    it("keeps a My Cloud MausBot someone already used as the MausBot, and the arriving one becomes an ordinary bot named for its computer (email 1a1c22b6)", async () => {
      const cloud = new Store(selection);
      await cloud.seedIfEmpty();
      const theirs = (await boot(cloud))!;
      cloud.appendMessage(theirs.threadId, { role: "user", kind: "text", text: "Hi" });
      const arriving = await cloud.createBot({ name: "MausBot" }, { id: "desk-maus-000002", seedMessages: false });
      expect(await arrive(cloud, arriving.id, fields({ defaultBot: {}, sidebarHidden: true }), "Amit's MacBook")).toBe(200);
      expect(placeMausBots(cloud).map((bot) => bot.id)).toEqual([theirs.id]);
      expect(cloud.bot(theirs.id)).toMatchObject({ name: "MausBot", chiefOfStaff: true });
      expect(cloud.bot(theirs.id)?.hidden).toBeFalsy();
      const moved = cloud.bot(arriving.id)!;
      expect(moved).toMatchObject({ name: "MausBot (from Amit's MacBook)" });
      expect([moved.defaultBot, moved.sidebarHidden, moved.hidden]).toEqual([undefined, undefined, undefined]);
      expect(defaultBotPatchRefusal(moved, { hidden: true })).toBeNull();
      expect(defaultBotPatchRefusal(cloud.bot(theirs.id), { hidden: true })).toContain("can't be deleted or archived");
      expect((await boot(cloud))?.id).toBe(theirs.id);
      // A Mac MausBot that was the Chief there doesn't take the crown from the one kept here.
      const chief = await cloud.createBot({ name: "MausBot" }, { id: "desk-maus-000006", seedMessages: false });
      expect(await arrive(cloud, chief.id, fields({ defaultBot: {}, chiefOfStaff: true }), "Amit's MacBook")).toBe(200);
      expect(cloud.bots.filter((bot) => bot.chiefOfStaff).map((bot) => bot.id)).toEqual([theirs.id]);
      // Nor on a later pass that sends only its Chief fields: the computer it comes from says it is the MausBot there.
      expect(await arrive(cloud, chief.id, { chiefOfStaff: true, managedSections: ["General"] }, "Amit's MacBook", { sourceDefault: true })).toBe(200);
      expect(cloud.bots.filter((bot) => bot.chiefOfStaff).map((bot) => bot.id)).toEqual([theirs.id]);
      expect(placeMausBots(cloud).map((bot) => bot.id)).toEqual([theirs.id]);
      // Nor from a Chief here that is not the MausBot.
      const lee = await cloud.createBot({ name: "Lee" }, { id: "cloud-lee-000008", seedMessages: false });
      cloud.setChiefOfStaff(lee.id);
      const third = await cloud.createBot({ name: "MausBot" }, { id: "desk-maus-000009", seedMessages: false });
      expect(await arrive(cloud, third.id, fields({ defaultBot: {}, chiefOfStaff: true, managedSections: ["General"] }), "Amit's MacBook")).toBe(200);
      expect(cloud.bots.filter((bot) => bot.chiefOfStaff).map((bot) => bot.id)).toEqual([lee.id]);
      // A Chief that is not a MausBot takes the crown.
      const ada = await cloud.createBot({ name: "Ada" }, { id: "desk-ada-000007", seedMessages: false });
      expect(await arrive(cloud, ada.id, { chiefOfStaff: true }, "Amit's MacBook")).toBe(200);
      expect(cloud.bots.filter((bot) => bot.chiefOfStaff).map((bot) => bot.id)).toEqual([ada.id]);
    });

    it("keeps a used MausBot here and leaves a renamed arriving one its own name, or names an unknown computer plainly", async () => {
      const cloud = new Store(selection);
      const theirs = (await boot(cloud))!;
      await cloud.patchBot(theirs.id, { soul: "Answer in French." });
      const jarvis = await cloud.createBot({ name: "Jarvis" }, { id: "desk-maus-000004", seedMessages: false });
      expect(await arrive(cloud, jarvis.id, fields({ defaultBot: {} }), "Amit's MacBook")).toBe(200);
      expect(cloud.bot(jarvis.id)).toMatchObject({ name: "Jarvis" });
      expect(cloud.bot(jarvis.id)?.defaultBot).toBeUndefined();
      const unnamed = await cloud.createBot({ name: "MausBot" }, { id: "desk-maus-000005", seedMessages: false });
      expect(await arrive(cloud, unnamed.id, fields({ defaultBot: {} }))).toBe(200);
      expect(cloud.bot(unnamed.id)).toMatchObject({ name: "MausBot (from another computer)" });
      expect(placeMausBots(cloud).map((bot) => bot.id)).toEqual([theirs.id]);
    });

    it("comes home to exactly the one MausBot My Cloud had, and makes none", async () => {
      const cloud = new Store(selection);
      await cloud.seedIfEmpty();
      const mausOnCloud = (await boot(cloud))!;
      await cloud.patchBot(mausOnCloud.id, { name: "Jarvis", sidebarHidden: true });
      const backup = readFileSync(join(DATA_DIR, "bots.json"), "utf8");
      for (const file of ["bots.json", "default-bot.json"]) rmSync(join(DATA_DIR, file), { force: true });
      const desk = new Store(selection);
      await desk.seedIfEmpty();
      await boot(desk);
      rmSync(join(DATA_DIR, "bots.json"));
      writeFileSync(join(DATA_DIR, "bots.json"), backup);
      const home = new Store(selection);
      await home.seedIfEmpty();
      await boot(home);
      expect(home.bots.map((bot) => bot.id)).toEqual([mausOnCloud.id]);
      expect(placeMausBots(home)[0]).toMatchObject({ name: "Jarvis", sidebarHidden: true });
    });
  });
});
