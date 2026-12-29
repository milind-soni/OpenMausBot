import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  addressEntries, BatchAnswerError, calendarsFromData, createConnectedReads, emailsFromData, eventsFromData, messageFromData, outlookMessageFromData, outlookMessagesFromData, profileFromData, SourceError, threadFromData, ToolAnswerError, toolData,
} from "./connected-reads.ts";

const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`./testing/fixtures/${name}.json`, import.meta.url), "utf8"));

/** One relay that answers like Composio's multi-execute tool, from `answers` by tool slug. */
function relay(answers: Record<string, (args: Record<string, unknown>) => { successful: boolean; data?: unknown; data_preview?: unknown; error?: string }>) {
  const frames: Array<{ method: string; session?: string; slug?: string; args?: Record<string, unknown>; item?: Record<string, unknown> }> = [];
  let sessions = 0;
  const deps = {
    relay: async (payload: unknown, session: string | undefined) => {
      const frame = payload as { method: string; params?: { arguments?: { tools?: Array<Record<string, unknown>> } } };
      const item = frame.params?.arguments?.tools?.[0];
      frames.push({ method: frame.method, ...(session ? { session } : {}), ...(item ? { slug: String(item.tool_slug), args: item.arguments as Record<string, unknown>, item } : {}) });
      if (frame.method === "initialize") return { status: 200, bytes: new TextEncoder().encode("{}"), transportSessionId: `s-${++sessions}` };
      if (frame.method !== "tools/call") return { status: 202, bytes: new Uint8Array() };
      const response = answers[String(item!.tool_slug)]!(item!.arguments as Record<string, unknown>);
      const text = JSON.stringify({ successful: true, data: { results: [{ tool_slug: item!.tool_slug, response }] } });
      return { status: 200, bytes: new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: "omb-check-call", result: { content: [{ type: "text", text }] } })) };
    },
  };
  return { deps, frames };
}

describe("reading Composio's answers", () => {
  it("reads events, skipping resources and id-less entries, with https join links only", () => {
    const events = eventsFromData(fixture("composio-calendar-events"), { id: "primary", owned: true });
    expect(events.map((event) => [event.id, event.status])).toEqual([["demo-1", "confirmed"], ["weekly-2_20261017", "confirmed"], ["holiday", "confirmed"], ["gone", "cancelled"]]);
    expect(events[0]).toMatchObject({ title: "Supamaus demo with Jake", joinUrl: "https://meet.google.com/abc-defg-hij", ownedCalendar: true });
    expect(events[0]!.attendees.map((one) => one.email)).toEqual(["me@example.test", "jake@pin.example"]);
    expect(events[1]).toMatchObject({ seriesId: "weekly-2", selfDeclined: true, joinUrl: "https://zoom.us/j/1" });
    expect(events[2]).toMatchObject({ allDay: true });
  });

  it("takes a Teams link from an invite's description when the event has no conference link", () => {
    const teams = "https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=x";
    const [event] = eventsFromData({ items: [{ id: "teams-1", summary: "Vendor call", status: "confirmed", start: { dateTime: "2026-11-09T10:00:00Z" }, end: { dateTime: "2026-11-09T10:30:00Z" },
      description: `Microsoft Teams meeting. Join: <${teams}> Meeting ID: 123` }] }, { id: "primary", owned: true });
    expect(event).toMatchObject({ id: "teams-1", joinUrl: teams });
  });

  it("reads whether Gmail and Outlook mail is still unread, and says nothing when the answer did not", () => {
    expect(messageFromData({ messageId: "m-1", threadId: "t-1", labelIds: ["INBOX"] }).unread).toBe(false);
    expect(threadFromData({ messages: [{ messageId: "m-1", labelIds: ["UNREAD"] }, { messageId: "m-2", labelIds: [] }, { messageId: "m-3" }] }).map((message) => message.unread))
      .toEqual([true, false, undefined]);
    expect(outlookMessagesFromData({ value: [{ id: "o-1", isRead: false }, { id: "o-2", isRead: true }, { id: "o-3" }] }).map((message) => message.unread))
      .toEqual([true, false, undefined]);
    expect(outlookMessageFromData({ id: "o-1", isRead: true }).unread).toBe(false);
  });

  it("reads mail headers, profiles, single messages, threads and the calendar list", () => {
    const emails = emailsFromData(fixture("composio-gmail-fetch"));
    expect(emails.map((email) => [email.id, email.threadId, email.from, email.subject])).toEqual([
      ["important-1", "thread-important", "Ada <ada@example.test>", "Q3 numbers due Friday"],
      ["newsletter-1", "thread-news", "News <news@example.test>", "This week in tech"],
    ]);
    expect(emails[0]!.preview).toBe("Can you send the Q3 numbers by Friday? Thanks");
    expect(emails.map((email) => email.unread)).toEqual([true, undefined]);
    expect(profileFromData(fixture("composio-gmail-profile"))).toBe("admin@example.test");
    expect(messageFromData(fixture("composio-gmail-message"))).toMatchObject({ id: "m-1", threadId: "t-1", subject: "Q3 numbers" });
    expect(threadFromData(fixture("composio-gmail-thread")).map((message) => message.from)).toEqual(["ada@pin.example", "omkar@example.test"]);
    expect(calendarsFromData(fixture("composio-calendar-list")).filter((calendar) => calendar.read).map((calendar) => calendar.id))
      .toEqual(["admin@example.test", "team@group.calendar.google.com", "ada@example.test"]);
  });

  it("an answer of another shape is an error, never an empty list", () => {
    expect(() => emailsFromData({ items: [] })).toThrow("no message list");
    expect(() => eventsFromData({ messages: [] }, { id: "primary", owned: true })).toThrow("no event list");
    expect(() => emailsFromData({ messages: [{ subject: "no id" }] })).toThrow("none of the Gmail messages could be read");
    expect(() => toolData("GMAIL_FETCH_EMAILS", { result: { content: [{ type: "text", text: "<html>" }] } })).toThrow("not JSON");
    expect(emailsFromData({ messages: [] })).toEqual([]);
  });
});

describe("a check's reads", () => {
  it("share one connected-apps session, page through mail newest first, and never name an account", async () => {
    const pages: Record<string, unknown> = {
      first: { messages: [{ messageId: "a", threadId: "ta", messageTimestamp: "2026-10-22T08:00:00Z", sender: "A <a@x.test>", subject: "A" }], nextPageToken: "p2" },
      p2: { messages: [{ messageId: "b", threadId: "tb", messageTimestamp: "2026-10-22T09:00:00Z", sender: "B <b@x.test>", subject: "B" }] },
    };
    const { deps, frames } = relay({
      GMAIL_FETCH_EMAILS: (args) => ({ successful: true, data: pages[String(args.page_token ?? "first")] }),
      GMAIL_GET_PROFILE: () => ({ successful: true, data: { emailAddress: "Me@X.test" } }),
    });
    const session = createConnectedReads(deps).session();
    expect(await session.address()).toBe("me@x.test");
    const read = await session.emails(Date.parse("2026-10-22T00:00:00Z"), 10);
    expect(read).toMatchObject({ more: false });
    expect(read.emails.map((email) => email.id)).toEqual(["b", "a"]);
    expect(frames.filter((frame) => frame.method === "initialize")).toHaveLength(1);
    expect(new Set(frames.filter((frame) => frame.method === "tools/call").map((frame) => frame.session))).toEqual(new Set(["s-1"]));
    for (const frame of frames.filter((one) => one.item)) expect(Object.keys(frame.item!).sort()).toEqual(["arguments", "tool_slug"]);
    expect(frames.find((frame) => frame.slug === "GMAIL_FETCH_EMAILS")!.args!.query).toContain("in:inbox after:");
  });

  it("says more mail waits beyond the limit", async () => {
    const messages = Array.from({ length: 5 }, (_, index) => ({ messageId: `m${index}`, threadId: `t${index}`, messageTimestamp: `2026-10-22T0${index}:00:00Z`, sender: "x@y.test", subject: "s" }));
    const { deps } = relay({ GMAIL_FETCH_EMAILS: () => ({ successful: true, data: { messages } }) });
    const read = await createConnectedReads(deps).session().emails(0, 3);
    expect(read.more).toBe(true);
    expect(read.emails.map((email) => email.id)).toEqual(["m4", "m3", "m2"]);
  });

  it("reads mail in smaller pages when the connected-apps service sends a page back shortened", async () => {
    const messages = Array.from({ length: 30 }, (_, index) => ({ messageId: `m${index}`, threadId: `t${index}`, messageTimestamp: new Date(Date.UTC(2026, 9, 22, 0, index)).toISOString(), sender: "x@y.test", subject: "s" }));
    // Like the real service: an answer past its size limit comes back as a short preview with no data.
    const { deps, frames } = relay({
      GMAIL_FETCH_EMAILS: (args) => {
        const size = Number(args.max_results);
        const start = Number(args.page_token ?? 0);
        const page = messages.slice(start, start + size);
        if (size > 10) return { successful: true, data_preview: { messages: [...page.slice(0, 2), `...${page.length - 2} more items`] } };
        return { successful: true, data: { messages: page, ...(start + size < messages.length ? { nextPageToken: String(start + size) } : {}) } };
      },
    });
    const read = await createConnectedReads(deps).session().emails(0, 100);
    expect(read).toMatchObject({ more: false });
    expect(read.emails).toHaveLength(30);
    expect(frames.filter((frame) => frame.slug === "GMAIL_FETCH_EMAILS").every((frame) => Number(frame.args!.max_results) <= 50)).toBe(true);
  });

  it("asking again at a smaller size does not use up the pages a read may take", async () => {
    const messages = Array.from({ length: 90 }, (_, index) => ({ messageId: `m${index}`, threadId: `t${index}`, messageTimestamp: new Date(Date.UTC(2026, 9, 22, 0, index)).toISOString(), sender: "x@y.test", subject: "s" }));
    // Four whole pages of 20, then the next page comes back shortened at 20 and at 10, and whole at 5.
    const { deps, frames } = relay({
      GMAIL_FETCH_EMAILS: (args) => {
        const size = Number(args.max_results);
        const start = Number(args.page_token ?? 0);
        const page = messages.slice(start, start + size);
        if (start >= 80 && size > 5) return { successful: true, data_preview: { messages: [...page.slice(0, 2), `...${page.length - 2} more items`] } };
        return { successful: true, data: { messages: page, ...(start + size < messages.length ? { nextPageToken: String(start + size) } : {}) } };
      },
    });
    const read = await createConnectedReads(deps).session().emails(0, 100);
    expect(frames.filter((frame) => frame.slug === "GMAIL_FETCH_EMAILS").map((frame) => Number(frame.args!.max_results))).toEqual([20, 20, 20, 20, 20, 10, 5, 5]);
    expect(read).toMatchObject({ more: false });
    expect(read.emails).toHaveLength(90);
  });

  it("a shortened answer is an error that says so, never an empty list", async () => {
    const { deps } = relay({ GMAIL_FETCH_EMAILS: () => ({ successful: true, data_preview: { messages: ["...50 more items"] } }) });
    const mail = await createConnectedReads(deps).session().emails(0, 5).catch((error: unknown) => error);
    expect(mail).toMatchObject({ app: "gmail", signedOut: false });
    expect((mail as Error).message).toMatch(/too large/);
  });

  it("names the app that failed, and whether reconnecting fixes it", async () => {
    const { deps } = relay({
      GMAIL_FETCH_EMAILS: () => ({ successful: false, error: "Connected account is not ACTIVE: token expired" }),
      GOOGLECALENDAR_LIST_CALENDARS: () => ({ successful: false, error: "Backend error 500" }),
    });
    const session = createConnectedReads(deps).session();
    const mail = await session.emails(0, 5).catch((error: unknown) => error);
    expect(mail).toBeInstanceOf(SourceError);
    expect(mail).toMatchObject({ app: "gmail", signedOut: true });
    const calendar = await session.events(0, 1).catch((error: unknown) => error);
    expect(calendar).toMatchObject({ app: "googlecalendar", signedOut: false });
  });

  it("names the account the host chose for an app with several, asking once per session, and says so when it fails", async () => {
    const { deps, frames } = relay({
      GMAIL_GET_PROFILE: () => ({ successful: true, data: { emailAddress: "new@x.test" } }),
      GMAIL_FETCH_EMAILS: () => ({ successful: false, error: "Backend error 500" }),
      GOOGLECALENDAR_LIST_CALENDARS: () => ({ successful: true, data: { items: [] } }),
      GOOGLECALENDAR_EVENTS_LIST: () => ({ successful: true, data: { items: [] } }),
    });
    let asked = 0;
    const session = createConnectedReads({ ...deps, accounts: async () => { asked += 1; return { gmail: "ca_newest" }; } }).session();
    expect(await session.address()).toBe("new@x.test");
    const mail = await session.emails(0, 5).catch((error: unknown) => error);
    expect(mail).toMatchObject({ app: "gmail", signedOut: false, severalAccounts: true });
    await session.events(0, 1);
    expect(asked).toBe(1);
    for (const frame of frames.filter((one) => one.slug?.startsWith("GMAIL_"))) expect(frame.item!.account).toBe("ca_newest");
    for (const frame of frames.filter((one) => one.slug?.startsWith("GOOGLECALENDAR_"))) expect(frame.item).not.toHaveProperty("account");
  });

  it("looks nothing up once the caller has: it names the only account the caller found, and is not told apart from others when it fails", async () => {
    const refused = () => ({ successful: false, error: "Backend error 500" });
    const { deps, frames } = relay({ GMAIL_GET_PROFILE: refused, GOOGLECALENDAR_LIST_CALENDARS: refused, OUTLOOK_LIST_MESSAGES: () => ({ successful: true, data: { value: [] } }) });
    const accounts = async () => { throw new Error("asked for the accounts"); };
    const session = createConnectedReads({ ...deps, accounts, fallbackAccounts: () => ({ outlook: "ca_fallback" }) })
      .session("bot-1", { gmail: "ca_named" }, { gmail: "ca_named", googlecalendar: "ca_only" });
    expect(await session.address().catch((error: unknown) => error)).toMatchObject({ app: "gmail", severalAccounts: true });
    expect(await session.events(0, 1).catch((error: unknown) => error)).toMatchObject({ app: "googlecalendar", severalAccounts: false });
    await session.outlookEmails(0, 1);
    expect(frames.filter((one) => one.slug).map((one) => one.item!.account)).toEqual(["ca_named", "ca_only", undefined]);
  });

  it("asks again for the account after a failed lookup, and a relay error is not blamed on the named account", async () => {
    const { deps, frames } = relay({ GMAIL_GET_PROFILE: () => ({ successful: true, data: { emailAddress: "new@x.test" } }) });
    let asked = 0;
    const accounts = async () => {
      asked += 1;
      if (asked === 1) throw new Error("inventory down");
      return { gmail: "ca_newest" };
    };
    let broken = false;
    const session = createConnectedReads({ ...deps, accounts, relay: async (payload, transport) =>
      broken ? { status: 502, bytes: new Uint8Array() } : deps.relay(payload, transport) }).session();
    expect(await session.address()).toBe("new@x.test");
    expect(await session.address()).toBe("new@x.test");
    expect(asked).toBe(2);
    expect(frames.filter((one) => one.slug === "GMAIL_GET_PROFILE").map((one) => one.item!.account)).toEqual([undefined, "ca_newest"]);
    broken = true;
    const error = await session.address().catch((caught: unknown) => caught);
    expect(error).toMatchObject({ app: "gmail", severalAccounts: false });
  });

  it("names the fallback account while the lookup fails, and still asks again on the next read", async () => {
    const { deps, frames } = relay({
      GMAIL_GET_PROFILE: () => ({ successful: true, data: { emailAddress: "old@x.test" } }),
      GOOGLECALENDAR_LIST_CALENDARS: () => ({ successful: true, data: { items: [] } }),
      GOOGLECALENDAR_EVENTS_LIST: () => ({ successful: true, data: { items: [] } }),
    });
    let asked = 0;
    const accounts = async () => {
      asked += 1;
      if (asked === 1) throw new Error("inventory down");
      return { gmail: "ca_older", googlecalendar: "ca_cal_newest" };
    };
    const session = createConnectedReads({ ...deps, accounts, fallbackAccounts: () => ({ gmail: "ca_older" }) }).session("bot-1");
    expect(await session.address()).toBe("old@x.test");
    await session.events(0, 1);
    expect(asked).toBe(2);
    expect(frames.filter((one) => one.slug === "GMAIL_GET_PROFILE").map((one) => one.item!.account)).toEqual(["ca_older"]);
    for (const frame of frames.filter((one) => one.slug?.startsWith("GOOGLECALENDAR_"))) expect(frame.item!.account).toBe("ca_cal_newest");
  });

  it("names one account for every request of a calendar or mail read, even when the lookup recovers part-way", async () => {
    const { deps, frames } = relay({
      GOOGLECALENDAR_LIST_CALENDARS: () => ({ successful: true, data: { items: [{ id: "team@group.calendar.google.com", selected: true, accessRole: "reader" }] } }),
      GOOGLECALENDAR_EVENTS_LIST: () => ({ successful: true, data: { items: [] } }),
      GMAIL_FETCH_EMAILS: (args) => ({ successful: true, data: { messages: [], ...(args.page_token ? {} : { nextPageToken: "page-2" }) } }),
    });
    let asked = 0;
    const accounts = async () => {
      asked += 1;
      if (asked === 1 || asked === 3) throw new Error("inventory down");
      return { gmail: "ca_mail_new", googlecalendar: "ca_cal_new" };
    };
    const session = createConnectedReads({ ...deps, accounts, fallbackAccounts: () => ({ gmail: "ca_mail_old", googlecalendar: "ca_cal_old" }) }).session("bot-1");
    await session.events(0, 1);
    const calendar = frames.filter((one) => one.slug?.startsWith("GOOGLECALENDAR_"));
    expect(calendar.map((one) => one.slug)).toEqual(["GOOGLECALENDAR_LIST_CALENDARS", "GOOGLECALENDAR_EVENTS_LIST", "GOOGLECALENDAR_EVENTS_LIST"]);
    for (const frame of calendar) expect(frame.item!.account).toBe("ca_cal_old");
    await session.events(0, 1);
    expect(frames.filter((one) => one.slug?.startsWith("GOOGLECALENDAR_")).slice(3).map((one) => one.item!.account)).toEqual(["ca_cal_new", "ca_cal_new", "ca_cal_new"]);
    asked = 2;
    const fresh = createConnectedReads({ ...deps, accounts, fallbackAccounts: () => ({ gmail: "ca_mail_old", googlecalendar: "ca_cal_old" }) }).session("bot-1");
    await fresh.emails(0, 5);
    expect(frames.filter((one) => one.slug === "GMAIL_FETCH_EMAILS").map((one) => one.item!.account)).toEqual(["ca_mail_old", "ca_mail_old"]);
  });

  it("gives up on an account lookup that outlasts the read's time limit, and asks again on the next read", async () => {
    const { deps, frames } = relay({ GMAIL_GET_PROFILE: () => ({ successful: true, data: { emailAddress: "new@x.test" } }) });
    let asked = 0;
    const accounts = () => {
      asked += 1;
      return asked === 1 ? new Promise<never>(() => {}) : Promise.resolve({ gmail: "ca_newest" });
    };
    const session = createConnectedReads({ ...deps, accounts, readTimeoutMs: 50 }).session();
    const error = await session.address().catch((caught: unknown) => caught);
    expect(error).toMatchObject({ app: "gmail", message: expect.stringMatching(/did not answer within/) });
    expect(await session.address()).toBe("new@x.test");
    expect(asked).toBe(2);
    expect(frames.filter((one) => one.slug === "GMAIL_GET_PROFILE").map((one) => one.item!.account)).toEqual(["ca_newest"]);
  });

  it("reads Outlook inbox messages and single messages with preview, conversation id, and shortened-page fallback", async () => {
    const messages = [
      { id: "o1", conversationId: "conv-1", receivedDateTime: "2026-10-22T08:00:00Z", from: { emailAddress: { name: "Ada", address: "ada@x.test" } }, subject: "First", bodyPreview: "Can you review?", webLink: "https://outlook.office365.com/owa/?ItemID=o1" },
      { id: "o2", conversationId: "conv-2", receivedDateTime: "2026-10-22T09:00:00Z", from: { emailAddress: { address: "bob@x.test" } }, subject: "Second", bodyPreview: "Latest update" },
    ];
    expect(outlookMessagesFromData({ value: messages }).map((m) => [m.id, m.threadId, m.from, m.preview, m.app])).toEqual([
      ["o2", "conv-2", "bob@x.test", "Latest update", "outlook"],
      ["o1", "conv-1", "Ada <ada@x.test>", "Can you review?", "outlook"],
    ]);
    expect(outlookMessageFromData(messages[0])).toMatchObject({ id: "o1", threadId: "conv-1", from: "Ada <ada@x.test>", preview: "Can you review?", app: "outlook", link: "https://outlook.office365.com/owa/?ItemID=o1" });
    expect(outlookMessageFromData(messages[1]).link).toBeUndefined();

    const { deps, frames } = relay({
      OUTLOOK_LIST_MESSAGES: (args) => {
        if (Number(args.top) > 10) return { successful: true, data_preview: { value: ["...too many"] } };
        return { successful: true, data: { value: messages } };
      },
      OUTLOOK_GET_MESSAGE: (args) => (args.message_id === "gone"
        ? { successful: false, error: "Requested entity was not found." }
        : { successful: true, data: messages[0] }),
    });
    const session = createConnectedReads(deps).session();
    const { emails: list, more } = await session.outlookEmails(Date.parse("2026-10-22T00:00:00Z"), 20);
    expect([list.map((m) => m.id), more]).toEqual([["o2", "o1"], false]);
    expect(frames.filter((one) => one.slug === "OUTLOOK_LIST_MESSAGES").map((one) => Number(one.args!.top))).toEqual([20, 10]);
    expect(await session.outlookMessage("o1")).toMatchObject({ id: "o1", app: "outlook" });
    expect(await session.outlookMessage("gone")).toBeNull();
    const outlookReads = frames.filter((one) => one.slug?.startsWith("OUTLOOK_"));
    expect(outlookReads.length).toBeGreaterThan(0);
    expect(outlookReads.every((one) => (one.args!.select as string[]).includes("webLink"))).toBe(true);
  });

  it("reads a whole message with its headers, and one without text or headers as empty", async () => {
    const encoded = Buffer.from("See you Friday").toString("base64url");
    const headers = [{ name: "List-Id", value: "<news>" }];
    const { deps, frames } = relay({
      GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID: ({ message_id: id }) => (id === "gone" ? { successful: false, error: "Requested entity was not found." }
        : { successful: true, data: id === "picture" ? { messageId: "picture" } : { messageId: "m1", payload: { mimeType: "text/plain", body: { data: encoded }, headers } } }),
      OUTLOOK_GET_MESSAGE: ({ message_id: id }) => (id === "gone" ? { successful: false, error: "Requested entity was not found." }
        : { successful: true, data: { id, body: { content: "<p>Hi</p>" }, internetMessageHeaders: headers } }),
    });
    const session = createConnectedReads(deps).session();
    expect(await session.gmailMail("m1")).toEqual({ body: "See you Friday", headers });
    expect(await session.gmailMail("picture")).toEqual({ body: "", headers: [] });
    expect(await session.outlookMail("o1")).toEqual({ body: "<p>Hi</p>", headers });
    expect(frames.at(-1)!.args!.select).toContain("internetMessageHeaders");
    expect([await session.gmailMail("gone"), await session.outlookMail("gone")]).toEqual([null, null]);
  });

  it("reads who an email went to from its headers only, and is null when it is gone", async () => {
    const headers = [
      { name: "From", value: "Dana <dana@x.com>" }, { name: "reply-to", value: "offers@x.com" }, { name: "To", value: "\"Me, Myself\" <me@x.com>, bo@x.com" },
      { name: "To", value: "eve@x.com" }, { name: "CC", value: "Li <li@x.com>" }, { name: "Subject", value: "Offer" },
    ];
    const { deps, frames } = relay({
      GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID: ({ message_id: id }) => (id === "gone" ? { successful: false, error: "Requested entity was not found." }
        : { successful: true, data: { messageId: id, to: "evil@y.com", messageText: "Reply to: evil@y.com", payload: { headers: id === "bare" ? [] : headers } } }),
    });
    const session = createConnectedReads(deps).session("b1", { gmail: "ca_1" });
    expect(await session.replyHeaders("m1")).toEqual({ from: "Dana <dana@x.com>", replyTo: "offers@x.com", to: ["\"Me, Myself\" <me@x.com>", "bo@x.com", "eve@x.com"], cc: ["Li <li@x.com>"], subject: "Offer" });
    expect(frames.at(-1)!.args).toMatchObject({ message_id: "m1", format: "metadata" });
    expect(await session.replyHeaders("gone")).toBeNull();
    await expect(session.replyHeaders("bare")).rejects.toThrow("no sender");
  });

  it("reads the addresses a person sends from, and splits address lines as mail does", async () => {
    const { deps, frames } = relay({ GMAIL_LIST_SEND_AS: () => ({ successful: true, data: { sendAs: [{ sendAsEmail: "me@x.com", isPrimary: true }, { sendAsEmail: "sales@x.com", signature: "x" }, {}] } }) });
    expect(await createConnectedReads(deps).session("b1", { gmail: "ca_1" }).sendAs()).toEqual(["me@x.com", "sales@x.com"]);
    expect(frames.at(-1)!.item).toMatchObject({ tool_slug: "GMAIL_LIST_SEND_AS", account: "ca_1" });
    expect(addressEntries(String.raw`"x \", evil@y.com, \" y" <bo@x.com>, li@x.com`)).toEqual([String.raw`"x \", evil@y.com, \" y" <bo@x.com>`, "li@x.com"]);
    expect(addressEntries('"open, evil@y.com')).toEqual(['"open, evil@y.com']);
  });

  it("tells an error of one tool from one of the whole call", () => {
    const answer = (body: unknown) => () => toolData("T", { result: { content: [{ type: "text", text: JSON.stringify(body) }] } });
    expect(answer({ successful: false, error: "no" })).toThrow(BatchAnswerError);
    expect(answer({ successful: true, data: { results: [{ tool_slug: "T", response: { successful: false, error: "no" } }] } })).not.toThrow(BatchAnswerError);
    // As a call with one tool really comes back: the failure of the tool is said at the top as well.
    const failed = { successful: false, error: "1 of 1 tools failed", data: { results: [{ tool_slug: "T", response: { successful: false, error: "Invalid thread" } }] } };
    for (const isError of [false, true]) {
      const thrown = (() => { try { return toolData("T", { result: { isError, content: [{ type: "text", text: JSON.stringify(failed) }] } }); } catch (error) { return error; } })();
      expect(thrown).toMatchObject({ message: "Invalid thread" });
      expect(thrown).toBeInstanceOf(ToolAnswerError);
      expect(thrown).not.toBeInstanceOf(BatchAnswerError);
    }
    // An error of the whole call that the tool's own result does not explain covers it too.
    expect(answer({ successful: false, error: "no", data: { results: [{ tool_slug: "T", response: { successful: true, data: {} } }] } })).toThrow(BatchAnswerError);
    expect(() => toolData("T", { result: { isError: true, content: [{ type: "text", text: "down" }] } })).toThrow("down");
  });

  it("does not take a thread with a message it cannot read for whole", async () => {
    const { deps } = relay({ GMAIL_FETCH_MESSAGE_BY_THREAD_ID: () => ({ successful: true, data: { messages: [{ messageId: "a", messageTimestamp: "2026-10-22T08:00:00Z" }, { subject: "no id" }] } }) });
    expect((await createConnectedReads(deps).session().gmailThread("t1", 0)).whole).toBe(false);
  });

  it("reads on in Outlook when only a smaller page fits, up to what was asked for", async () => {
    const all = Array.from({ length: 30 }, (_, i) => ({ id: `o${i}`, receivedDateTime: new Date(Date.UTC(2026, 9, 22, 8, 0, -i)).toISOString() }));
    const { deps, frames } = relay({
      OUTLOOK_LIST_MESSAGES: ({ top, received_date_time_le: until = "9" }) => (Number(top) > 10 ? { successful: true, data_preview: { value: ["...too many"] } }
        : { successful: true, data: { value: all.filter((one) => one.receivedDateTime <= String(until)).slice(0, Number(top)) } }),
    });
    const session = createConnectedReads(deps).session();
    const some = await session.outlookEmails(0, 25);
    expect([some.emails.map(({ id }) => id), some.more]).toEqual([all.slice(0, 25).map(({ id }) => id), true]);
    expect(frames.filter((one) => one.slug === "OUTLOOK_LIST_MESSAGES").map((one) => one.args!.top)).toEqual([25, 12, 6, 6, 6, 6, 6]);
    const cut = await session.outlookEmails(0, 28);
    expect([cut.emails.length, cut.more]).toEqual([28, true]);
    const whole = await session.outlookEmails(0, 40);
    expect([whole.emails.length, whole.more]).toEqual([30, false]);
  });

  it("reads mail up to a time, and Outlook's sent folder, saying when more may wait", async () => {
    const { deps, frames } = relay({
      GMAIL_FETCH_EMAILS: () => ({ successful: true, data: { messages: [] } }),
      OUTLOOK_LIST_MESSAGES: () => ({ successful: true, data: { value: [{ id: "o1", receivedDateTime: "2026-10-22T08:00:00Z" }] } }),
    });
    const session = createConnectedReads(deps).session();
    await session.emails(10_000, 5, 20_500);
    expect(frames.at(-1)!.args!.query).toBe("in:inbox after:10 before:21 -category:promotions -category:social");
    expect((await session.outlookFolder("sentitems", 0, 1, 5_000)).more).toBe(true);
    expect(frames.at(-1)!.args).toMatchObject({ folder: "sentitems", received_date_time_le: "1970-01-01T00:00:05.000Z" });
    expect((await session.outlookFolder("inbox", 0, 2)).more).toBe(false);
    expect(frames.at(-1)!.args).not.toHaveProperty("received_date_time_le");
  });

  it("says which messages of a thread are drafts or sent, with their headers", async () => {
    const headers = [{ name: "Auto-Submitted", value: "auto-replied" }];
    const { deps } = relay({
      GMAIL_FETCH_MESSAGE_BY_THREAD_ID: () => ({ successful: true, data: { messages: [{ messageId: "a", labelIds: ["SENT"], sender: "me@x.test", payload: { headers } }, { messageId: "b", labelIds: ["DRAFT"], sender: "me@x.test" }] } }),
    });
    const { messages, whole } = await createConnectedReads(deps).session().gmailThread("t1", 9_000);
    expect([messages.map(({ id, sent, draft, headers: found }) => [id, sent, draft, found]), whole]).toEqual([[["a", true, undefined, headers], ["b", undefined, true, undefined]], true]);
  });

  describe("a long Gmail thread", () => {
    type Answer = ReturnType<Parameters<typeof relay>[0][string]>;
    const page = (ids: string[], next?: string): Answer => ({ successful: true, data: { messages: ids.map((messageId) => ({ messageId, threadId: "t1" })), ...(next ? { nextPageToken: next } : {}) } });
    async function thread(pages: (token: unknown) => Answer) {
      const { deps, frames } = relay({ GMAIL_FETCH_MESSAGE_BY_THREAD_ID: ({ page_token: token }) => pages(token) });
      const { messages, whole } = await createConnectedReads(deps).session("b", { gmail: "ca_1" }).gmailThread("t1", 9_000);
      return { ids: messages.map((one) => one.id), whole, asked: frames.filter((frame) => frame.slug).map((frame) => frame.args!.page_token) };
    }

    it("is read page by page to its end", async () => {
      expect(await thread((token) => (token === undefined ? page(["a", "b"], "2") : token === "2" ? page([], "3") : page(["b", "c"])))).toEqual({ ids: ["a", "b", "c"], whole: true, asked: [undefined, "2", "3"] });
    });

    it.each<[string, (token: unknown) => Answer]>([
      ["a page failed", (token) => (token ? { successful: false, error: "503" } : page(["a"], "2"))],
      ["a page came without its messages", (token) => (token ? { successful: true, data: {} } : page(["a"], "2"))],
      ["a page repeats", () => page(["a"], "2")],
      ["there is no end", (token) => page(["a"], `${Number(token ?? 0) + 1}`)],
    ])("is not whole when %s", async (_what, pages) => {
      const { ids, whole, asked } = await thread(pages);
      expect([ids, whole]).toEqual([["a"], false]);
      expect(asked.length).toBeLessThan(50);
    });

    it("fails when nothing of it could be read", async () => {
      await expect(thread(() => ({ successful: false, error: "503" }))).rejects.toThrow("503");
    });

    /** One the service cannot give, in a mailbox with this many other messages since. */
    async function large(others: number, more: { messages?: unknown[]; message?: (id: unknown) => Answer; size?: number } = {}) {
      const box = () => [...more.messages ?? [], ...Array.from({ length: others }, (_, i) => ({ messageId: `o${i}`, threadId: "t2" })), { messageId: "new", threadId: "t1" }, { messageId: "spam", threadId: "t1" }];
      const { deps, frames } = relay({
        GMAIL_FETCH_MESSAGE_BY_THREAD_ID: () => ({ successful: true, data_preview: {} }),
        GMAIL_FETCH_EMAILS: ({ page_token: token, max_results: size }) => {
          if (Number(size) > (more.size ?? 500)) return { successful: true, data_preview: {} };
          const from = Number(token ?? 0), to = from + Number(size);
          return { successful: true, data: { messages: box().slice(from, to), ...(to < box().length ? { nextPageToken: String(to) } : {}) } };
        },
        GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID: ({ message_id: id }) => more.message?.(id) ?? { successful: true, data: { messageId: id, threadId: "t1", labelIds: [id === "spam" ? "SPAM" : "SENT"], sender: "a@x.test" } },
      });
      const { messages, whole } = await createConnectedReads(deps).session("b", { gmail: "ca_1" }).gmailThread("t1", 9_000);
      return { found: messages.map(({ id, sent }) => [id, sent]), whole, frames };
    }

    it("that is too large to come back is looked up in the whole mailbox, Spam and Trash too, however much came since", async () => {
      const { found, whole, frames } = await large(1_300);
      expect([found, whole]).toEqual([[["new", true], ["spam", undefined]], true]);
      const lists = frames.filter((frame) => frame.slug === "GMAIL_FETCH_EMAILS");
      // Three pages, and the newest once more at the end.
      expect(lists.map((frame) => frame.args!.page_token)).toEqual([undefined, "500", "1000", undefined]);
      // Only a list of ids is sure to leave nothing out.
      expect(lists[0]!.args).toMatchObject({ query: "in:anywhere -in:drafts after:9", ids_only: true, include_spam_trash: true });
      expect(frames.at(-2)!.args).toMatchObject({ format: "metadata" });
      expect((await large(1_300, { size: 200 })).whole).toBe(true);
    });

    it("that is too large to come back is not whole when more of it came while it was read", async () => {
      const messages: unknown[] = [];
      const arrives = (threadId?: string) => (id: unknown) => {
        if (id === "new") messages.unshift({ messageId: "late", ...(threadId ? { threadId } : {}) });
        return undefined!;
      };
      expect((await large(700, { messages, message: arrives("t1") })).whole).toBe(false);
      messages.length = 0;
      expect((await large(700, { messages, message: arrives("t2") })).whole).toBe(true);
    });

    it.each<[string, Parameters<typeof large>]>([
      ["a listed message has no id", [0, { messages: [{ threadId: "t1" }] }]],
      ["a listed message does not say its conversation", [0, { messages: [{ messageId: "x" }] }]],
      ["one of its messages cannot be read", [0, { message: (id) => (id === "spam" ? { successful: false, error: "503" } : undefined!) }]],
      ["more came since than can be looked through", [50_000]],
    ])("that is too large to come back is not whole when %s", async (_what, given) => {
      expect((await large(...given)).whole).toBe(false);
    });
  });
});
