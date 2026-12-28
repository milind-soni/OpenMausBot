import { describe, expect, it } from "vitest";

import type { Happening } from "../types.ts";
import { watchedApp } from "./index.ts";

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
      .toEqual({ eventId: "e1", app: "gmail", accountId: "ca_1", itemId: "m1", subjectId: "t1", from: "Ana <ana@x.com>", title: "Offer", preview: "Hello there", at: Date.parse("2026-12-28T10:00:00Z"), bulk: false });
    expect(event({ id: "m2" })).toMatchObject({ itemId: "m2", subjectId: "m2", at: 50 });
    expect(event({ subject: "no id" })).toBeNull();
  });

  it("marks list mail as bulk", () => {
    const withHeader = (name: string, value: string) => event({ id: "m1", payload: { headers: [{ name, value }] } })!.bulk;
    expect(withHeader("List-Unsubscribe", "<mailto:x@y.com>")).toBe(true);
    expect(withHeader("List-Id", "<news.y.com>")).toBe(true);
    expect(withHeader("Precedence", "bulk")).toBe(true);
    expect(withHeader("Auto-Submitted", "auto-generated")).toBe(true);
    expect(withHeader("Auto-Submitted", "no")).toBe(false);
  });

  it("neverNews: list mail, no-reply, automatic answers and the person's own mail", () => {
    const own = ["me@x.com"];
    expect(mail.neverNews(happening(), own)).toBe(false);
    expect(mail.neverNews(happening({ bulk: true }), own)).toBe(true);
    expect(mail.neverNews(happening({ from: "No Reply <no-reply@shop.com>" }), own)).toBe(true);
    expect(mail.neverNews(happening({ from: "Me <ME@x.com>" }), own)).toBe(true);
    expect(mail.neverNews(happening({ from: "me@x.com" }), ["Me@X.com"], true)).toBe(true);
    for (const title of ["Automatic reply: Offer", "Auto-Reply: Offer", "Out of Office: Offer", "Out of office", "Abwesenheitsnotiz: Offer", "Automatische Antwort: Offer", "Réponse automatique : Offer", "Respuesta automática: Offer", "Resposta automática: Offer", "Risposta automatica: Offer", "Re: Automatic reply: Offer"]) {
      expect(mail.neverNews(happening({ title }), own), title).toBe(true);
      expect(mail.neverNews(happening({ title }), own, true), title).toBe(true);
    }
    expect(mail.neverNews(happening({ title: "Out of office plans for May" }), own)).toBe(false);
  });

  it("neverNews: an automated sender or list mail inside a followed conversation is news", () => {
    expect(mail.neverNews(happening({ from: "no-reply@shop.com" }), [], true)).toBe(false);
    expect(mail.neverNews(happening({ bulk: true }), [], true)).toBe(false);
  });
});
