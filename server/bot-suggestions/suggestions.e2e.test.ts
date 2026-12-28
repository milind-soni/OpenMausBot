import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { SUGGESTION_RECORDS_SOURCE } from "../records-block.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { launchRestartableServer, type RestartableServer } from "../testing/restartable-server.ts";

// Suggestions on a real server (temporary home, the fake Claude CLI): the person's chat, the look, the card and its two
// answers. The server's clock moves on by hand, so nothing waits 45 minutes, and each test is a day of its own.
const MINUTE = 60_000;
const QUIET = 46 * MINUTE;
const WAIT = { timeout: 30_000 };
// Midday when the suite starts, so every look falls between 9:00 and 21:00.
const MIDDAY_ZONE = (() => { const offset = 12 - new Date().getUTCHours(); return `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`; })();
const LOOK = "You read a person's recent chats";
const WRITING = "You are one of a person's bots, and you write one message to";
const CAPTURE = "You are the CAPTURE step of a memory system";
const NOTHING = JSON.stringify({ find: null, dated: [] });
const FAKE_CLI = fileURLToPath(new URL("../testing/fake-claude-cli.ts", import.meta.url));

const scratch = mkdtempSync(join(tmpdir(), "omb-suggestions-"));
const routes = join(scratch, "routes.json");
const textLog = join(scratch, "text.jsonl");
const turnLog = join(scratch, "turns.jsonl");
const replies = join(scratch, "replies.json");
const gate = join(scratch, "gate");

let server: RestartableServer;

async function call(method: string, path: string, body?: unknown, token?: string): Promise<{ status: number; body: any }> {
  const response = await fetch(`${server.url}${path}`, {
    method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : { origin: server.url }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}
async function api(method: string, path: string, body?: unknown, status = 200): Promise<any> {
  const answer = await call(method, path, body);
  expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.body)}`).toBe(status);
  return answer.body;
}

type Chat = { id: string; threadId: string };
const lines = (file: string): string[] => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);
const asked = (marker: string) => lines(textLog).map((line) => JSON.parse(line).prompt as string).filter((prompt) => prompt.includes(marker));
/** Every text part of each prompt a turn was given. */
const turns = () => lines(turnLog).map((line) => {
  const content = JSON.parse(line)?.message?.content ?? JSON.parse(line);
  return typeof content === "string" ? content : (content as any[]).map((part) => part.text ?? "").join("\n");
});
const answerWith = (look: string, draft?: { offer: string; prepared: string; summary: string }) =>
  writeFileSync(routes, JSON.stringify({ [LOOK]: look, ...(draft ? { [WRITING]: JSON.stringify(draft) } : {}) }));

const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as any[];
const cardIn = async (threadId: string) => (await messages(threadId)).findLast((message) => message.botSuggestion);
const idle = (botId: string) => expect.poll(async () => (await api("GET", "/api/bots")).bots.find((bot: any) => bot.id === botId)?.busy === true, WAIT).toBe(false);

async function newBot(name: string, instanceId = "claude"): Promise<Chat> {
  const { bot } = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: "claude-sonnet-5" } }, 201);
  return { id: bot.id, threadId: bot.threadId };
}
async function say(chat: Chat, text: string, token?: string): Promise<void> {
  const before = (await messages(chat.threadId)).length;
  const sent = await call("POST", `/api/bots/${chat.id}/messages`, { threadId: chat.threadId, text }, token);
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  await expect.poll(async () => (await messages(chat.threadId)).slice(before).some((message) => message.role === "bot" && message.kind === "text"), WAIT).toBe(true);
  await idle(chat.id);
}
/** The next day at the same hour, less the quiet time each test lets pass itself. */
async function nextDay(): Promise<void> {
  answerWith(NOTHING);
  await server.pass(24 * 60 * MINUTE - QUIET);
}
/** Quiet passes, then minute by minute: a check under way makes the next one wait. */
async function comesBack(check: () => Promise<boolean>): Promise<void> {
  await server.pass(QUIET);
  await expect.poll(async () => {
    if (await check()) return true;
    await server.pass(MINUTE);
    return false;
  }, { ...WAIT, interval: 2_000 }).toBe(true);
}
const hasCard = (chat: Chat) => async () => (await cardIn(chat.threadId)) !== undefined;
/** The person writes one line, goes quiet, and the bot comes back with work done from it. */
async function suggestionFrom(chat: Chat, said: string, draft: { offer: string; prepared: string; summary: string }) {
  await say(chat, said);
  answerWith(JSON.stringify({ find: { kind: "next-step", reason: draft.summary, quotes: [{ chat: 0, text: said }] }, dated: [] }), draft);
  await comesBack(hasCard(chat));
  return cardIn(chat.threadId);
}
const press = (chat: Chat, card: any, ref: "confirm" | "cancel", sendId?: string, token?: string) =>
  call("POST", `/api/bots/${chat.id}/messages`, { threadId: chat.threadId, ...(sendId ? { sendId } : {}), widgetAction: { messageId: card.id, ref, rev: card.widget.rev } }, token);
const saved = () => readFileSync(join(server.dataDir, "suggestions.json"), "utf8");

const QUOTE = {
  said: "I promised Dana the quote after our call.",
  draft: { offer: "You promised Dana the quote. Here is the email.", prepared: "Hi Dana,\n\nthank you for the call. The quote is attached.\n\nTalk soon", summary: "Quote for Dana after the call" },
};

describe("suggestions on a real server", () => {
  let dana: Chat;
  let guest: string;

  beforeAll(async () => {
    answerWith(NOTHING);
    writeFileSync(gate, "");
    writeFileSync(replies, JSON.stringify({ "Check the shop for late orders": "Priya and Tom are still waiting for their orders.", "Water the kumquat tree": "The kumquat tree is watered." }));
    server = await launchRestartableServer({
      clock: true,
      env: { ...process.env, TZ: MIDDAY_ZONE, FAKE_CLAUDE_TEXT_ROUTES: routes, FAKE_CLAUDE_TEXT_LOG: textLog, FAKE_CLAUDE_TEXT_DUMP: join(scratch, "text-dump.json"), FAKE_CLAUDE_PROMPTS: turnLog, FAKE_CLAUDE_MARKER_REPLIES: replies },
      configure: (config) => {
        config.features = { smartSetupChoices: false };
        config.instances.held = { driver: "claudeAgent", displayName: "Held", config: { cli: FAKE_CLI }, environment: { FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: gate } };
      },
    });
    dana = await newBot("Quotes");
    const { code } = await api("POST", "/api/auth/pairing", { scopes: ["client"], label: "Guest" });
    guest = (await api("POST", "/api/auth/pair", { code, label: "Guest" })).token;
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    await removeTempDir(scratch);
  });

  it("makes no call and no file for a person who never asked, and starts with the setting", async () => {
    await say(dana, QUOTE.said);
    answerWith(JSON.stringify({ find: { kind: "next-step", reason: QUOTE.draft.summary, quotes: [{ chat: 0, text: QUOTE.said }] }, dated: [] }), QUOTE.draft);
    await server.pass(QUIET);
    // Capture is due by now too, so the check has had its turn once it is asked for.
    await expect.poll(() => asked(CAPTURE).length, WAIT).toBeGreaterThan(0);
    await server.pass(2 * MINUTE);
    expect(asked(LOOK)).toEqual([]);
    expect(existsSync(join(server.dataDir, "suggestions.json"))).toBe(false);

    await server.stop();
    const file = join(server.dataDir, "config.json");
    const config = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...config, features: { ...config.features, suggestions: "more" } }));
    await server.start();
    await comesBack(hasCard(dana));
  }, 120_000);

  it("one card arrives in the chat it came from, with a notification that opens it", async () => {
    const rows = await messages(dana.threadId);
    expect(rows.filter((message) => message.botSuggestion)).toHaveLength(1);
    const card = await cardIn(dana.threadId);
    expect(card.widget.root).toMatchObject({ confirm: { label: "Continue" }, cancel: { label: "Not useful" } });
    expect(JSON.stringify(card.widget.root)).toContain("thank you for the call. The quote is attached.");
    expect(asked(LOOK)).toHaveLength(1);
    expect(asked(LOOK)[0]).toContain(`Person: ${QUOTE.said}`);
    expect(asked(WRITING)).toHaveLength(1);
    const told = (await api("GET", "/api/notifications")).notifications as any[];
    expect(told.filter((entry) => entry.kind === "suggestion")).toEqual([expect.objectContaining({ botId: dana.id, threadId: dana.threadId })]);
  });

  it("a guest's press is refused, and changes nothing", async () => {
    const card = await cardIn(dana.threadId);
    for (const ref of ["confirm", "cancel"] as const) expect((await press(dana, card, ref, undefined, guest)).status).toBe(403);
    expect(await cardIn(dana.threadId)).toEqual(card);
  });

  it("Not useful is heard with no turn, and the card has no buttons left", async () => {
    const before = turns().length;
    const live = await cardIn(dana.threadId);
    const pressed = await press(dana, live, "cancel");
    expect(pressed).toMatchObject({ status: 202, body: { handled: true } });
    const { root } = (await cardIn(dana.threadId)).widget;
    expect(root.confirm).toBeUndefined();
    expect(root.cancel).toBeUndefined();
    await idle(dana.id);
    expect(turns()).toHaveLength(before);
    expect((await messages(dana.threadId)).at(-1).id).toBe((await cardIn(dana.threadId)).id);
    expect(JSON.parse(saved()).rows).toEqual([expect.objectContaining({ outcome: "declined" })]);
    // The same press again, as after an answer lost on the way.
    expect(await press(dana, live, "cancel")).toMatchObject({ status: 202, body: { handled: true } });
    expect((await press(dana, live, "confirm")).status).toBe(409);
  });

  it("Continue is one turn with the whole prepared text, however often it is pressed", async () => {
    await nextDay();
    const chat = await newBot("Launch");
    const draft = { offer: "The launch post is final, so here is the email to customers.", prepared: "Hello everyone,\n\nthe new version is out today.\nTry it and tell us.\n\nThe team", summary: "Customer email for the launch" };
    const card = await suggestionFrom(chat, "The launch post is final, thank you.", draft);
    const [one, two] = [randomUUID(), randomUUID()];
    const [first, second] = await Promise.all([press(chat, card, "confirm", one), press(chat, card, "confirm", two)]);
    expect([first.status, second.status].sort()).toEqual([202, 409]);
    const accepted = first.status === 202 ? one : two;
    await expect.poll(() => turns().filter((prompt) => prompt.includes("the new version is out today.")).length, WAIT).toBe(1);
    await idle(chat.id);
    expect((await cardIn(chat.threadId)).widget.settled).toMatchObject({ label: "Continue" });

    // The same send again is answered as the first was; another press of the settled card is not taken.
    expect((await press(chat, card, "confirm", accepted)).status).toBe(202);
    expect((await press(chat, card, "confirm", randomUUID())).status).toBe(409);
    await idle(chat.id);
    const given = turns().filter((prompt) => prompt.includes("the new version is out today."));
    expect(given).toHaveLength(1);
    expect(given[0]).toContain(SUGGESTION_RECORDS_SOURCE);
    expect(given[0]).toContain("The person wants to go on with this suggestion.");
    for (const line of [draft.offer, ...draft.prepared.split("\n").filter(Boolean)]) expect(given[0]).toContain(line);
    expect((await messages(chat.threadId)).filter((message) => message.role === "user" && message.replyToId === card.id)).toHaveLength(1);
  }, 120_000);

  it("a typed answer carries the card to the bot, and memory never takes the card for the person's words", async () => {
    await nextDay();
    const chat = await newBot("Menu");
    await suggestionFrom(chat, "The autumn menu is decided at last.", { offer: "The menu is decided. Here is the sign for the door.", prepared: "Pumpkin soup is back.\nCome in and warm up.", summary: "Door sign for the autumn menu" });
    await say(chat, "Make the sign a little shorter, please.");
    const given = turns().filter((prompt) => prompt.includes("Make the sign a little shorter"));
    expect(given).toHaveLength(1);
    expect(given[0]).toContain("Pumpkin soup is back.");
    expect(given[0]).toContain("Come in and warm up.");
    await server.pass(QUIET);
    await expect.poll(() => asked(CAPTURE).filter((prompt) => prompt.includes("Make the sign a little shorter")).length, WAIT).toBeGreaterThan(0);
    for (const prompt of asked(CAPTURE)) expect(prompt).not.toContain("Pumpkin soup is back.");
  }, 120_000);

  it("a refused Continue leaves the card live, and a queued one that is cancelled is live again", async () => {
    await nextDay();
    const chat = await newBot("Garden", "held");
    const card = await suggestionFrom(chat, "The beds in the garden are dug over.", { offer: "The beds are ready. Here is the planting list.", prepared: "Garlic first, then the broad beans.", summary: "Planting list for the garden beds" });

    await api("POST", "/api/paused", { kind: "bot", id: chat.id, paused: true });
    expect((await press(chat, card, "confirm", randomUUID())).status).toBe(409);
    expect((await cardIn(chat.threadId)).widget.settled).toBeUndefined();
    await api("POST", "/api/paused", { kind: "bot", id: chat.id, paused: false });

    await removeTempDir(gate);
    await api("POST", `/api/bots/${chat.id}/messages`, { threadId: chat.threadId, text: "Wait for me here." }, 202);
    await expect.poll(async () => (await api("GET", "/api/bots")).bots.find((bot: any) => bot.id === chat.id).busy, WAIT).toBe(true);
    const queued = await press(chat, card, "confirm", randomUUID());
    expect(queued).toMatchObject({ status: 202, body: { queueId: expect.any(String) } });
    expect((await cardIn(chat.threadId)).widget.settled).toBeDefined();
    await api("DELETE", `/api/bots/${chat.id}/queue/${queued.body.queueId}`, { threadId: chat.threadId });
    expect((await cardIn(chat.threadId)).widget.settled).toBeUndefined();
    writeFileSync(gate, "");
    await idle(chat.id);
    expect((await messages(chat.threadId)).filter((message) => message.replyToId === card.id)).toEqual([]);
  }, 120_000);

  it("a routine's result is read as the person was shown it, a guest's line never, and one account never sees another's chats", async () => {
    await nextDay();
    const shop = await newBot("Shop");
    const other = await newBot("Elsewhere", "held");
    await say(shop, "The tangerine code opens the back door.", guest);
    await say(shop, "Keep an eye on the parcels for me.");
    await say(other, "My sister visits on Sunday with the children.");
    const { routine } = await api("POST", "/api/routines", { name: "Late orders", prompt: "Check the shop for late orders", botId: shop.id, enabled: true,
      schedule: { type: "interval", everyMinutes: 60 * 24, anchorAt: Date.now() + 20 * 24 * 60 * MINUTE } }, 201);
    await api("POST", `/api/routines/${routine.id}/run`, undefined, 201);
    await expect.poll(async () => (await messages(shop.threadId)).some((message) => message.automation && message.text.includes("Priya and Tom")), WAIT).toBe(true);
    await idle(shop.id);

    const before = asked(LOOK).length;
    const newLook = (words: string) => asked(LOOK).slice(before).find((prompt) => prompt.includes(words));
    // One look reads one account, so there are two, each after a quiet time of its own.
    await comesBack(async () => Boolean(newLook("Keep an eye on the parcels") ?? newLook("My sister visits")));
    await comesBack(async () => Boolean(newLook("Keep an eye on the parcels") && newLook("My sister visits")));
    const mine = newLook("Keep an eye on the parcels for me.")!;
    expect(mine).toContain("Routine result: Priya and Tom are still waiting for their orders.");
    expect(mine).not.toContain("Check the shop for late orders");
    expect(mine).not.toContain("kumquat");
    expect(mine).not.toContain("My sister visits");
    const others = newLook("My sister visits on Sunday with the children.")!;
    expect(others).not.toContain("parcels");
    expect(others).not.toContain("Priya");
    for (const prompt of [...asked(LOOK), ...asked(WRITING)]) expect(prompt).not.toMatch(/tangerine|kumquat/);
  }, 120_000);

  it("a guest's typed line, edit, title, routine and note reach neither the look nor the writing", async () => {
    await nextDay();
    const bot = await newBot("Bakery");
    const line = "The bakery window needs a new sign.";
    await say(bot, "The tangerine code opens the back door.", guest);
    const theirs = (await messages(bot.threadId)).findLast((message) => message.role === "user");
    expect((await call("POST", `/api/bots/${bot.id}/messages/${theirs.id}/edit`, { threadId: bot.threadId, text: "The clementine code opens the side door." }, guest)).status).toBe(202);
    await idle(bot.id);
    expect((await call("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { title: "The pomelo code" }, guest)).status).toBe(200);
    // What the bot keeps when a guest asks it to remember something in this chat.
    const notes = join(server.dataDir, "workspaces", bot.id, "memory", "threads");
    mkdirSync(notes, { recursive: true });
    writeFileSync(join(notes, `${bot.threadId}.md`), "- 2026-12-01: The yuzu code opens the cellar\n");
    const made = await call("POST", "/api/routines", { name: "Tree", prompt: "Water the kumquat tree", botId: bot.id, enabled: true, resultsThreadId: bot.threadId,
      schedule: { type: "interval", everyMinutes: 60 * 24, anchorAt: Date.now() + 20 * 24 * 60 * MINUTE } }, guest);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect((await call("POST", `/api/routines/${made.body.routine.id}/run`, undefined, guest)).status).toBe(201);
    await expect.poll(async () => (await messages(bot.threadId)).some((message) => message.automation && message.text.includes("kumquat")), WAIT).toBe(true);
    await idle(bot.id);

    await suggestionFrom(bot, line, { offer: "The window needs a sign. Here is one.", prepared: "Fresh bread every morning.", summary: "Sign for the bakery window" });
    expect(asked(LOOK).some((prompt) => prompt.includes(line))).toBe(true);
    expect(asked(WRITING).some((prompt) => prompt.includes(line))).toBe(true);
    for (const prompt of [...asked(LOOK), ...asked(WRITING)]) expect(prompt).not.toMatch(/tangerine|clementine|pomelo|yuzu|kumquat/);
  }, 120_000);

  it("a guest's line the owner sends again stays the guest's for memory and suggestions, and one the owner edits is the owner's", async () => {
    await nextDay();
    const theirs = "The damson code opens the garden shed behind the house.";
    const bot = await newBot("Garden");
    const lineOf = async (text: string) => (await messages(bot.threadId)).findLast((message) => message.role === "user" && message.text === text);
    const resend = async (id: string, text: string) => {
      const sent = await call("POST", `/api/bots/${bot.id}/messages/${id}/edit`, { threadId: bot.threadId, text });
      expect(sent.status, JSON.stringify(sent.body)).toBe(202);
      expect(JSON.stringify(sent.body)).not.toContain("wordsFrom");
      await expect.poll(async () => (await messages(bot.threadId)).some((message) => message.role === "bot" && message.kind === "text" && message.at >= sent.body.message.at), WAIT).toBe(true);
      await idle(bot.id);
      return sent.body.message.id as string;
    };
    const captured = (words: string) => asked(CAPTURE).filter((prompt) => prompt.includes(words)).length;
    /** Background calls are given up on the server's clock, so no more time passes until memory has the line. */
    const noted = async (words: string) => {
      await server.pass(3 * MINUTE);
      await expect.poll(() => captured(words), WAIT).toBe(1);
    };
    await say(bot, theirs, guest);
    await server.pass(QUIET);
    // As before: the guest's own turn is noted as the guest's.
    await expect.poll(() => captured("damson"), WAIT).toBe(1);

    const again = await resend((await lineOf(theirs)).id, theirs);
    await resend(again, theirs);
    const line = "The garden needs a new fence before the winter storms.";
    await say(bot, line);
    answerWith(JSON.stringify({ find: { kind: "next-step", reason: "List for the garden fence", quotes: [{ chat: 0, text: line }] }, dated: [] }),
      { offer: "The fence is still open. Here is a list.", prepared: "Posts, boards, screws.", summary: "List for the garden fence" });
    // The last look was a day ago, so this one does not wait for the quiet.
    await noted(line);
    await expect.poll(hasCard(bot), WAIT).toBe(true);
    expect(captured("damson")).toBe(1);
    expect(asked(LOOK).some((prompt) => prompt.includes(line))).toBe(true);
    for (const prompt of [...asked(LOOK), ...asked(WRITING)]) expect(prompt).not.toContain("damson");

    const edited = "The quince tree needs a stake before the winter storms.";
    await resend((await lineOf(theirs)).id, edited);
    await noted(edited);
    await nextDay();
    await expect.poll(async () => {
      if (asked(LOOK).some((prompt) => prompt.includes(edited))) return true;
      await server.pass(MINUTE);
      return false;
    }, { ...WAIT, interval: 2_000 }).toBe(true);
  }, 180_000);

  it("a deleted chat and a deleted bot are gone from the saved suggestions", async () => {
    await nextDay();
    const bot = await newBot("Letters");
    const { task } = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "The landlord" }, 201);
    const chat = { id: bot.id, threadId: task.threadId };
    await suggestionFrom(chat, "The landlord still owes us an answer about the roof.", { offer: "The roof is still open. Here is a letter to the landlord.", prepared: "Dear landlord,\nplease tell us when the roof is repaired.", summary: "Letter to the landlord about the roof" });
    expect(saved()).toContain(chat.threadId);
    await api("DELETE", `/api/bots/${bot.id}/tasks/${chat.threadId}`);
    expect(saved()).not.toContain(chat.threadId);
    expect(saved()).toContain(dana.id);
    await api("DELETE", `/api/bots/${dana.id}`);
    expect(saved()).not.toContain(dana.id);
  }, 120_000);

  it("the server's log holds nothing of a look, a draft or a card", () => {
    const log = readFileSync(server.logPath, "utf8");
    for (const words of ["Here is", "thank you for the call", "Pumpkin", "Garlic", "Dear landlord", "Customer email", LOOK, WRITING]) expect(log).not.toContain(words);
  });
});
