import { describe, expect, it, vi } from "vitest";

import type { EmailDraftCardData } from "../shared/email-draft.ts";
import type { ConnectorCall } from "../shared/outbound.ts";
import { createDraftGuard, createEmailDraftPresses, createEmailDraftRoutes, DraftRefused, showDraftAnswer, showDraftCard, type DraftCardStore, type DraftConnection } from "./email-draft-card.ts";
import type { RequestAuth } from "./request-auth.ts";
import type { RouteContext } from "./routes/table.ts";
import type { Message } from "./store.ts";

// The person changes where a draft goes from: it is saved in the new account first, then removed from the old one.
const auth = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;
const WORK = { account: "ca_work", name: "me@work.com" }, HOME = { account: "ca_home", name: "me@home.com" };
const base = { to: ["ana@x.com", "ben@x.com"], cc: ["cy@x.com"], bcc: [], subject: "Launch", body: "Hi both,\nready." };
const edited = { ...base, subject: "Launch (final)" };
const card = (more: Partial<EmailDraftCardData> = {}): EmailDraftCardData => ({ app: "gmail", draftId: "d1", botId: "bot-1", ...base, threadId: "th-1", account: "ca_work", url: "https://mail.google.com/old", from: { ...WORK, others: [HOME] }, ...more });

function setup(given: { card?: Partial<EmailDraftCardData>; held?: Record<string, unknown>; payload?: Record<string, unknown>; fails?: (slug: string) => unknown; refuses?: string; refusesAt?: string; downAt?: string; accounts?: typeof WORK[] | "down"; message?: Record<string, unknown>; gate?: Promise<void> } = {}) {
  const rows: Message[] = [];
  const store: DraftCardStore = {
    messagesFor: () => rows,
    appendMessage: (_thread, message) => { const row = { ...message, id: `m-${rows.length + 1}`, at: 1 } as Message; rows.push(row); return row; },
    patchMessage: (_thread, id, patch) => { const at = rows.findIndex((one) => one.id === id); return at < 0 ? null : (rows[at] = { ...rows[at]!, ...patch }); },
  };
  const row = showDraftCard(store, "t1", card(given.card))!, ran: ConnectorCall[] = [], chosen: string[] = [], shownAt: Record<string, EmailDraftCardData> = {};
  let held: Record<string, unknown> = base;
  const connection: DraftConnection = { ok: true, relay: async (payload, _session, _signal, beforeSend) => {
    const frame = payload as { id?: string; method: string; params?: { arguments?: { tools?: { tool_slug: string; account?: string; arguments: Record<string, unknown> }[] } } };
    const tool = frame.method === "tools/call" ? frame.params!.arguments!.tools![0]! : undefined;
    let response: Record<string, unknown> = {};
    if (tool) {
      await given.gate;
      if (tool.tool_slug === given.downAt) throw new Error("unreachable");
      beforeSend?.();
      if (tool.tool_slug === given.refusesAt) throw new DraftRefused({ error: "not allowed any more" });
      ran.push({ slug: tool.tool_slug, arguments: tool.arguments, ...(tool.account ? { account: tool.account } : {}) });
      shownAt[tool.tool_slug] = structuredClone(rows[0]!.emailDraft!);
      const error = given.fails?.(tool.tool_slug);
      if (tool.tool_slug === "GMAIL_UPDATE_DRAFT") held = { ...held, ...edited };
      const now = { ...held, ...given.held } as typeof base;
      const message = { messageText: now.body, payload: { mimeType: "text/plain", headers: [["To", now.to.join(", ")], ["Cc", now.cc.join(", ")], ["Subject", now.subject]].map(([name, value]) => ({ name, value })), ...given.payload }, ...given.message };
      response = error ? { successful: false, error, data: null } : { successful: true, data: tool.tool_slug === "GMAIL_GET_DRAFT" ? { id: "d1", message } : tool.tool_slug === "GMAIL_CREATE_EMAIL_DRAFT" ? { id: "d2", message: { id: "m2", threadId: "th-2" }, display_url: "https://mail.google.com/new" } : { id: "d1" } };
    }
    const text = JSON.stringify({ successful: true, data: { results: [{ index: 0, tool_slug: tool?.tool_slug, response }] } });
    return { status: 200, transportSessionId: "s", bytes: new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: tool ? { content: [{ type: "text", text }] } : {} })) };
  } };
  const presses = createEmailDraftPresses({
    store, guard: createDraftGuard(), sees: () => true, inRoom: () => false, mayChat: () => true,
    connection: async (_auth, _bot, calls) => (calls.some((call) => call.slug === given.refuses) ? { ok: false, refusal: { error: "not allowed" } } : connection),
    accounts: async () => { if (given.accounts === "down") throw new Error("down"); return given.accounts ?? [WORK, HOME]; }, chosen: (_bot, _thread, { account }) => { chosen.push(account); },
  }), route = createEmailDraftRoutes(presses);
  const press = async (body: object) => {
    const sent: { status?: number; body?: { errorKey?: string; errorParams?: unknown; error?: string } } = {};
    await route({
      req: {}, res: {}, path: "/api/email-draft", method: "POST", auth, url: new URL("http://x/api/email-draft"), readBody: async () => ({ threadId: "t1", messageId: row.id, ...body }),
      json: (_res: unknown, status: number, value: unknown) => { Object.assign(sent, { status, body: value }); },
    } as unknown as RouteContext);
    return sent;
  };
  return { press, move: (more: object = {}) => press({ action: "from", account: "ca_home", base, draft: base, ...more }), ran, chosen, shownAt, rows, store, now: () => rows[0]!.emailDraft! };
}

describe("changing where a draft goes from", () => {
  it("saves it in the new account first, then removes it from the old one, and counts as the choice", async () => {
    const w = setup();
    expect(await w.move()).toMatchObject({ status: 200, body: { ok: true } });
    expect(w.ran.map((call) => [call.slug, call.account])).toEqual([["GMAIL_GET_DRAFT", "ca_work"], ["GMAIL_CREATE_EMAIL_DRAFT", "ca_home"], ["GMAIL_DELETE_DRAFT", "ca_work"]]);
    expect(w.ran[1]!.arguments).toEqual({ user_id: "me", recipient_email: "ana@x.com", extra_recipients: ["ben@x.com"], cc: ["cy@x.com"], bcc: [], subject: "Launch", body: base.body, is_html: false, include_signature: false });
    expect(w.ran[2]!.arguments).toEqual({ user_id: "me", draft_id: "d1" });
    expect(w.shownAt.GMAIL_DELETE_DRAFT).toMatchObject({ draftId: "d2", account: "ca_home" });
    expect(w.now()).toEqual(card({ draftId: "d2", account: "ca_home", threadId: "th-2", url: "https://mail.google.com/new", from: { ...HOME, others: [WORK] }, moved: ["d1"] }));
    expect(w.chosen).toEqual(["ca_home"]);
  });

  it("then sends the new one, never the old", async () => {
    const w = setup();
    await w.move();
    expect(await w.press({ action: "send", draftId: "d1", base })).toMatchObject({ status: 409, body: { errorKey: "serverError.emailDraft.sendChanged" } });
    expect(await w.press({ action: "send", draftId: "d2", base })).toMatchObject({ status: 200 });
    expect(w.ran.filter((call) => call.slug === "GMAIL_SEND_DRAFT")).toEqual([{ slug: "GMAIL_SEND_DRAFT", account: "ca_home", arguments: { user_id: "me", draft_id: "d2" } }]);
  });

  it("refuses Send while the draft moves", async () => {
    let open = () => {};
    const w = setup({ gate: new Promise((done) => { open = done; }) }), moving = w.move();
    expect(await w.press({ action: "send", draftId: "d1", base })).toMatchObject({ status: 409, body: { errorKey: "serverError.emailDraft.sendBusy" } });
    open();
    expect(await moving).toMatchObject({ status: 200 });
    expect(w.ran.some((call) => call.slug === "GMAIL_SEND_DRAFT")).toBe(false);
  });

  it("saves the person's edits before it moves", async () => {
    const w = setup();
    expect(await w.move({ draft: edited })).toMatchObject({ status: 200 });
    expect(w.ran.map((call) => call.slug)).toEqual(["GMAIL_GET_DRAFT", "GMAIL_UPDATE_DRAFT", "GMAIL_CREATE_EMAIL_DRAFT", "GMAIL_DELETE_DRAFT"]);
    expect(w.ran[2]!.arguments).toMatchObject({ subject: "Launch (final)" });
    expect(w.now()).toMatchObject({ ...edited, draftId: "d2" });
    const fails = setup({ fails: (slug) => slug === "GMAIL_CREATE_EMAIL_DRAFT" && "Backend error" });
    await fails.move({ draft: edited });
    expect(fails.now(), "the edits are kept where it still is").toMatchObject({ ...edited, draftId: "d1", account: "ca_work" });
  });

  it("stays where it is when it cannot be saved in the new account", async () => {
    const w = setup({ fails: (slug) => slug === "GMAIL_CREATE_EMAIL_DRAFT" && "403 insufficient permission" });
    expect(await w.move()).toMatchObject({ status: 502, body: { errorKey: "serverError.emailDraft.moveUnknown", errorParams: { account: WORK.name } } });
    expect(w.ran.some((call) => call.slug === "GMAIL_DELETE_DRAFT")).toBe(false);
    expect([w.now(), w.chosen]).toEqual([card(), []]);
  });

  it.each([["Gmail does not remove it", { fails: (slug: string) => slug === "GMAIL_DELETE_DRAFT" && "Backend error" }], ["the bot may not delete", { refuses: "GMAIL_DELETE_DRAFT" }]])("says that the old draft is still there when %s", async (_why, given) => {
    const w = setup(given);
    expect(await w.move()).toMatchObject({ status: 200 });
    expect(w.now()).toMatchObject({ draftId: "d2", account: "ca_home", from: { ...HOME, left: [WORK.name] } });
    expect(w.chosen).toEqual(["ca_home"]);
  });

  it.each([
    ["an attachment", { filename: "offer.pdf", mimeType: "application/pdf" }],
    ["a picture in the text", { mimeType: "image/png", body: { attachmentId: "a1" } }],
  ])("does not move a draft with %s, and says why", async (_what, part) => {
    const w = setup({ payload: { mimeType: "multipart/mixed", parts: [{ mimeType: "text/plain" }, part] } });
    expect(await w.move({ draft: edited })).toMatchObject({ status: 409, body: { errorKey: "serverError.emailDraft.moveAttachment", errorParams: { account: WORK.name } } });
    expect(w.ran.map((call) => call.slug)).toEqual(["GMAIL_GET_DRAFT"]);
    expect(w.now()).toEqual(card());
  });

  const html = (text: string) => ({ mimeType: "text/html", body: { data: Buffer.from(text).toString("base64url") } });
  const both = (text: string) => ({ mimeType: "multipart/alternative", parts: [{ mimeType: "text/plain" }, html(text)] });
  it.each<[string, Parameters<typeof setup>[0]]>([
    ["more in its HTML than in its text", { payload: both("<div>Hi both,<br>ready. By Friday.</div>") }],
    ["a look its text does not have", { payload: both("<div>Hi both,<br><b>ready.</b></div>") }],
    ["an HTML part nobody can read", { payload: { mimeType: "multipart/alternative", parts: [{ mimeType: "text/plain" }, { mimeType: "text/html" }] } }],
    ["a part nobody knows", { payload: { mimeType: "multipart/alternative", parts: [{ mimeType: "text/plain" }, { ...html("<div>Hi both,<br>ready.</div>"), mimeType: "text/calendar" }] } }],
    ["parts of no known kind", { payload: { mimeType: "text/plain", parts: [{}] } }],
    ["no kind at all", { payload: { mimeType: undefined } }],
    ["a list of files nobody understands", { message: { attachmentList: { count: 1 } } }],
    ["an address for answers", { payload: { headers: [["To", "ana@x.com, ben@x.com"], ["Cc", "cy@x.com"], ["Subject", "Launch"], ["Reply-To", "desk@x.com"]].map(([name, value]) => ({ name, value })) } }],
    ["an email it belongs to", { payload: { headers: [["To", "ana@x.com, ben@x.com"], ["Cc", "cy@x.com"], ["Subject", "Launch"], ["References", "<m1@x.com>"]].map(([name, value]) => ({ name, value })) } }],
    ["an email it answers", { payload: { headers: [["To", "ana@x.com, ben@x.com"], ["Cc", "cy@x.com"], ["Subject", "Launch"], ["In-Reply-To", "<m1@x.com>"]].map(([name, value]) => ({ name, value })) } }],
  ])("does not move a draft with %s, and says why", async (_what, given) => {
    const w = setup(given);
    expect(await w.move({ draft: edited })).toMatchObject({ status: 409, body: { errorKey: "serverError.emailDraft.moveMore", errorParams: { account: WORK.name } } });
    expect(w.ran.map((call) => call.slug)).toEqual(["GMAIL_GET_DRAFT"]);
    expect(w.now()).toEqual(card());
  });

  it("moves a draft whose HTML only repeats its text, as Gmail saves one that was opened there", async () => {
    const w = setup({ payload: both('<div dir="ltr">Hi both,<br>ready.</div>\r\n') });
    expect(await w.move()).toMatchObject({ status: 200 });
    expect(w.now().draftId).toBe("d2");
  });

  it.each([
    ["ran out of time", "Request timed out", [HOME.name]],
    ["was refused by Gmail", "403 insufficient permission", undefined],
  ])("says that a copy may be in the other account when saving there %s", async (_why, error, copy) => {
    const w = setup({ fails: (slug) => slug === "GMAIL_CREATE_EMAIL_DRAFT" && error });
    expect(await w.move()).toMatchObject({ status: 502, body: { errorKey: "serverError.emailDraft.moveUnknown" } });
    await w.move();
    expect(w.now()).toMatchObject({ draftId: "d1", account: "ca_work" });
    expect(w.now().from!.copy).toEqual(copy);
  });

  it.each([["was refused here", { refusesAt: "GMAIL_CREATE_EMAIL_DRAFT" }], ["found no way out", { downAt: "GMAIL_CREATE_EMAIL_DRAFT" }]])("says nothing of a copy when the call %s", async (_why, given) => {
    const w = setup(given);
    expect((await w.move()).status).toBeGreaterThan(400);
    expect(w.now()).toEqual(card());
  });

  it("names every account that still holds an old draft", async () => {
    const w = setup({ fails: (slug) => slug === "GMAIL_DELETE_DRAFT" && "Backend error" });
    await w.move();
    await w.move({ account: "ca_work" });
    await w.move();
    expect(w.now().from).toMatchObject({ account: "ca_home", left: [WORK.name, HOME.name] });
  });

  it.each([
    ["an answer", { from: { ...WORK, reply: true as const } }],
    ["a draft nobody knows to be new", { from: { ...WORK } }],
    ["an HTML draft", { html: true as const }],
    ["a card from before", { from: undefined }],
  ])("does not move %s", async (_what, more) => {
    const w = setup({ card: more });
    expect(await w.move()).toMatchObject({ status: 409, body: { errorKey: "serverError.emailDraft.moveFixed" } });
    expect(w.ran).toEqual([]);
  });

  it("does not move to an account that cannot be used, or that the person may not choose", async () => {
    const w = setup({ accounts: [WORK] });
    expect(await w.move()).toMatchObject({ status: 409, body: { errorKey: "serverError.emailDraft.moveGone", errorParams: { account: WORK.name } } });
    expect([w.ran, w.now()]).toEqual([[], card()]);
  });

  it("says that the apps cannot be reached when the accounts cannot be read", async () => {
    const w = setup({ accounts: "down" });
    expect(await w.move()).toMatchObject({ status: 502, body: { errorKey: "serverError.emailDraft.appsDown" } });
    expect([w.ran, w.now()]).toEqual([[], card()]);
  });

  it("does nothing when it is there already, also when its name was read since", async () => {
    const w = setup({ card: { from: { account: "ca_work", name: "Work", others: [HOME] } } });
    expect(await w.move({ account: "ca_work" })).toMatchObject({ status: 200 });
    expect(w.ran).toEqual([]);
  });

  it("moves nothing when Gmail changed, and shows what Gmail holds", async () => {
    const w = setup({ held: { subject: "Changed in Gmail" } });
    expect(await w.move()).toMatchObject({ status: 409, body: { errorKey: "serverError.emailDraft.changed" } });
    expect(w.ran.map((call) => call.slug)).toEqual(["GMAIL_GET_DRAFT"]);
    expect(w.now().subject).toBe("Changed in Gmail");
  });
});

describe("the card of a bot's draft", () => {
  const answered = (id: string) => new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: JSON.stringify({ successful: true, data: { id } }) }] } }));

  it("says where it goes from, and keeps that and its earlier ids through the bot's changes", () => {
    const w = setup({ card: { draftId: "d2", account: "ca_home", moved: ["d1"], from: { ...HOME, others: [WORK], left: [WORK.name], copy: [WORK.name] } } });
    const update: ConnectorCall = { slug: "GMAIL_UPDATE_DRAFT", arguments: { draft_id: "d2", subject: "New" }, account: "ca_home" };
    showDraftAnswer(w.store, "t1", "bot-1", [update], answered("d2"), 7, undefined, () => ({ ...HOME, others: [WORK] }));
    expect(w.now()).toMatchObject({ subject: "New", moved: ["d1"], from: { ...HOME, others: [WORK], left: [WORK.name], copy: [WORK.name] } });
    showDraftAnswer(w.store, "t1", "bot-1", [update], answered("d2"), 7);
    expect(w.now().from).toEqual({ ...HOME, others: [WORK], left: [WORK.name], copy: [WORK.name] });
    showDraftAnswer(w.store, "t1", "bot-1", [{ slug: "GMAIL_CREATE_EMAIL_DRAFT", arguments: { recipient_email: "a@x.com", subject: "S", body: "B" } }], answered("d9"), 7);
    expect(w.rows[1]!.emailDraft).not.toHaveProperty("from");
  });

  it("is judged by the thread Gmail says it is in, not by the one that was asked for", () => {
    const w = setup(), from = vi.fn(() => undefined);
    const create: ConnectorCall = { slug: "GMAIL_CREATE_EMAIL_DRAFT", arguments: { recipient_email: "a@x.com", subject: "S", body: "B", thread_id: "asked" } };
    const made = (data: object) => new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: JSON.stringify({ successful: true, data }) }] } }));
    showDraftAnswer(w.store, "t1", "bot-1", [create], made({ id: "d8", message: { threadId: "fresh" } }), 7, undefined, from);
    showDraftAnswer(w.store, "t1", "bot-1", [create], made({ id: "d9" }), 7, undefined, from);
    expect(from.mock.calls).toEqual([["fresh"], [undefined]]);
  });
});
