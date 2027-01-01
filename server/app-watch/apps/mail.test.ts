import { describe, expect, it } from "vitest";

import { BatchAnswerError, ToolAnswerError, type EmailHeader, type ReplyHeaders, type ThreadMail } from "../../connected-reads.ts";
import type { AppReads, Happening } from "../types.ts";
import { watchedApp } from "./index.ts";
import { mailFacts, replyRecipients } from "./mail.ts";

const mail = watchedApp("gmail")!;
const event = (data: Record<string, unknown>) => mail.happening({ id: "e1", receivedAt: 50, data }, "gmail", "ca_1");
const happening = (more: Partial<Happening> = {}): Happening => ({ eventId: "e1", app: "gmail", accountId: "ca_1", itemId: "m1", subjectId: "t1", from: "Ana <ana@x.com>", title: "Offer", preview: "", at: 1, bulk: false, ...more });

describe("the mail app", () => {
  it("covers gmail and outlook, and listens only to gmail", () => {
    expect(watchedApp("outlook")).toBe(mail);
    expect(watchedApp("github")).toBeNull();
    expect(mail.events("gmail")).toEqual([{ event: "GMAIL_NEW_GMAIL_MESSAGE", config: {} }]);
    expect(mail.events("outlook")).toEqual([]);
    expect(mail.words).toContain("email");
    expect(mail.matters.never).toBe("Newsletters, receipts, automatic answers");
  });

  it("reads a new-mail event", () => {
    expect(event({ message_id: "m1", thread_id: "t1", sender: "Ana <ana@x.com>", subject: "Offer", message_text: "Hello\n there", message_timestamp: "2026-12-28T10:00:00Z" }))
      .toEqual({ eventId: "e1", app: "gmail", accountId: "ca_1", itemId: "m1", subjectId: "t1", from: "Ana <ana@x.com>", title: "Offer", preview: "Hello there", at: Date.parse("2026-12-28T10:00:00Z") });
    expect(event({ id: "m2" })).toMatchObject({ itemId: "m2", subjectId: "m2", at: 50 });
    expect(event({ subject: "no id" })).toBeNull();
  });

  it("takes the field that names the message over a plain id, as the list of new mail does", () => {
    expect(event({ id: "e-7", message_id: "m7" })!.itemId).toBe("m7");
  });

  it("cuts a long preview without halving a character", () => {
    for (const lead of ["", "a"]) {
      const { preview } = event({ id: "m1", message_text: lead + "😀".repeat(400) })!;
      expect(preview.length).toBeGreaterThan(296);
      expect(preview.length).toBeLessThanOrEqual(300);
      expect(preview).not.toMatch(/\p{Cs}/u);
    }
  });

  const headers = (...pairs: [name: string, value: string][]) => ({ payload: { headers: pairs.map(([name, value]) => ({ name, value })) } });

  it("reads list mail and automatic answers from the headers", () => {
    const facts = (name: string, value: string) => mailFacts([{ name, value }]);
    expect(facts("List-Unsubscribe", "<mailto:x@y.com>")).toEqual({ bulk: true, automatic: false });
    expect(facts("List-Id", "<news.y.com>").bulk).toBe(true);
    expect(facts("Precedence", "bulk").bulk).toBe(true);
    expect(facts("Auto-Submitted", "auto-generated")).toEqual({ bulk: false, automatic: false });
    expect(facts("Auto-Submitted", "auto-replied; owner-email=a@x.com")).toEqual({ bulk: false, automatic: true });
    expect(facts("X-Autoreply", "yes").automatic).toBe(true);
    expect(facts("Auto-Submitted", "no")).toEqual({ bulk: false, automatic: false });
    expect(mailFacts([{ name: "List-Id", value: "<team.y.com>" }, { name: "List-Post", value: "<mailto:team@y.com>" }, { name: "List-Unsubscribe", value: "<x>" }]).bulk).toBe(false);
    expect(facts("List-Post", "NO").bulk).toBe(false);
  });

  it("leaves bulk and automatic unknown without headers", () => {
    for (const data of [{ id: "m1" }, { id: "m1", payload: { headers: [] } }]) {
      expect(event(data)).not.toHaveProperty("bulk");
      expect(event(data)).not.toHaveProperty("automatic");
    }
    expect(event({ id: "m1", ...headers(["Subject", "Hi"]) })).toMatchObject({ bulk: false, automatic: false });
  });

  it("reads an event the service cut down", () => {
    expect(event({ omb_truncated: true, original_bytes: 90_000, preview: "{\"payload\":", message_id: "m1", thread_id: "t1", sender: "ana@x.com", subject: "Re: Offer" }))
      .toMatchObject({ itemId: "m1", subjectId: "t1", from: "ana@x.com", title: "Re: Offer", preview: "" });
  });

  it("neverNews: an automatic answer, followed or not, except a bounce", () => {
    for (const followed of [false, true]) {
      expect(mail.neverNews(happening({ automatic: true }), [], followed)).toBe(true);
    }
    for (const from of ["Mail Delivery <mailer-daemon@x.com>", "postmaster@x.com"]) {
      expect(mail.neverNews(happening({ from, automatic: true, title: "Automatic reply: Offer" }), [], true), from).toBe(false);
    }
  });

  it("neverNews: list mail, no-reply and the person's own mail", () => {
    const own = ["me@x.com"];
    expect(mail.neverNews(happening(), own)).toBe(false);
    expect(mail.neverNews(happening({ bulk: true }), own)).toBe(true);
    expect(mail.neverNews(happening({ from: "No Reply <no-reply@shop.com>" }), own)).toBe(true);
    expect(mail.neverNews(happening({ from: "Me <ME@x.com>" }), own)).toBe(true);
    expect(mail.neverNews(happening({ from: "me@x.com" }), ["Me@X.com"], true)).toBe(true);
  });

  it("neverNews: another of the person's addresses is news, as a website's form may send from it, unless the account itself sent it", () => {
    const own = ["me@x.com", "sales@x.com"], form = happening({ from: "Shop <sales@x.com>", title: "Web form: new customer" });
    expect(mail.neverNews(form, own)).toBe(false);
    expect(mail.neverNews({ ...form, sent: true }, own)).toBe(true);
    expect(event({ message_id: "m1", label_ids: ["SENT", "INBOX"] })).toMatchObject({ sent: true });
    expect(event({ message_id: "m1", label_ids: ["INBOX"] })).not.toHaveProperty("sent");
  });

  it("neverNews: without headers, only a subject an autoresponder writes by itself", () => {
    for (const title of ["Automatic reply: Offer", "Automatische Antwort: Offer", "Réponse automatique : Offer", "Respuesta automática: Offer", "Resposta automática: Offer", "Risposta automatica: Offer"]) {
      expect(mail.neverNews(happening({ title }), []), title).toBe(true);
      expect(mail.neverNews(happening({ title }), [], true), title).toBe(true);
      expect(mail.neverNews(happening({ title, automatic: false }), []), title).toBe(false);
    }
    for (const title of ["Re: Automatic reply: Offer", "AW: Automatische Antwort: Offer", "Out of the office: need cover Friday", "Out of office", "Auto-reply: car lease", "Automatic reply setup", "Abwesenheitsnotiz: bitte einrichten"]) {
      expect(mail.neverNews(happening({ title }), []), title).toBe(false);
    }
  });

  it("neverNews: an automated sender or list mail inside a followed conversation is news", () => {
    expect(mail.neverNews(happening({ from: "no-reply@shop.com" }), [], true)).toBe(false);
    expect(mail.neverNews(happening({ bulk: true }), [], true)).toBe(false);
  });

  const header = (id: string, more: Partial<EmailHeader> = {}): EmailHeader => ({ id, threadId: `t-${id}`, at: 5, from: "Ana <ana@x.com>", subject: "Offer", preview: "Hello", ...more });
  const reads = (more: Partial<AppReads>) => more as AppReads;

  it("names the app, and who wrote", () => {
    expect([mail.name("gmail"), mail.name("outlook")]).toEqual(["Gmail", "Outlook"]);
    expect(['"Dana, Acme" <d@x.com>', "Dana <d@x.com>", "<d@x.com>", "d@x.com"].map(mail.who)).toEqual(["Dana, Acme", "Dana", "d@x.com", "d@x.com"]);
  });

  it("reads a message as text, with what its headers say only when there are any", async () => {
    const list = [{ name: "List-Id", value: "<news>" }];
    expect(await mail.read(reads({ gmailMail: async () => ({ body: "<p>Hi <b>you</b></p>", headers: list }) }), happening())).toMatchObject({ body: expect.stringMatching(/Hi\s+you/), bulk: true, automatic: false });
    expect(await mail.read(reads({ outlookMail: async () => ({ body: "Hi", headers: [] }) }), happening({ app: "outlook" }))).toEqual({ body: "Hi" });
    expect(await mail.read(reads({ gmailMail: async () => ({ body: "Hi", headers: [], sent: true }) }), happening())).toEqual({ body: "Hi", sent: true });
    expect(await mail.read(reads({ gmailMail: async () => null }), happening())).toBeNull();
  });

  const talk = (id: string, more: Partial<ThreadMail> = {}): ThreadMail => ({ ...header(id, { threadId: "t1" }), headers: [{ name: "Subject", value: "Offer" }], ...more });
  const about = (app: string) => ({ app, accountId: "ca_1", subjectId: "t1" });
  const heard = async (session: Partial<AppReads>, app = "gmail") => {
    const { said, whole } = await mail.conversation(reads(session), about(app), 0, app === "gmail" ? ["me@x.com"] : []);
    return { said: said.map(({ happening: { itemId }, mine }) => (mine ? `me ${itemId}` : itemId)), whole };
  };
  const vacation = [{ name: "Auto-Submitted", value: "auto-replied" }];

  it("knows the person's own messages in a Gmail thread, an alias's by its label, and leaves drafts and automatic ones out", async () => {
    const messages = [talk("a"), talk("b", { from: "Me <me@x.com>" }), talk("c", { from: "me@x.com", draft: true }), talk("d", { from: "sales@x.com", sent: true }), talk("e", { from: "me@x.com", sent: true, headers: vacation }), talk("f", { headers: vacation })];
    expect(await heard({ gmailThread: async () => ({ messages, whole: true }) })).toEqual({ said: ["a", "me b", "me d", "f"], whole: true });
    const { said } = await mail.conversation(reads({ gmailThread: async () => ({ messages, whole: true }) }), about("gmail"), 0, []);
    expect(said[0]!.happening).toEqual({ eventId: "check:a", ...about("gmail"), itemId: "a", from: "Ana <ana@x.com>", title: "Offer", preview: "Hello", at: 5, bulk: false, automatic: false });
  });

  it("takes a mail from another of the person's addresses for theirs only when the account sent it", async () => {
    const messages = [talk("form", { from: "Shop <sales@x.com>" }), talk("answer", { from: "sales@x.com", sent: true })], own = ["me@x.com", "sales@x.com"];
    const session = reads({ gmailThread: async () => ({ messages, whole: true }) });
    expect((await mail.conversation(session, about("gmail"), 0, own)).said.map((one) => one.mine)).toEqual([false, true]);
    expect((await mail.sender("gmail")!.delivered(session, "t1", 0, own)).list.map((one) => one.mine)).toEqual([false, true]);
  });

  it("reads the headers of the person's own message when the thread came without them", async () => {
    const asked: string[] = [];
    const session = {
      gmailThread: async () => ({ messages: ["a", "b", "c"].map((id) => talk(id, { headers: undefined, ...(id === "c" ? {} : { sent: true as const }) })), whole: false }),
      gmailMail: async (id: string) => { asked.push(id); return { body: "", headers: id === "a" ? vacation : [{ name: "Subject", value: "Offer" }] }; },
    };
    expect(await heard(session)).toEqual({ said: ["me b", "c"], whole: false });
    expect(asked).toEqual(["a", "b"]);
  });

  it("puts an Outlook conversation together from the inbox and the sent folder, and says when there was more than it read", async () => {
    let pages = 0;
    const folder = (last: number): AppReads["outlookFolder"] => async (name, _since, _limit, until = 1_000) => {
      if (name === "sentitems") return { emails: [header("out", { threadId: "t1", at: 6 })], more: false };
      pages += 1;
      return { emails: [header(pages === 2 ? "in" : `other${pages}`, { ...(pages === 2 ? { threadId: "t1" } : {}), at: until - 1 })], more: pages < last };
    };
    expect(await heard({ outlookFolder: folder(2) }, "outlook")).toEqual({ said: ["in", "me out"], whole: true });
    pages = 0;
    expect((await heard({ outlookFolder: folder(99) }, "outlook")).whole).toBe(false);
    expect(pages).toBe(5);
  });

  it("lists new mail for the hourly check, and says that its headers are not known", async () => {
    expect(await mail.own(reads({}), "outlook")).toEqual({ own: [], whole: true });
    const asked: unknown[][] = [];
    const page = async (...args: unknown[]) => { asked.push(args); return { emails: [header("m1")], more: true }; };
    const found = await mail.since(reads({ emails: page }), "gmail", "ca_1", 1, 10, 9);
    expect(found).toEqual({ more: true, happenings: [{ eventId: "check:m1", app: "gmail", accountId: "ca_1", itemId: "m1", subjectId: "t-m1", from: "Ana <ana@x.com>", title: "Offer", preview: "Hello", at: 5 }] });
    await mail.since(reads({ outlookFolder: page as AppReads["outlookFolder"] }), "outlook", "ca_2", 1, 10);
    expect(asked).toEqual([[1, 10, 9], ["inbox", 1, 10, undefined]]);
  });
});

describe("who an answer goes to", () => {
  const to = (more: Partial<ReplyHeaders> = {}, own = ["me@x.com"]) => replyRecipients({ from: "Dana <Dana@x.com>", to: ["Me <me@x.com>"], cc: [], subject: "Offer", ...more }, own);

  it("Send goes to the sender and the others on that email, never to the person themselves", () => {
    expect(to()).toEqual({ to: ["dana@x.com"], cc: [] });
    expect(to({ to: ["me@x.com", "Bo <bo@x.com>", "dana@x.com"], cc: ["ME+offers@x.com", "li@x.com", "bo@x.com"] })).toEqual({ to: ["dana@x.com", "bo@x.com"], cc: ["li@x.com"] });
    expect(to({ to: ["m.e@gmail.com", "bo@x.com"] }, ["me@gmail.com"])).toEqual({ to: ["dana@x.com", "bo@x.com"], cc: [] });
    expect(to({ to: ["undisclosed-recipients:;"] })).toEqual({ to: ["dana@x.com"], cc: [] });
  });

  it("Reply-To is used when present, and named when it is not the sender", () => {
    expect(to({ replyTo: "Offers <offers@y.com>", to: ["bo@x.com"] })).toEqual({ to: ["offers@y.com", "bo@x.com"], cc: [], replyTo: "offers@y.com" });
    expect(to({ replyTo: "dana@X.com" })).toEqual({ to: ["dana@x.com"], cc: [] });
  });

  it("goes by the address, not by a name that looks like one", () => {
    expect(to({ from: "\"<bo@x.com>\" <eve@y.com>" })).toEqual({ to: ["eve@y.com"], cc: [] });
  });

  it("reads a quoted name with quotes and commas in it as a name", () => {
    expect(to({ to: [String.raw`"x \", evil@y.com, \" y" <bo@x.com>`], cc: [String.raw`"Li \"<evil@y.com>\"" <li@x.com>`] })).toEqual({ to: ["dana@x.com", "bo@x.com"], cc: ["li@x.com"] });
    expect(to({ cc: ['"open, bo@x.com, <li@x.com>'] })).toBeNull();
  });

  it("knows that googlemail.com is gmail.com", () => {
    expect(to({ to: ["me@googlemail.com", "bo@x.com"] }, ["m.e@gmail.com"])).toEqual({ to: ["dana@x.com", "bo@x.com"], cc: [] });
    expect(mail.mine("me@gmail.com", ["me@googlemail.com"])).toBe(true);
  });

  it("the person's own addresses are the profile's and the ones they send as, or the profile's alone when those cannot be read", async () => {
    const session = { address: async () => "me@x.com", sendAs: async () => ["me@x.com", "Sales@x.com"] } as Partial<AppReads> as AppReads;
    expect(await mail.own(session, "gmail")).toEqual({ own: ["me@x.com", "sales@x.com"], whole: true });
    expect(await mail.own({ ...session, sendAs: async () => { throw new Error("not allowed"); } }, "gmail")).toEqual({ own: ["me@x.com"], whole: false });
    await expect(mail.own({ ...session, address: async () => { throw new Error("down"); } }, "gmail")).rejects.toThrow("down");
  });

  it("only what is surely refused before sending counts as refused", () => {
    const refused = (text: string) => mail.sender("gmail")!.refused(new ToolAnswerError(text));
    expect([new BatchAnswerError("403 Forbidden"), new Error("403 Forbidden")].some(mail.sender("gmail")!.refused)).toBe(false);
    for (const text of ["Invalid thread_id value", "400 INVALID_ARGUMENT", "Invalid argument: to", "Requested entity was not found.", "Thread abc not found", "403 Forbidden", "HTTP 401", "Error code: 429, rate limit", "Insufficient Permission", "PERMISSION_DENIED"]) expect(refused(text), text).toBe(true);
    for (const text of ["Request timed out (504)", "500 Internal error", "Bad gateway: 403 from upstream", "Something went wrong", "", "socket hang up", "429 but the deadline was exceeded", "id 14290 failed", "Message sent, but reading it back failed: 403", "The email was delivered. Labels: 403 Forbidden", "Reply created (id 9) but 401 on refresh", "Successfully queued; 429", "Email send successful. Reading labels failed: 403", "Send succeeded; 401 on refresh", "Reply has gone out, 403 on read back", "Reply is on its way: 403 on read back", "All done: 403 on labels"]) expect(refused(text), text).toBe(false);
  });

  it("is nobody when an address cannot be read, none is left, or there are too many to show", () => {
    expect(to({ from: "Dana" })).toBeNull();
    expect(to({ cc: ["o'brien@x.com"] })).toBeNull();
    expect(to({ from: "me@x.com", to: ["me@x.com"] })).toBeNull();
    expect(to({ to: Array.from({ length: 60 }, (_, i) => `p${i}@x.com`) })).toBeNull();
  });
});
