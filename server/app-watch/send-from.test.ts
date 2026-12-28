import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { EmailDraftCardData } from "../../shared/email-draft.ts";
import type { ConnectorCall } from "../../shared/outbound.ts";
import { widgetActions } from "../../shared/widget.ts";
import { prepareWidgetPress } from "../chat-widgets.ts";
import { Store, type BotRecord, type Message } from "../store.ts";
import { createSendFrom, sendFrom, type MailAccount, type SendFromDeps } from "./send-from.ts";
import { GUEST, OWNER } from "./testing/world.ts";

const WORK: MailAccount = { app: "gmail", accountId: "ca_work", name: "me@work.com", alias: "Work" };
const HOME: MailAccount = { app: "gmail", accountId: "ca_home", name: "me@home.com", alias: "Home" };
const OFFICE: MailAccount = { app: "outlook", accountId: "ca_office", name: "Office", alias: "Office" };
const email = (account?: string, to = "dana@x.com", slug = "GMAIL_SEND_EMAIL"): ConnectorCall => ({ slug, arguments: { recipient_email: to, subject: "Offer", body: "Hi" }, ...(account ? { account } : {}) });

describe("sendFrom", () => {
  const ask = (more: Partial<Parameters<typeof sendFrom>[0]> = {}) => sendFrom({ calls: [email("ca_work")], accounts: [WORK, HOME], ownerWords: ["Write to Dana"], unattended: false, ...more });
  const chosen = (...ownerWords: string[]) => { const said = ask({ ownerWords, calls: [email()] }); return "use" in said ? said.use.accountId : "ask" in said ? "asks" : "sent"; };

  it("never asks with one account", () => {
    expect(ask({ accounts: [WORK] })).toEqual({ ok: true });
    expect(ask({ accounts: [WORK], calls: [email()] })).toEqual({ ok: true });
  });

  it("asks with two when nobody said which, also when the bot names one by itself", () => {
    expect(ask()).toEqual({ ok: false, ask: [WORK, HOME] });
    expect(ask({ calls: [email()] })).toEqual({ ok: false, ask: [WORK, HOME] });
  });

  it("counts Gmail and Outlook accounts together", () => {
    expect(ask({ accounts: [WORK, OFFICE] })).toEqual({ ok: false, ask: [WORK, OFFICE] });
    expect(ask({ accounts: [WORK, OFFICE], calls: [email("ca_office", "dana@x.com", "OUTLOOK_SEND_EMAIL")] })).toEqual({ ok: false, ask: [WORK, OFFICE] });
  });

  it("lets an answer go, and everything that sends no new email", () => {
    for (const slug of ["GMAIL_REPLY_TO_THREAD", "OUTLOOK_REPLY_EMAIL", "GMAIL_CREATE_EMAIL_DRAFT", "GMAIL_FETCH_EMAILS", "SLACK_SEND_MESSAGE"]) expect(ask({ calls: [{ slug, arguments: {}, account: "ca_work" }] }), slug).toEqual({ ok: true });
  });

  it("asks for one new email in a batch of other calls", () => {
    expect(ask({ calls: [{ slug: "GMAIL_FETCH_EMAILS" }, email("ca_home")] })).toMatchObject({ ok: false, ask: [WORK, HOME] });
  });

  it("works as before where nobody is there to answer", () => {
    expect(ask({ unattended: true })).toEqual({ ok: true });
  });

  it("sends from the chosen account by id or alias, and names it when the bot used another or none", () => {
    for (const account of ["ca_home", "home"]) expect(ask({ chosen: "ca_home", calls: [email(account)] })).toEqual({ ok: true, chosen: HOME });
    for (const account of ["ca_work", "somewhere", undefined]) expect(ask({ chosen: "ca_home", calls: [email(account)] })).toEqual({ ok: false, use: HOME });
    expect(ask({ chosen: "ca_home", calls: [email("ca_home"), email("ca_work")] })).toEqual({ ok: false, use: HOME });
    expect(ask({ accounts: [WORK, OFFICE], chosen: "ca_office", calls: [email()] })).toEqual({ ok: false, use: OFFICE });
    expect(ask({ accounts: [WORK, OFFICE], chosen: "ca_work", calls: [email()] }), "the app's only account needs no name").toEqual({ ok: true, chosen: WORK });
    expect(ask({ chosen: "ca_gone" })).toMatchObject({ ask: [WORK, HOME] });
  });

  it("takes an address in full, or the account's name as a name for a mailbox, from the person's words", () => {
    for (const words of ["Send Dana the offer from me@work.com.", "use ME@WORK.COM", "Use my work email from now on", "from the Work account please", "Work", "Nimm mein Work-Konto", "usa la cuenta Work"]) expect(chosen(words), words).toBe("ca_work");
  });

  it("does not take a word that only looks like the name", () => {
    for (const words of ["Does this work for you? Then write to Dana", "I am home, send Dana the offer", "write to notme@work.com", "me@work.com.au wrote", "the homework email", "Homes email"]) expect(chosen(words), words).toBe("asks");
  });

  it("asks again when the person said not from there", () => {
    expect(chosen("not from my work email")).toBe("asks");
    expect(ask({ chosen: "ca_work", ownerWords: ["don't use me@work.com any more"] })).toMatchObject({ ask: [WORK, HOME] });
  });

  it("does not take the address the email goes to", () => {
    expect(ask({ ownerWords: ["Send a copy to me@home.com"], calls: [email("ca_home", "me@home.com")] })).toMatchObject({ ask: [WORK, HOME] });
  });

  it("goes by the newest words that name one account, and those come before an earlier choice", () => {
    expect(chosen("use me@work.com", "now use me@home.com")).toBe("ca_home");
    expect(chosen("me@work.com or me@home.com?")).toBe("asks");
    expect(chosen("use me@work.com", "me@work.com or me@home.com?")).toBe("ca_work");
    expect(ask({ chosen: "ca_work", ownerWords: ["use me@home.com"] })).toEqual({ ok: false, use: HOME });
  });
});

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
      reads: 0, naming: 0, may: (_account: string, _tool: string) => true, own: true, turn: 0,
      names: { ca_work: "me@work.com", ca_home: "me@home.com" } as Record<string, string>,
      from: undefined as unknown as ReturnType<typeof createSendFrom>,
      say(text: string, threadId = thread): Message { clock += 1_000; vi.setSystemTime(clock); return store.appendMessage(threadId, { role: "user", kind: "text", text }); },
      /** One turn the person began with these words; each call is one of the bot's in it. */
      begins(text: string, threadId = thread) {
        const messageId = w.say(text, threadId).id, turn = `turn-${++w.turn}`;
        return (...calls: ConnectorCall[]) => w.from.refusal({ botId: bot.id, threadId, calls, request: { kind: "person", messageId }, turn, active: () => true });
      },
      cards: (threadId = thread) => store.messagesFor(threadId).filter((message) => message.kind === "widget"),
      buttons: (card: Message) => widgetActions(card.widget!.root),
      press(card: Message, label: string, auth = OWNER, threadId = thread) {
        const button = w.buttons(card).find((one) => one.label === label)!;
        const press = prepareWidgetPress(store, threadId, { messageId: card.id, ref: button.ref, rev: card.widget!.rev }, "send-1");
        if (!press.ok) return press.status;
        return w.from.serverPress(bot, threadId, press.messageId, press.action, auth) ?? w.from.pressRecords(bot, press.action);
      },
      choice: (threadId = thread) => store.taskByThread(bot.id, threadId)?.sendFrom?.accountId,
    };
    const deps: SendFromDeps = {
      store, held: () => w.services, connected: async () => { w.reads += 1; if (!w.fresh) throw new Error("down"); return w.fresh(); },
      mayUse: (_bot, _app, account, tools) => tools.every((tool) => w.may(account, tool)), ownChat: () => w.own, isOwners: (message) => message.role === "user" && !message.peerAsk, language: () => undefined,
      named: async (_bot, all) => { w.naming += 1; return all.map(({ app, accountId, name }) => ({ app, accountId, name: w.names[accountId] ?? name ?? app })); },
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
    expect(await w.begins("me@home.com")(email("ca_home"))).toBeNull();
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

  it("closes the open question once the choice was made another way, so a late press cannot send the email again", async () => {
    const w = setup();
    await w.begins("Write to Dana")(email("ca_work"));
    expect(await w.begins("Use me@home.com")(email("ca_home"))).toBeNull();
    expect(w.cards().map((card) => w.buttons(card).length)).toEqual([0]);
    expect(JSON.stringify(w.cards()[0]!.widget!.root)).toContain("I send from me@home.com in this chat.");
    const other = store.createTask(bot.id, "Other")!.threadId;
    await w.begins("Write to Dana", other)(email("ca_work"));
    await w.from.chosen(bot.id, other, "ca_work");
    expect(w.cards(other).map((card) => w.buttons(card).length)).toEqual([0]);
  });

  it("asks nothing when the person named the address, keeps that, and changes it with newer words", async () => {
    const w = setup();
    expect(await w.begins("Write to Dana from me@work.com")(email("ca_work"))).toBeNull();
    expect(w.choice()).toBe("ca_work");
    expect(await w.begins("And to Eve")(email("ca_work", "eve@x.com"))).toBeNull();
    expect(await w.begins("Use my home email from now on, write to Finn")(email("ca_work", "finn@x.com"))).toContain('"ca_home"');
    expect(await w.begins("Go on")(email("ca_home", "finn@x.com"))).toBeNull();
    expect([w.cards(), w.choice()]).toEqual([[], "ca_home"]);
  });

  it("names the right account when the bot uses another, and tells it to stop the second time in a turn", async () => {
    const w = setup(), bots = w.begins("Write to Dana from me@work.com");
    const first = await bots(email("ca_home")), second = await bots(email("ca_home"));
    expect(first).toContain('"ca_work"');
    expect(first).not.toContain("Stop");
    expect(second).toContain("Stop");
    expect(await bots(email("ca_work"))).toBeNull();
    expect(await w.begins("Try again")(email("ca_home"))).not.toContain("Stop");
    expect(w.cards()).toEqual([]);
  });

  it("is kept across a restart, and goes with the chat", async () => {
    const w = setup();
    await w.begins("Write to Dana")(email("ca_work"));
    w.press(w.cards()[0]!, "me@home.com");
    const again = new Store(() => ({ instanceId: "claude", model: "m" }));
    expect(again.taskByThread(bot.id, thread)?.sendFrom).toMatchObject({ app: "gmail", accountId: "ca_home" });
  });

  it("is forgotten with its account, or when the bot may no longer use it: then it asks again, whatever was said before", async () => {
    const chosen = async () => {
      const w = setup();
      w.services!.outlook = { accounts: [ACTIVE("ca_office", "Office")] };
      await w.begins("Write to Dana from me@work.com")(email("ca_work"));
      await w.begins("Use me@home.com now")(email("ca_home"));
      expect(w.choice()).toBe("ca_home");
      return w;
    };
    let w = await chosen();
    w.from.forgetAccount("gmail", "ca_work");
    expect(w.choice()).toBe("ca_home");
    w.from.forgetAccount("gmail", "ca_home");
    expect(w.choice()).toBeUndefined();
    expect(await w.begins("Write to Eve")(email("ca_work"))).toContain("card");
    w = await chosen();
    w.from.forgetAccount("gmail");
    expect(w.choice()).toBeUndefined();
    w = await chosen();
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
    expect(said).toContain("Ask the person");
  });

  describe("a draft", () => {
    const card = (more: Partial<EmailDraftCardData> = {}): EmailDraftCardData => ({ app: "gmail", draftId: "d1", botId: bot.id, to: ["dana@x.com"], cc: [], bcc: [], subject: "Offer", body: "Hi", account: "ca_work", ...more });
    const show = (more?: Partial<EmailDraftCardData>) => store.appendMessage(thread, { role: "bot", kind: "text", text: "Draft", serverCard: true, emailDraft: card(more) });
    const create = (args: object = {}, account: string | undefined = "ca_work"): ConnectorCall => ({ slug: "GMAIL_CREATE_EMAIL_DRAFT", arguments: { recipient_email: "dana@x.com", ...args }, ...(account ? { account } : {}) });
    const sendDraft: ConnectorCall = { slug: "GMAIL_SEND_DRAFT", arguments: { draft_id: "d1" } };

    it("is not held, and says where it goes from and what else it could", async () => {
      const w = setup();
      expect(await w.begins("Draft an email to Dana")(create())).toBeNull();
      expect(await w.from.draftFrom(bot.id, thread, [create()])).toEqual({ name: "me@work.com", others: [{ account: "ca_home", name: "me@home.com" }] });
      w.services!.outlook = { accounts: [ACTIVE("ca_office", "Office")] };
      expect(await w.from.draftFrom(bot.id, thread, [create({ thread_id: "t1" })])).toEqual({ name: "me@work.com", reply: true });
      expect((await w.from.draftFrom(bot.id, thread, [create()]))!.others, "a Gmail draft cannot go to Outlook").toHaveLength(1);
      show({ from: { name: "me@work.com", reply: true } });
      expect(await w.from.draftFrom(bot.id, thread, [{ slug: "GMAIL_UPDATE_DRAFT", arguments: { draft_id: "d1", subject: "New" } }])).toEqual({ name: "me@work.com", reply: true });
      expect(await w.from.draftFrom(bot.id, thread, [{ slug: "GMAIL_UPDATE_DRAFT", arguments: { draft_id: "elsewhere" }, account: "ca_work" }]), "nobody knows whether it is an answer").toEqual({ name: "me@work.com" });
    });

    it("says nothing with one account, in others' chats, or while the accounts are not known", async () => {
      const w = setup();
      w.own = false;
      expect(await w.from.draftFrom(bot.id, thread, [create()])).toBeUndefined();
      w.own = true;
      w.may = (account) => account === "ca_work";
      expect(await w.from.draftFrom(bot.id, thread, [create()])).toBeUndefined();
      w.may = () => true;
      w.services = undefined;
      expect(await w.from.draftFrom(bot.id, thread, [create()])).toBeUndefined();
      expect(w.naming).toBe(0);
    });

    it("that the bot sends by itself is an email like any other, unless it is an answer", async () => {
      const w = setup(), message = show({ from: { name: "me@work.com", others: [] } });
      expect(await w.begins("Send it")(sendDraft)).toContain("not sent");
      store.patchMessage(thread, message.id, { emailDraft: card({ from: { name: "me@work.com", reply: true } }) });
      expect(await w.begins("Send it")(sendDraft)).toBeNull();
      store.patchMessage(thread, message.id, { emailDraft: card({ from: { name: "me@work.com", others: [] } }) });
      expect(await w.begins("Send it from me@work.com")(sendDraft)).toBeNull();
    });

    it("counts as the choice when it was sent or moved, by its account's id or alias", async () => {
      const w = setup();
      await w.from.chosen(bot.id, thread, "home");
      expect(w.choice()).toBe("ca_home");
      await w.from.chosen(bot.id, thread, "ca_work");
      expect(w.choice()).toBe("ca_work");
      await w.from.chosen(bot.id, thread, "nobody");
      expect(w.choice()).toBe("ca_work");
    });

    it("that was moved is named to the bot when it uses the old one", async () => {
      const w = setup();
      show({ draftId: "d2", account: "ca_home", moved: ["d1"], from: { name: "me@home.com", others: [] } });
      const said = await w.begins("Make it shorter")({ slug: "GMAIL_UPDATE_DRAFT", arguments: { draft_id: "d1", subject: "New" }, account: "ca_work" });
      expect(said).toContain('"d2"');
      expect(said).toContain('"ca_home"');
      expect(await w.begins("Make it shorter")({ slug: "GMAIL_UPDATE_DRAFT", arguments: { draft_id: "d2" }, account: "ca_home" })).toBeNull();
    });

    it("can go to the accounts the bot may use for it now, in the owner's own chat only", async () => {
      const w = setup();
      expect(await w.from.accounts(OWNER, bot.id, thread)).toEqual([{ account: "ca_work", name: "me@work.com" }, { account: "ca_home", name: "me@home.com" }]);
      w.may = (account, tool) => account === "ca_work" || tool !== "GMAIL_CREATE_EMAIL_DRAFT";
      expect(await w.from.accounts(OWNER, bot.id, thread)).toEqual([{ account: "ca_work", name: "me@work.com" }]);
      expect(await w.from.accounts(GUEST, bot.id, thread)).toEqual([]);
      w.own = false;
      expect(await w.from.accounts(OWNER, bot.id, thread)).toEqual([]);
    });
  });
});
