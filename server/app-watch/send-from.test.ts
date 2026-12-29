import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { EmailDraftCardData } from "../../shared/email-draft.ts";
import type { ConnectorCall } from "../../shared/outbound.ts";
import { widgetActions } from "../../shared/widget.ts";
import { prepareWidgetPress } from "../chat-widgets.ts";
import { Store, type BotRecord, type Message } from "../store.ts";
import { createSendFrom, type SendFromDeps } from "./send-from.ts";
import { GUEST, OWNER } from "./testing/world.ts";

const email = (account?: string, to = "dana@x.com", slug = "GMAIL_SEND_EMAIL"): ConnectorCall => ({ slug, arguments: { recipient_email: to, subject: "Offer", body: "Hi" }, ...(account ? { account } : {}) });

describe("the question in a chat", () => {
  let store: Store, bot: BotRecord, thread: string, clock: number;
  const ACTIVE = (id: string, alias: string) => ({ id, alias, status: "ACTIVE" });
  beforeEach(() => {
    clock = Date.parse("2026-12-28T10:00:00Z");
    vi.useFakeTimers({ toFake: ["Date"], now: clock });
    store = new Store(() => ({ instanceId: "claude", model: "m" }));
    bot = store.createBot({ name: "Scout" });
    thread = store.createTask(bot.id, "Offer")!.threadId;
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  function setup() {
    const w = {
      services: { gmail: { accounts: [ACTIVE("ca_work", "Work"), ACTIVE("ca_home", "Home")] } } as Record<string, { accounts: { id: string; alias?: string; status: string }[] }> | undefined,
      fresh: undefined as undefined | (() => Promise<{ services: Record<string, { accounts: { id: string; alias?: string; status: string }[] }> }>),
      reads: 0, naming: 0, read: true, may: (_account: string, _tool: string) => true, own: true, turn: 0,
      names: { ca_work: "me@work.com", ca_home: "me@home.com" } as Record<string, string>,
      pressLine: undefined as Message | undefined,
      /** The bot's calls in the turn that press began. */
      goesOn: (...calls: ConnectorCall[]) => w.sends(thread, w.pressLine!.id, calls, `turn-${++w.turn}`),
      from: undefined as unknown as ReturnType<typeof createSendFrom>,
      say(text: string, threadId = thread, typedAt?: number): Message { clock += 1_000; vi.setSystemTime(clock); return store.appendMessage(threadId, { role: "user", kind: "text", text, ...(typedAt ? { typedAt } : {}) }); },
      /** What the draft card's own move answers, and what it was asked. */
      stays: undefined as string | undefined, moves: [] as { draftId: string; account: string }[],
      sends: (threadId: string, messageId: string, calls: ConnectorCall[], turn: string, last?: true) => w.from.refusal({ botId: bot.id, threadId, calls, request: { kind: "person", messageId }, turn, active: () => true, last }),
      /** One turn the person began with these words; each call is one of the bot's in it. */
      begins(text: string, threadId = thread, typedAt?: number) {
        const messageId = w.say(text, threadId, typedAt).id, turn = `turn-${++w.turn}`;
        return (...calls: ConnectorCall[]) => w.sends(threadId, messageId, calls, turn);
      },
      cards: (threadId = thread) => store.messagesFor(threadId).filter((message) => message.kind === "widget"),
      buttons: (card: Message) => widgetActions(card.widget!.root),
      press(card: Message, label: string, auth = OWNER, threadId = thread) {
        const button = w.buttons(card).find((one) => one.label === label)!;
        const press = prepareWidgetPress(store, threadId, { messageId: card.id, ref: button.ref, rev: card.widget!.rev }, "send-1");
        if (!press.ok) return press.status;
        const told = w.from.serverPress(bot, threadId, press.messageId, press.action, auth) ?? w.from.pressRecords(bot, press.action);
        clock += 1_000; vi.setSystemTime(clock);
        w.pressLine = store.appendMessage(threadId, { role: "user", kind: "text", text: label, replyToId: card.id });
        return told;
      },
      choice: (threadId = thread) => store.taskByThread(bot.id, threadId)?.sendFrom?.accountId,
    };
    const deps: SendFromDeps = {
      store, held: () => w.services, connected: async () => { w.reads += 1; if (!w.fresh) throw new Error("down"); return w.fresh(); },
      mayUse: (_bot, _app, account, tools) => tools.every((tool) => w.may(account, tool)), ownChat: () => w.own, isOwners: (message) => message.role === "user" && !message.peerAsk, language: () => undefined,
      named: async (_bot, all) => { w.naming += 1; return all.map(({ app, accountId, name }) => ({ app, accountId, name: w.names[accountId] ?? name ?? app })); },
      knownNames: (all) => all.map(({ app, accountId, name }) => ({ app, accountId, name: (w.read && w.names[accountId]) || (name ?? app) })),
      move: async (botId, threadId, draftId, account) => {
        w.moves.push({ draftId, account });
        const message = store.messagesFor(threadId).find((one) => one.emailDraft?.draftId === draftId && one.emailDraft.botId === botId);
        if (w.stays || !message) return w.stays ?? "This draft can only go from there.";
        store.patchMessage(threadId, message.id, { emailDraft: { ...message.emailDraft!, draftId: `${draftId}-moved`, account, from: { account, name: w.names[account]!, others: [] }, moved: [draftId] } });
        return null;
      },
    };
    w.from = createSendFrom(deps);
    return w;
  }

  it("does nothing at all with one account, or when Access leaves the bot one", async () => {
    const w = setup();
    w.may = (account) => account === "ca_work";
    expect(await w.begins("Write to Dana")(email("ca_work"))).toBeNull();
    w.may = () => true;
    w.services = { gmail: { accounts: [ACTIVE("ca_work", "Work"), { id: "ca_old", status: "EXPIRED" }] } };
    expect(await w.begins("Write to Eve")(email())).toBeNull();
    expect([w.reads, w.naming, w.cards(), w.choice()]).toEqual([0, 0, [], undefined]);
  });

  it("holds the email and shows one card with a button per address; more tries in that turn show no second one", async () => {
    const w = setup(), bots = w.begins("Write to Dana");
    const said = await bots(email("ca_work"), email("ca_work", "eve@x.com"));
    expect(said).toContain("not sent");
    expect(said).toContain("me@work.com");
    expect(w.cards()).toHaveLength(1);
    expect(w.cards()[0]).toMatchObject({ serverCard: true, role: "bot" });
    expect(w.buttons(w.cards()[0]!).map((one) => one.label)).toEqual(["me@work.com", "me@home.com"]);
    const again = await Promise.all([bots(email("ca_home")), bots(email("ca_work"))]);
    expect(again.every((one) => one!.includes("Stop"))).toBe(true);
    expect(w.cards()).toHaveLength(1);
  });

  it("counts Gmail and Outlook accounts together, and holds one new email in a batch of other calls", async () => {
    const w = setup();
    w.services = { gmail: { accounts: [ACTIVE("ca_work", "Work")] }, outlook: { accounts: [ACTIVE("ca_office", "Office")] } };
    expect(await w.begins("Write to Dana")(email("ca_office", "dana@x.com", "OUTLOOK_SEND_EMAIL"))).toContain("not sent");
    expect(w.buttons(w.cards()[0]!).map((one) => one.label)).toEqual(["me@work.com", "Office"]);
    expect(await w.begins("Read, then write to Dana")({ slug: "GMAIL_FETCH_EMAILS" }, email())).toContain("not sent");
  });

  it("lets an answer go, and everything that sends no new email", async () => {
    const w = setup();
    for (const slug of ["GMAIL_REPLY_TO_THREAD", "OUTLOOK_REPLY_EMAIL", "GMAIL_CREATE_EMAIL_DRAFT", "GMAIL_FETCH_EMAILS", "SLACK_SEND_MESSAGE"]) expect(await w.begins("Go")({ slug, arguments: {}, account: "ca_work" }), slug).toBeNull();
    expect(w.cards()).toEqual([]);
  });

  // No list of words tells these apart in every language: a wrong yes sends from the wrong address, a wrong no costs a press.
  it.each([
    "Send it from work to my home email", "I can't use my work email for this", "Use me@home.com instead of me@work.com", "Use my work email from now on",
    "Send Dana the offer from me@work.com.", "from the Work account please", "Don't send it from me@work.com", "Nimm bloß nicht mein Work-Konto", "N'utilise surtout pas le compte Work",
    "No uses la cuenta Work", "Work のメールは使わないで", "Work 이메일은 쓰지 마", "me@work.com?",
  ])("asks whatever a sentence says: %s", async (words) => {
    for (const account of ["ca_work", "ca_home"]) {
      const w = setup(), chat = store.createTask(bot.id, "One")!.threadId;
      expect(await w.begins(words, chat)(email(account)), account).toContain("not sent");
      expect([w.cards(chat).length, w.choice(chat)], account).toEqual([1, undefined]);
    }
  });

  it.each([["the address", "me@home.com"], ["it in capitals and with a full stop", " ME@Home.com. "], ["the account's name", "home"], ["it with an exclamation mark", "Home!"]])("takes %s as the answer to the open question when it is the whole message", async (_what, words) => {
    const w = setup();
    await w.begins("Write to Dana")(email("ca_work"));
    expect(await w.begins(words)(email("ca_home"))).toBeNull();
    expect([w.choice(), w.cards().map((card) => w.buttons(card).length)]).toEqual(["ca_home", [0]]);
    expect(JSON.stringify(w.cards()[0]!.widget!.root)).toContain("I send from me@home.com in this chat.");
  });

  it("takes no answer without an open question, to something else, from another card's button, or for an account that was not offered", async () => {
    const w = setup();
    const bots = w.begins("me@home.com");
    expect(await bots(email("ca_home")), "no question").toContain("not sent");
    expect(await bots(email("ca_home")), "said before the question").toContain("not sent");
    const reply = (replyToId: string) => store.appendMessage(thread, { role: "user", kind: "text", text: "Home", replyToId }).id;
    const other = store.appendMessage(thread, { role: "bot", kind: "text", text: "Which phone, home or office?" });
    expect(await w.sends(thread, reply(other.id), [email("ca_home")], "a"), "to something else").toContain("not sent");
    expect(await w.sends(thread, reply(w.cards().at(-1)!.id), [email("ca_home")], "b"), "to the question").toBeNull();
    const chat = store.createTask(bot.id, "Two")!.threadId;
    await w.begins("Write to Dana", chat)(email("ca_work"));
    w.services!.outlook = { accounts: [ACTIVE("ca_office", "Office")] };
    expect(await w.begins("Office", chat)(email("ca_office", "dana@x.com", "OUTLOOK_SEND_EMAIL")), "not offered").toContain("not sent");
  });

  it("takes no answer that was typed before the question was there", async () => {
    const w = setup(), typed = w.say("Write to Dana").at + 1;
    await w.begins("Go on")(email("ca_work"));
    expect(await w.begins("Home", thread, typed)(email("ca_home"))).toContain("not sent");
    expect(w.choice()).toBeUndefined();
    expect(await w.begins("Home", thread, w.cards().at(-1)!.at + 1)(email("ca_home"))).toBeNull();
  });

  it("holds an email whose sender is another of their addresses than the account it goes out from", async () => {
    const as = (account: string, from_email: string): ConnectorCall => { const call = email(account); return { ...call, arguments: { ...(call.arguments as object), from_email } }; };
    const w = setup();
    w.from.chosen(bot.id, thread, { account: "ca_work", name: "me@work.com" });
    expect(await w.begins("Write to Dana")(as("ca_work", "Me <ME@home.com>"))).toContain("from_email");
    expect(w.cards()).toHaveLength(1);
    w.press(w.cards()[0]!, "me@home.com");
    expect(await w.goesOn(as("ca_work", "me@home.com")), "the address they chose").toBeNull();
    expect(await w.goesOn(as("ca_home", "me@home.com"))).toBeNull();
    expect(await w.goesOn(as("ca_home", "team@home.com")), "none of the accounts").toBeNull();
    const { account: _none, ...unnamed } = as("ca_home", "me@home.com");
    expect(await w.begins("Write to Finn")(unnamed), "it still has to name the account").toContain("name that account");
    w.may = (account) => account === "ca_work";
    expect(await w.begins("Write to Eve")(as("ca_work", "me@home.com")), "one account").toBeNull();
  });

  it.each(["Home?", "Home please", "not home", "me@home.com or me@work.com"])("asks again when the answer to the open question says more than an address: %s", async (words) => {
    const w = setup();
    await w.begins("Write to Dana")(email("ca_work"));
    expect(await w.begins(words)(email("ca_home"))).toContain("not sent");
    expect([w.choice(), w.cards().map((card) => w.buttons(card).length)]).toEqual([undefined, [0, 2]]);
  });

  it("takes no name that two accounts share", async () => {
    const w = setup();
    w.services = { gmail: { accounts: [ACTIVE("ca_work", "Mail"), ACTIVE("ca_home", "Mail")] } };
    await w.begins("Write to Dana")(email("ca_work"));
    expect(await w.begins("Mail")(email("ca_work"))).toContain("not sent");
    expect(w.choice()).toBeUndefined();
  });

  it("shows one card also when two calls are refused at once", async () => {
    const w = setup(), bots = w.begins("Write to Dana and Eve");
    await Promise.all([bots(email("ca_work")), bots(email("ca_work", "eve@x.com"))]);
    expect(w.cards()).toHaveLength(1);
  });

  it("shows no card once the turn was stopped, and still sends nothing", async () => {
    const w = setup(), messageId = w.say("Write to Dana").id;
    expect(await w.from.refusal({ botId: bot.id, threadId: thread, calls: [email("ca_work")], request: { kind: "person", messageId }, turn: "t", active: () => false })).toContain("not sent");
    expect(w.cards()).toEqual([]);
  });

  it("goes on from the pressed address for the rest of that chat; another chat asks again", async () => {
    const w = setup(), other = store.createTask(bot.id, "Other")!.threadId;
    await w.begins("Write to Dana")(email("ca_work"));
    const told = w.press(w.cards()[0]!, "me@home.com");
    expect(told).toContain('"ca_home"');
    expect(told).toContain("once");
    expect(w.choice()).toBe("ca_home");
    expect(w.buttons(w.cards()[0]!)).toEqual([]);
    expect(JSON.stringify(w.cards()[0]!.widget!.root)).toContain("I send from me@home.com in this chat.");
    expect(await w.goesOn(email("ca_home"))).toBeNull();
    expect(await w.begins("Now Eve")(email("ca_home", "eve@x.com"))).toBeNull();
    expect(await w.begins("Write to Dana", other)(email("ca_home"))).toContain("not sent");
    expect([w.cards().length, w.cards(other).length, w.choice(other)]).toEqual([1, 1, undefined]);
  });

  it("is chosen once: a second press on the same card does nothing", async () => {
    const w = setup();
    await w.begins("Write to Dana")(email("ca_work"));
    const card = structuredClone(w.cards()[0]!);
    w.press(card, "me@home.com");
    expect(w.press(card, "me@work.com")).toBe(409);
    expect(w.choice()).toBe("ca_home");
  });

  it("is chosen only by the owner or an admin, and only on the server's own card", async () => {
    const w = setup();
    await w.begins("Write to Dana")(email("ca_work"));
    expect(w.press(w.cards()[0]!, "me@home.com", GUEST)).toBe("refused");
    const { root } = w.cards()[0]!.widget!;
    const fake = store.appendMessage(thread, { role: "bot", kind: "widget", text: "x", widget: { v: 1, root } });
    expect(w.press(fake, "me@home.com")).toBeNull();
    expect(w.choice()).toBeUndefined();
  });

  it("offers what is left when the pressed account can no longer be used", async () => {
    const w = setup();
    w.services!.outlook = { accounts: [ACTIVE("ca_office", "Office")] };
    await w.begins("Write to Dana")(email("ca_work"));
    w.services = { gmail: { accounts: [ACTIVE("ca_work", "Work")] }, outlook: w.services!.outlook! };
    expect(w.press(w.cards()[0]!, "me@home.com")).toBe("handled");
    expect([w.choice(), w.buttons(w.cards()[0]!).map((one) => one.label)]).toEqual([undefined, ["me@work.com", "Office"]]);
    expect(JSON.stringify(w.cards()[0]!.widget!.root)).toContain("I can't send from me@home.com any more.");
  });

  it("asks anew, on one open card, when the person wrote something else instead of pressing", async () => {
    const w = setup();
    await w.begins("Write to Dana")(email("ca_work"));
    expect(await w.begins("Make it shorter")(email("ca_work"))).toContain("card");
    expect(w.cards().map((card) => w.buttons(card).length)).toEqual([0, 2]);
  });

  it("closes the open question once the choice was made on a draft card, so a late press cannot send the email again", async () => {
    const w = setup();
    await w.begins("Write to Dana")(email("ca_work"));
    w.from.chosen(bot.id, thread, { account: "ca_work", name: "me@work.com" });
    expect(w.cards().map((card) => w.buttons(card).length)).toEqual([0]);
    expect(JSON.stringify(w.cards()[0]!.widget!.root)).toContain("I send from me@work.com in this chat.");
  });

  /** This chat sends from Home. */
  async function fromHome(): Promise<ReturnType<typeof setup>> {
    const w = setup();
    await w.begins("Write to Dana")(email("ca_work"));
    w.press(w.cards()[0]!, "me@home.com");
    expect(await w.goesOn(email("ca_home"))).toBeNull();
    return w;
  }

  it("asks again when the bot uses another account than the chosen one, and says which address the chat uses now", async () => {
    const w = await fromHome(), bots = w.begins("Use me@work.com from now on. Write to Eve");
    const said = await bots(email("ca_work", "eve@x.com"));
    expect(said).toContain("not sent");
    expect(said).toContain('me@home.com (account "ca_home")');
    expect(w.cards().map((card) => w.buttons(card).map((one) => one.label))).toEqual([[], ["me@work.com", "me@home.com"]]);
    expect(JSON.stringify(w.cards()[1]!.widget!.root)).toContain("I send from me@home.com in this chat.");
    expect(await bots(email("ca_work", "eve@x.com"))).toContain("not sent");
    expect(await bots(email("ca_home", "eve@x.com")), "not from the old one either while the question is open").toContain("not sent");
    expect(w.cards()).toHaveLength(2);
    w.press(w.cards()[1]!, "me@work.com");
    expect(await w.goesOn(email("ca_work", "eve@x.com"))).toBeNull();
    expect(w.choice()).toBe("ca_work");
  });

  it("asks again also right after an answer when the bot does not follow it", async () => {
    const w = setup();
    await w.begins("Write to Dana")(email("ca_work"));
    expect(await w.begins("Home")(email("ca_work"))).toContain("not sent");
    expect([w.choice(), w.cards().map((card) => w.buttons(card).length)]).toEqual(["ca_home", [0, 2]]);
  });

  it("only tells the bot to name the account when it named none, and to stop the second time in a turn", async () => {
    const w = await fromHome(), bots = w.begins("Write to Eve");
    const first = await bots(email()), second = await bots(email());
    expect(first).toContain('"ca_home"');
    expect(first).not.toContain("Stop");
    expect(second).toContain("Stop");
    expect(await bots(email("home"))).toBeNull();
    expect(w.cards()).toHaveLength(1);
  });

  it("tells the bot which address the chat sends from, before it calls anything", async () => {
    const w = setup();
    expect(w.from.sendsFrom(bot.id, thread)).toBe("");
    await w.begins("Write to Dana")(email("ca_work"));
    w.press(w.cards()[0]!, "me@home.com");
    expect(w.from.sendsFrom(bot.id, thread)).toContain('me@home.com (account "ca_home")');
    w.own = false;
    expect(w.from.sendsFrom(bot.id, thread)).toBe("");
    w.own = true;
    w.may = (account) => account !== "ca_home";
    expect(w.from.sendsFrom(bot.id, thread)).toBe("");
  });

  it("names every offered address with its account, so that the bot can follow a typed answer", async () => {
    const w = setup();
    const said = await w.begins("Write to Dana")(email("ca_work"));
    expect(said).toContain('me@work.com (account "ca_work")');
    expect(said).toContain('me@home.com (account "ca_home")');
  });

  it("says after the press that everything that was held back is to be sent, each once", async () => {
    const w = setup(), bots = w.begins("Write to Dana and Eve");
    await bots(email("ca_work"));
    await bots(email("ca_work", "eve@x.com"));
    const told = w.press(w.cards()[0]!, "me@home.com");
    expect(told).toContain("everything that was held back");
    expect(told).toContain("each email once");
  });

  it("is kept across a restart, and goes with the chat", async () => {
    const w = setup();
    await w.begins("Write to Dana")(email("ca_work"));
    w.press(w.cards()[0]!, "me@home.com");
    const again = new Store(() => ({ instanceId: "claude", model: "m" }));
    expect(again.taskByThread(bot.id, thread)?.sendFrom).toMatchObject({ app: "gmail", accountId: "ca_home" });
  });

  it("is forgotten with its account, or when the bot may no longer use it: then it asks again", async () => {
    let w = await fromHome();
    w.services!.outlook = { accounts: [ACTIVE("ca_office", "Office")] };
    w.from.forgetAccount("gmail", "ca_work");
    expect(w.choice()).toBe("ca_home");
    w.from.forgetAccount("gmail", "ca_home");
    expect(w.choice()).toBeUndefined();
    expect(await w.begins("Write to Eve")(email("ca_home"))).toContain("card");
    thread = store.createTask(bot.id, "Two")!.threadId;
    w = await fromHome();
    w.from.forgetAccount("gmail");
    expect(w.choice()).toBeUndefined();
    thread = store.createTask(bot.id, "Three")!.threadId;
    w = await fromHome();
    w.services!.outlook = { accounts: [ACTIVE("ca_office", "Office")] };
    w.may = (account) => account !== "ca_home";
    expect(await w.begins("Write to Eve")(email("ca_work"))).toContain("card");
    w.may = () => true;
    expect(w.choice()).toBeUndefined();
  });

  it("changes nothing in turns the person did not begin, and in chats that are not theirs alone", async () => {
    const w = setup(), messageId = w.say("Write to Dana").id, peer = store.appendMessage(thread, { role: "user", kind: "text", text: "Write to Dana", peerAsk: { fromBotId: "b", fromName: "B" } } as never).id;
    const turn = (request: Parameters<typeof w.from.refusal>[0]["request"]) => w.from.refusal({ botId: bot.id, threadId: thread, calls: [email("ca_work")], request, turn: "t", active: () => true });
    for (const kind of ["routine", "webhook", "api", "handoff"] as const) expect(await turn({ kind, messageId }), kind).toBeNull();
    expect(await turn(undefined)).toBeNull();
    expect(await turn({ kind: "person", messageId, stopped: true })).toBeNull();
    expect(await turn({ kind: "person", messageId: peer })).toBeNull();
    expect(await turn({ kind: "person" })).toBeNull();
    w.own = false;
    expect(await turn({ kind: "person", messageId })).toBeNull();
    w.own = true;
    expect(w.cards()).toEqual([]);
    expect(await turn({ kind: "continuation", messageId }), "it goes on after a card was answered").toContain("not sent");
  });

  it("never blocks a send because the accounts are not known, and looks again only for one it does not know", async () => {
    const w = setup(), two = w.services;
    w.services = undefined;
    expect(await w.begins("Write to Dana")(email("ca_work"))).toBeNull();
    expect(w.reads).toBe(0);
    w.services = { gmail: { accounts: [ACTIVE("ca_work", "Work")] } };
    expect(await w.begins("Write to Dana")(email("ca_new"))).toBeNull();
    expect(w.reads).toBe(1);
    w.fresh = async () => ({ services: two! });
    expect(await w.begins("Write to Dana")(email("ca_home"))).toContain("not sent");
  });

  it("asks in words when no card can be shown", async () => {
    const w = setup(), bots = w.begins("Write to Dana");
    vi.spyOn(store, "appendMessage").mockImplementation(() => { throw new Error("disk full"); });
    const said = await bots(email("ca_work"));
    expect(said).toContain("not sent");
    expect(said).toContain("Tell the person");
  });

  describe("a draft", () => {
    const WORK = { account: "ca_work", name: "me@work.com" }, HOME = { account: "ca_home", name: "me@home.com" };
    const card = (more: Partial<EmailDraftCardData> = {}): EmailDraftCardData => ({ app: "gmail", draftId: "d1", botId: bot.id, to: ["dana@x.com"], cc: [], bcc: [], subject: "Offer", body: "Hi", account: "ca_work", from: { ...WORK, others: [HOME] }, ...more });
    const show = (more?: Partial<EmailDraftCardData>, threadId = thread) => store.appendMessage(threadId, { role: "bot", kind: "text", text: "Draft", serverCard: true, emailDraft: card(more) });
    const create = (args: object = {}, account: string | undefined = "ca_work"): ConnectorCall => ({ slug: "GMAIL_CREATE_EMAIL_DRAFT", arguments: { recipient_email: "dana@x.com", ...args }, ...(account ? { account } : {}) });
    const update = (args: object = {}, account?: string): ConnectorCall => ({ slug: "GMAIL_UPDATE_DRAFT", arguments: { draft_id: "d1", ...args }, ...(account ? { account } : {}) });
    const sendDraft = (draft_id = "d1", account: string | undefined = "ca_work"): ConnectorCall => ({ slug: "GMAIL_SEND_DRAFT", arguments: { draft_id }, ...(account ? { account } : {}) });
    const from = (w: ReturnType<typeof setup>, call: ConnectorCall, inThread?: string) => w.from.draftFrom(bot.id, thread, [call], inThread);

    it("is not held, and says where it goes from and what else it could", async () => {
      const w = setup();
      expect(await w.begins("Draft an email to Dana")(create())).toBeNull();
      expect(from(w, create())).toEqual({ ...WORK, others: [HOME] });
      w.services!.outlook = { accounts: [ACTIVE("ca_office", "Office")] };
      expect(from(w, create())!.others, "a Gmail draft cannot go to Outlook").toHaveLength(1);
      expect(from(w, update({ draft_id: "elsewhere" }, "ca_work")), "nobody knows whether it is an answer").toEqual(WORK);
    });

    it("is an answer in a thread that was there before it, and stays one", () => {
      const w = setup();
      expect(from(w, create({ thread_id: "t1" }), "t1")).toEqual({ ...WORK, reply: true });
      show({ from: { ...WORK, reply: true }, threadId: "t1" });
      expect(from(w, update({ subject: "New" }))).toEqual({ ...WORK, reply: true });
      expect(from(w, update({ subject: "New" }), "t1")).toEqual({ ...WORK, reply: true });
      expect(from(w, update({ thread_id: "t1" }), "t1")).toEqual({ ...WORK, reply: true });
      expect(from(w, update({ thread_id: "t2" }), "t2"), "in another email's thread").toEqual({ ...WORK, reply: true });
    });

    it("is no answer when Gmail put it in another thread than the one asked for, or does not say", () => {
      const w = setup(), fresh = { ...WORK, others: [HOME] };
      expect(from(w, create({ thread_id: "t1" }), "fresh"), "made in the wrong mailbox").toEqual(fresh);
      expect(from(w, create({ thread_id: "t1" })), "nobody knows").toEqual(fresh);
      show({ threadId: "own" });
      expect(from(w, update({ thread_id: "t1" }), "fresh")).toEqual(fresh);
      expect(from(w, update({ thread_id: "t1" }))).toEqual(fresh);
      show({ draftId: "d2", threadId: "t2", from: { ...WORK, reply: true } });
      expect(from(w, update({ draft_id: "d2", thread_id: "t2", subject: "New" }), "fresh"), "an answer that left its thread").toEqual(WORK);
      expect(from(w, update({ draft_id: "d2", thread_id: "t9" })), "or may have").toEqual(WORK);
      expect(from(w, update({ draft_id: "elsewhere", thread_id: "t9" }, "ca_work"), "t9"), "made in another chat").toEqual(WORK);
    });

    it("is no answer in the thread it made itself, or one another new draft made", () => {
      const w = setup();
      show({ threadId: "own" });
      expect(from(w, update({ thread_id: "own" }), "own"), "its own").toEqual({ ...WORK, others: [HOME] });
      expect(from(w, create({ thread_id: "own" }), "own"), "another new draft's").toEqual({ ...WORK, others: [HOME] });
      show({ draftId: "d3", threadId: "t3", from: { ...WORK, reply: true } });
      expect(from(w, create({ thread_id: "t3" }), "t3"), "an answer's").toEqual({ ...WORK, reply: true });
      expect(from(w, update({ thread_id: "t1" }), "t1"), "an email's").toEqual({ ...WORK, reply: true });
      show({ draftId: "d2", threadId: "sent", sentAt: 1 });
      expect(from(w, create({ thread_id: "sent" }), "sent"), "one that went out").toEqual({ ...WORK, reply: true });
    });

    it("says nothing with one account, in others' chats, or while the accounts are not known", () => {
      const w = setup();
      w.own = false;
      expect(from(w, create())).toBeUndefined();
      w.own = true;
      w.may = (account) => account === "ca_work";
      expect(from(w, create())).toBeUndefined();
      w.may = () => true;
      w.services = undefined;
      expect(from(w, create())).toBeUndefined();
    });

    it("says the names that are known, without a wait, and the addresses once they are read", async () => {
      const w = setup();
      w.read = false;
      expect(from(w, create())).toEqual({ account: "ca_work", name: "Work", others: [{ account: "ca_home", name: "Home" }] });
      expect(w.naming).toBe(0);
      show({ from: from(w, create()) });
      show({ draftId: "d2", sentAt: 1, from: from(w, create()) });
      w.from.drafted(bot.id, thread, [create()]);
      await vi.waitFor(() => expect(store.messagesFor(thread)[0]!.emailDraft!.from).toEqual({ ...WORK, others: [HOME] }));
      expect(store.messagesFor(thread)[1]!.emailDraft!.from!.name, "what was sent stays as it was").toBe("Work");
    });

    it("goes out when the person saw its card with the address before their newest words, and only that one", async () => {
      const w = setup();
      show();
      expect(await w.begins("Send it")(sendDraft())).toBeNull();
      expect(w.cards()).toEqual([]);
      expect(await w.begins("Send it")(sendDraft("d9")), "another one").toContain("not sent");
    });

    it("was not seen by a message typed before its card was there, which only ran after it", async () => {
      const w = setup(), typed = w.say("Write to Dana by a draft").at + 500;
      clock += 1_000; vi.setSystemTime(clock);
      const shown = show().at;
      expect(await w.begins("and send it", thread, typed)(sendDraft())).toContain("not sent");
      expect(w.cards()).toHaveLength(1);
      const chat = w.begins("Now send it", thread, shown + 1);
      expect(await chat(sendDraft()), "typed when it was there").toBeNull();
    });

    it.each(["Send it from home", "Send it (HOME)", "send it from me@home.com.", "Not from work, from Home!", "Homeから送って"])("is asked about when the person's newest words name another of their accounts: %s", async (words) => {
      const w = setup();
      show();
      expect(await w.begins(words)(sendDraft())).toContain("not sent");
      expect([w.cards().length, w.choice()], "only a question").toEqual([1, undefined]);
      w.press(w.cards()[0]!, "me@work.com");
      expect(await w.goesOn(sendDraft()), "after the press").toBeNull();
      expect(w.moves).toEqual([]);
    });

    it.each(["Send it to the homeowner", "Send it, both homes are sold", "Send it from me@work.com"])("goes out when no other account is named as a whole word: %s", async (words) => {
      const w = setup();
      show();
      expect(await w.begins(words)(sendDraft())).toBeNull();
    });

    it("is asked about also in a chat that uses its address, and is sent by the next press, whatever it is called", async () => {
      const w = setup();
      w.names.ca_work = "big.me@home.com";
      w.from.chosen(bot.id, thread, { ...WORK, name: "big.me@home.com" });
      show();
      const bots = w.begins("Send it from me@home.com");
      expect(await bots(sendDraft())).toContain("not sent");
      expect(await bots(sendDraft()), "once more in that turn").toContain("not sent");
      expect([w.moves, w.cards().length]).toEqual([[], 1]);
      w.press(w.cards()[0]!, "big.me@home.com");
      expect(await w.goesOn(sendDraft())).toBeNull();
      expect(await w.begins("Hm, better from me@home.com")(sendDraft()), "said after the press").toContain("card");
      expect(w.moves, "it is there already").toEqual([]);
    });

    it("goes out when the person answers with an account's name that holds another's", async () => {
      const w = setup();
      w.services = { gmail: { accounts: [ACTIVE("ca_work", "Home Office"), ACTIVE("ca_home", "Home")] } };
      show();
      expect(await w.begins("Send it from Home")(sendDraft())).toContain("not sent");
      expect(await w.begins("Home Office")(sendDraft())).toBeNull();
    });

    it("goes out by an address the chat does not use, when the person saw it there", async () => {
      const w = setup();
      w.from.chosen(bot.id, thread, HOME);
      show();
      expect(await w.begins("Send it")(sendDraft())).toBeNull();
    });

    it("counts as the choice only once it went out", async () => {
      const w = setup(), message = show();
      await w.begins("Send it")(sendDraft());
      expect(w.choice()).toBeUndefined();
      w.from.drafted(bot.id, thread, [sendDraft()]);
      expect(w.choice(), "it failed").toBeUndefined();
      store.patchMessage(thread, message.id, { emailDraft: card({ sentAt: 1, from: { ...WORK, reply: true } }) });
      w.from.drafted(bot.id, thread, [sendDraft()]);
      expect(w.choice(), "an answer").toBeUndefined();
      store.patchMessage(thread, message.id, { emailDraft: card({ sentAt: 1 }) });
      w.from.drafted(bot.id, thread, [sendDraft()]);
      expect(w.choice()).toBe("ca_work");
    });

    it("is held when it was made in this very turn, or its card showed no address", async () => {
      const w = setup(), bots = w.begins("Write to Dana by a draft");
      const message = show();
      expect(await bots(sendDraft())).toContain("not sent");
      store.patchMessage(thread, message.id, { emailDraft: card({ from: undefined }) });
      expect(await w.begins("Send it")(sendDraft())).toContain("not sent");
      expect(from(w, update({ subject: "New" }, "ca_work")), "an address that appears in this turn was not seen either").toBeUndefined();
    });

    it("is not what a person means who names another address, or presses it", async () => {
      const w = setup();
      show();
      await w.begins("Write to Eve")(email("ca_work", "eve@x.com"));
      w.press(w.cards()[0]!, "me@home.com");
      w.stays = "It has an attachment.";
      expect(await w.goesOn(sendDraft())).toContain("not sent");
    });

    it("that is an answer goes out from its account, with no question", async () => {
      const w = setup(), bots = w.begins("Answer Dana by a draft");
      show({ from: { ...WORK, reply: true } });
      expect(await bots(sendDraft())).toBeNull();
    });

    describe("that was held", () => {
      /** Written and sent in one turn, so the person never saw it; then they pressed `label`. */
      async function held(label: string, more?: Partial<EmailDraftCardData>, call = sendDraft()) {
        const w = setup(), bots = w.begins("Write to Dana by a draft");
        if (more !== undefined) show(more);
        expect(await bots(call)).not.toContain("again there");
        return { w, told: w.press(w.cards()[0]!, label) as string };
      }

      it("is sent as it is after the press, by the same id", async () => {
        const { w, told } = await held("me@work.com", {});
        expect(told).toContain('draft_id "d1"');
        expect(told).toContain("GMAIL_SEND_DRAFT");
        expect(await w.goesOn(sendDraft())).toBeNull();
        expect([w.moves, w.cards().length]).toEqual([[], 1]);
      });

      it("is moved by the server when another account was pressed, and the bot is told the new id", async () => {
        const { w, told } = await held("me@home.com", {});
        expect(told).toContain('draft_id "d1"');
        const said = await w.goesOn(sendDraft());
        expect(said).toContain('draft_id "d1-moved"');
        expect(said).toContain('account "ca_home"');
        expect([w.moves, w.choice()]).toEqual([[{ draftId: "d1", account: "ca_home" }], "ca_home"]);
        expect(await w.goesOn(sendDraft("d1-moved", "ca_home"))).toBeNull();
        expect(await w.goesOn(sendDraft()), "the old id").toContain('"d1-moved"');
        expect([w.moves.length, w.cards().length]).toEqual([1, 1]);
      });

      it("is moved after a typed answer too", async () => {
        const w = setup(), bots = w.begins("Write to Dana by a draft");
        show();
        await bots(sendDraft());
        expect(await w.begins("Home")(sendDraft())).toContain('"d1-moved"');
        expect(w.moves).toEqual([{ draftId: "d1", account: "ca_home" }]);
      });

      it("is moved also when the person only says to go on later, and is not sent from where they did not want it", async () => {
        const { w } = await held("me@home.com", {});
        expect(await w.begins("Now send it")(sendDraft())).toContain('"d1-moved"');
      });

      it("says why when it cannot be moved, and asks at the next try", async () => {
        const { w } = await held("me@home.com", {});
        w.stays = "This draft has an attachment.";
        const said = await w.goesOn(sendDraft());
        expect(said).toContain("This draft has an attachment.");
        expect(said).toContain("not sent");
        expect(w.cards()).toHaveLength(1);
        expect(await w.begins("Then from work")(sendDraft())).toContain("card");
        expect(w.cards()).toHaveLength(2);
        w.press(w.cards()[1]!, "me@work.com");
        expect(await w.goesOn(sendDraft())).toBeNull();
        expect(w.moves).toHaveLength(1);
      });

      it("is not moved by the check right before the call goes out, which waits for the same draft", async () => {
        const { w } = await held("me@home.com", {});
        expect(await w.sends(thread, w.pressLine!.id, [sendDraft()], "t", true)).toContain("not sent");
        expect(w.moves).toEqual([]);
      });

      it("never has the bot write it again", async () => {
        const { w, told } = await held("me@home.com", {});
        const all = [told, await w.goesOn(sendDraft()), await w.goesOn(sendDraft("d9")), await w.begins("Go on")(sendDraft("d9"))].join("\n");
        expect(all).not.toMatch(/write the (?:email|draft)/i);
      });

      it("keeps every draft that was held in that turn, and none of an older question", async () => {
        const w = setup(), first = w.begins("Write to Dana by a draft");
        show({ draftId: "old" });
        await first(sendDraft("old"));
        const bots = w.begins("No, write to Eve and Finn");
        show({ draftId: "d2" });
        show({ draftId: "d3" });
        await bots(sendDraft("d2"));
        await bots(sendDraft("d3"));
        const told = w.press(w.cards().at(-1)!, "me@work.com") as string;
        expect([told.includes('"d2"'), told.includes('"d3"'), told.includes('"old"')]).toEqual([true, true, false]);
      });

      describe("and the person chose an Outlook address", () => {
        const office = (to = "dana@x.com") => email("ca_office", to, "OUTLOOK_SEND_EMAIL");
        async function outlook(answer: "press" | "words") {
          const w = setup();
          w.services!.outlook = { accounts: [ACTIVE("ca_office", "Office")] };
          w.names.ca_office = "me@office.com";
          const bots = w.begins("Write to Dana by a draft");
          show();
          await bots(sendDraft());
          return { w, told: answer === "press" ? w.press(w.cards()[0]!, "me@office.com") as string : "" };
        }

        it("tells the bot at the press that it can't go from there, and offers the Gmail addresses", async () => {
          const { w, told } = await outlook("press");
          expect(told).toMatch(/Gmail draft can't go out from me@office\.com/);
          expect(told).toContain("ask for a new email");
          expect(told).not.toMatch(/moves it|goes out as it is|Never write a held draft anew/);
          expect(w.cards().map((card) => w.buttons(card).map((one) => one.label))).toEqual([[], ["me@work.com", "me@home.com"]]);
          const said = await w.goesOn(sendDraft());
          expect(said).toContain("can't go out from me@office.com");
          expect([w.moves, w.choice()]).toEqual([[], "ca_office"]);
        });

        it("says the same after a typed answer", async () => {
          const { w } = await outlook("words");
          const said = await w.begins("me@office.com")(sendDraft());
          expect(said).toContain("can't go out from me@office.com");
          expect(said).toContain("ask for a new email");
          expect(w.cards().map((card) => w.buttons(card).map((one) => one.label))).toEqual([[], ["me@work.com", "me@home.com"]]);
          expect(w.moves).toEqual([]);
        });

        it("goes out from the Gmail address they press then", async () => {
          const { w } = await outlook("press");
          expect(w.press(w.cards()[1]!, "me@work.com")).toContain('draft_id "d1"');
          expect(await w.goesOn(sendDraft())).toBeNull();
        });

        it("stays on offer while they send another draft, which they saw", async () => {
          const { w } = await outlook("press");
          show({ draftId: "d2" });
          expect(await w.sends(thread, w.say("Send the second one").id, [sendDraft("d2")], "second", true)).toBeNull();
          expect(w.buttons(w.cards()[1]!)).toHaveLength(2);
        });

        it("says nothing of drafts when only a new email was held", async () => {
          const w = setup();
          w.services!.outlook = { accounts: [ACTIVE("ca_office", "Office")] };
          await w.begins("Write to Dana")(email("ca_work"));
          expect(w.press(w.cards()[0]!, "Office")).not.toContain("Gmail draft can't");
          expect(await w.goesOn(office())).toBeNull();
          expect(w.cards()).toHaveLength(1);
        });

        it("lets the new email go when they ask for one, and offers the old draft no more", async () => {
          const { w } = await outlook("press"), line = w.say("Then write a new one").id;
          expect(await w.sends(thread, line, [office()], "new")).toBeNull();
          expect(w.buttons(w.cards()[1]!), "nothing went out yet").toHaveLength(2);
          expect(await w.sends(thread, line, [office()], "new", true)).toBeNull();
          expect([w.cards().map((card) => w.buttons(card).length), w.choice()]).toEqual([[0, 0], "ca_office"]);
          expect(store.taskByThread(bot.id, thread)!.sendFrom!.drafts ?? []).toEqual([]);
        });
      });

      it("must name its account when nobody knows it", async () => {
        const w = setup(), said = await w.begins("Send the draft from yesterday")(sendDraft("d9", ""));
        expect(said).toContain("Name the account");
        expect(w.cards()).toEqual([]);
      });
    });

    it("counts as the choice when it was sent or moved, with no list of accounts at hand", () => {
      const w = setup();
      w.services = undefined;
      w.from.chosen(bot.id, thread, HOME);
      expect([w.choice(), w.reads]).toEqual(["ca_home", 0]);
      w.own = false;
      w.from.chosen(bot.id, thread, WORK);
      expect(w.choice()).toBe("ca_home");
    });

    it("that was moved is named to the bot when it uses the old one", async () => {
      const w = setup();
      show({ draftId: "d2", account: "ca_home", moved: ["d1"], from: { ...HOME, others: [] } });
      const said = await w.begins("Make it shorter")(update({ subject: "New" }, "ca_work"));
      expect(said).toContain('"d2"');
      expect(said).toContain('"ca_home"');
      expect(await w.begins("Make it shorter")(update({ draft_id: "d2" }, "ca_home"))).toBeNull();
    });

    it("can go to the accounts the bot may use for it now, in the owner's own chat only", async () => {
      const w = setup();
      expect(await w.from.accounts(OWNER, bot.id, thread)).toEqual([WORK, HOME]);
      w.may = (account, tool) => account === "ca_work" || tool !== "GMAIL_CREATE_EMAIL_DRAFT";
      expect(await w.from.accounts(OWNER, bot.id, thread)).toEqual([WORK]);
      expect(await w.from.accounts(GUEST, bot.id, thread)).toEqual([]);
      w.own = false;
      expect(await w.from.accounts(OWNER, bot.id, thread)).toEqual([]);
    });

    it("reads the accounts again when they are not held, and fails when they cannot be read", async () => {
      const w = setup(), two = w.services!;
      w.services = undefined;
      await expect(w.from.accounts(OWNER, bot.id, thread)).rejects.toThrow("down");
      w.fresh = async () => ({ services: two });
      expect(await w.from.accounts(OWNER, bot.id, thread)).toEqual([WORK, HOME]);
    });
  });
});
