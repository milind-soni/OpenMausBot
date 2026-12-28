import { describe, expect, it } from "vitest";

import type { EmailHeader } from "../../connected-reads.ts";
import type { AppReads, Happening } from "../types.ts";
import { watchedApp } from "./index.ts";
import { mailFacts } from "./mail.ts";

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
    expect(await mail.read(reads({ gmailMail: async () => null }), happening())).toBeNull();
  });

  it("knows the person's own messages in a Gmail thread, and leaves drafts out", async () => {
    const gmail = reads({
      address: async () => "me@x.com",
      gmailThread: async () => ({ messages: [{ id: "a", at: 1, from: "ana@x.com" }, { id: "b", at: 2, from: "me@x.com" }, { id: "c", at: 3, from: "me@x.com", draft: true }], sent: [header("d", { threadId: "t1", at: 4 })] }),
    });
    expect(await mail.own(gmail, "gmail")).toEqual(["me@x.com"]);
    expect(await mail.conversation(gmail, "gmail", "t1", 0)).toEqual([{ id: "a", at: 1, mine: false }, { id: "b", at: 2, mine: true }, { id: "d", at: 4, mine: true }]);
  });

  it("puts an Outlook conversation together from the inbox and the sent folder", async () => {
    const outlook = reads({ outlookFolder: async (folder) => ({ emails: folder === "inbox" ? [header("in", { threadId: "c1" }), header("other")] : [header("out", { threadId: "c1", at: 6 })], more: false }) });
    expect(await mail.conversation(outlook, "outlook", "c1", 0)).toEqual([{ id: "in", at: 5, mine: false }, { id: "out", at: 6, mine: true }]);
    expect(await mail.own(outlook, "outlook")).toEqual([]);
  });

  it("lists new mail for the hourly check, and says that its headers are not known", async () => {
    const asked: unknown[][] = [];
    const page = async (...args: unknown[]) => { asked.push(args); return { emails: [header("m1")], more: true }; };
    const found = await mail.since(reads({ emails: page }), "gmail", "ca_1", 1, 10, 9);
    expect(found).toEqual({ more: true, happenings: [{ eventId: "check:m1", app: "gmail", accountId: "ca_1", itemId: "m1", subjectId: "t-m1", from: "Ana <ana@x.com>", title: "Offer", preview: "Hello", at: 5 }] });
    await mail.since(reads({ outlookFolder: page as AppReads["outlookFolder"] }), "outlook", "ca_2", 1, 10);
    expect(asked).toEqual([[1, 10, 9], ["inbox", 1, 10, undefined]]);
  });
});
