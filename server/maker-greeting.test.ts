import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { makerGreeting } from "./initial-greeting.ts";
import { createMakerGreeting } from "./maker-greeting.ts";
import type { RequestAuth } from "./request-auth.ts";
import { Store, type BotRecord } from "./store.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });
const session = (email: string) => ({ kind: "session", scopes: ["client"], session: { id: `s-${email}`, email } }) as unknown as RequestAuth;
const BOB = "bob@acme.test", CARA = "cara@acme.test";

function setup({ on = true, tools = true, profile = {} as Partial<BotRecord> } = {}) {
  const store = new Store(selection, undefined, undefined, "en");
  const bot = store.createBot({ name: "Inbox zero", createdBy: BOB, ...profile });
  store.patchBot(bot.id, { access: { everyone: "none", people: {} } });
  const owners = new Map<string, string>();
  const greeting = createMakerGreeting({
    store, on: () => on, canSetUp: () => tools, language: () => "en",
    privateTo: (threadId) => owners.get(threadId) ?? null,
    person: (auth) => (auth.kind === "session" ? auth.session.email : undefined),
  });
  const open = (email: string) => {
    const { threadId } = store.createTask(bot.id, undefined, false)!;
    owners.set(threadId, email);
    greeting.greet(session(email), bot.id, threadId);
    return threadId;
  };
  const texts = (threadId: string) => store.messagesFor(threadId).map((message) => message.text);
  const say = (threadId: string, text: string, by = BOB) => store.appendMessage(threadId, { role: "user", kind: "text", text, sender: { id: by, name: by } });
  const prompt = (threadId: string, text: string, by = BOB) => greeting.prompt(bot.id, threadId, say(threadId, text, by));
  return { store, bot, greeting, open, texts, say, prompt, owners, mark: (threadId: string) => store.taskByThread(bot.id, threadId)?.setupRequest };
}

beforeEach(() => { rmSync(DATA_DIR, { recursive: true, force: true }); });

describe("a new team bot's greeting to its maker", () => {
  it("opens the maker's first conversation as an ordinary line, once", () => {
    const s = setup();
    const first = s.open(BOB);
    expect(s.texts(first)).toEqual([makerGreeting("Inbox zero", false, "en")]);
    expect(s.store.messagesFor(first)[0]).not.toHaveProperty("setupOffer");
    expect(s.mark(first)).toEqual({ at: expect.any(Number), by: BOB, greeted: true });
    expect(s.texts(s.open(BOB))).toEqual([]);
  });

  it("says nothing to anyone else, nor in a chat others read", () => {
    const s = setup();
    expect(s.texts(s.open(CARA))).toEqual([]);
    const shared = s.store.createTask(s.bot.id, undefined, false)!.threadId;
    s.greeting.greet(session(BOB), s.bot.id, shared);
    expect(s.texts(shared)).toEqual([]);
    s.greeting.greet({ kind: "loopback", scopes: ["admin"] } as RequestAuth, s.bot.id, shared);
    expect(s.texts(shared)).toEqual([]);
  });

  it("says nothing for a bot that has a job, off the team layout, or on an AI that could not act on the answer", () => {
    for (const options of [{ profile: { title: "Sorts my mail" } }, { profile: { description: "Sorts mail" } }, { profile: { soul: "Sort mail." } }, { on: false }, { tools: false }]) {
      const s = setup(options);
      expect(s.texts(s.open(BOB)), JSON.stringify(options)).toEqual([]);
    }
  });

  it("speaks for the team once the bot is shared or filed, and follows its name, until someone writes", () => {
    const s = setup();
    const chat = s.open(BOB);
    s.store.patchBot(s.bot.id, { access: { everyone: "chat", people: {} } });
    expect(s.texts(chat)).toEqual([makerGreeting("Inbox zero", true, "en")]);
    s.store.patchBot(s.bot.id, { access: { everyone: "none", people: {} }, name: "Mail" });
    expect(s.texts(chat)).toEqual([makerGreeting("Mail", false, "en")]);
    s.say(chat, "hi");
    s.store.patchBot(s.bot.id, { access: { everyone: "chat", people: {} } });
    expect(s.texts(chat)[0]).toBe(makerGreeting("Mail", false, "en"));
  });
});

describe("the maker's answer", () => {
  it("asks the bot to give itself the job, for as long as it has none", () => {
    const s = setup();
    const chat = s.open(BOB);
    expect(s.prompt(chat, "hi")).toContain("propose_profile");
    expect(s.prompt(chat, "sort my inbox every morning")).toContain("propose_profile");
    s.store.patchBot(s.bot.id, { description: "Sorts Bob's inbox" });
    expect(s.prompt(chat, "and my calendar")).toBe("");
    s.store.patchBot(s.bot.id, { description: "" });
    expect(s.prompt(chat, "no, my calendar")).toContain("propose_profile");
  });

  it("leaves a command, another person's line and any other conversation as they are", () => {
    const s = setup();
    const chat = s.open(BOB);
    expect(s.prompt(chat, "/setup sort my inbox")).toBe("");
    expect(s.prompt(chat, "sort my inbox", CARA)).toBe("");
    expect(s.prompt(s.open(BOB), "sort my inbox")).toBe("");
  });

  it("is told whether the bot is one person's or the team's as of now", () => {
    const s = setup();
    const chat = s.open(BOB);
    expect(s.prompt(chat, "sort my inbox")).not.toContain("the team's bot");
    s.store.patchBot(s.bot.id, { access: { everyone: "none", people: { [CARA]: "chat" } } });
    expect(s.prompt(chat, "sort our inbox")).toContain("the team's bot");
  });
});
