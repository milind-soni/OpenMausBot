import { describe, expect, it } from "vitest";

import { handoffResumePrompt, HANDOFF_EXPIRY_MS, signInOutcome } from "../../shared/sign-in-request.ts";
import type { ComputerHelpRef } from "../../shared/wire.ts";
import type { BotRecord, Message } from "../store.ts";
import { createHandoffRequests, handoffPlace, type HandoffRequestDeps } from "./handoff-requests.ts";
import { createSignInSettle, type SignInSettleDeps } from "./sign-in-settle.ts";

const BOT = { id: "dachs", name: "Dachs", color: "teal", browser: true } as unknown as BotRecord;

/** One conversation's rows behind both halves: the request that makes the card and the settle that ends it. */
const world = (options: { place?: "browser" | "vm" | null; page?: string | null; rows?: Message[]; leftBranch?: Message[]; start?: number; savedLogins?: boolean; fillTried?: boolean } = {}) => {
  let rows: Message[] = options.rows ?? [];
  let ids = rows.length;
  let clock = options.start ?? 1_000_000;
  const timers: Array<{ at: number; run: () => void; cancelled: boolean }> = [];
  const answered: Array<{ messageId: string; text: string }> = [];
  const helped: ComputerHelpRef[] = [];
  const handedBack: string[] = [];
  /** What boot reads of the conversation: the cards it looked for. */
  const readBackTo: string[][] = [];
  const store = {
    activePath: () => rows,
    activePathBackTo: (_threadId: string, ids: string[]) => { readBackTo.push(ids); return rows; },
    bot: () => BOT,
    appendMessage: (_threadId: string, message: Partial<Message>) => { const full = { id: `m${++ids}`, at: clock, ...message } as Message; rows = [...rows, full]; return full; },
    patchMessage: (_threadId: string, id: string, patch: Partial<Message>) => { rows = rows.map((row) => (row.id === id ? { ...row, ...patch } : row)); return null; },
  };
  const settle = createSignInSettle({
    store: store as unknown as SignInSettleDeps["store"],
    signInMessage: (_botId, _threadId, messageId) => rows.find((row) => row.id === messageId) ?? null,
    answerCardNode: (_threadId, messageId, text) => { answered.push({ messageId, text }); return true; },
    releaseCardNode: () => {}, resumableCards: () => [], parkedDirect: () => undefined, settleHelp: () => [],
    handBackBrowser: (_bot, threadId) => { handedBack.push(threadId); },
    releaseComputer: (key) => { handedBack.push(key); }, computerKey: (bot, threadId) => `${bot.id}/${threadId}`, sharedKey: () => false, pleas: () => [],
  });
  const deps: HandoffRequestDeps = {
    store: store as unknown as HandoffRequestDeps["store"],
    owner: () => ({}),
    place: () => options.place === undefined ? "browser" : options.place,
    computer: () => "vm",
    browserOn: () => true,
    pageNow: async () => options.page === undefined ? "github.com" : options.page,
    cardText: (name, site) => `${name} asks you to sign in to ${site}`,
    supersede: (threadId, prior) => { store.patchMessage(threadId, prior.id, { signIn: { ...prior.signIn!, superseded: true } }); },
    requestHelp: (_bot, _threadId, _place, _reason, ref) => { helped.push(ref); },
    expire: (botId, threadId, messageId) => { settle.expire(botId, threadId, messageId); },
    signInCards: () => new Map([["work", [...options.leftBranch ?? [], ...rows].filter((row) => row.kind === "signin")]]),
    botOf: () => BOT.id,
    savedLoginFor: options.savedLogins === undefined ? undefined : (async () => options.savedLogins === true),
    fillLoginTried: options.fillTried === undefined ? undefined : (() => options.fillTried === true),
    now: () => clock,
    setTimer: (run, ms) => { const timer = { at: clock + ms, run, cancelled: false }; timers.push(timer); return { cancel: () => { timer.cancelled = true; } }; },
  };
  const requests = createHandoffRequests(deps);
  const advance = (ms: number) => {
    clock += ms;
    for (const timer of timers.filter((one) => !one.cancelled && one.at <= clock)) { timer.cancelled = true; timer.run(); }
  };
  return { requests, settle, rows: () => rows, answered, helped, handedBack, readBackTo, advance };
}

const ask = { instruction: "Sign in to GitHub on the open page.", kind: "sign_in", target: "browser" };

describe("a bot hands one step to the person", () => {
  it("makes a pending card tied to the conversation, with the bot's page and a 30-minute expiry", async () => {
    const w = world();
    const made = await w.requests.request(BOT, "work", ask);
    expect(made).toMatchObject({ messageId: "m1", site: "github.com", place: "browser", instruction: ask.instruction, expiresAt: 1_000_000 + HANDOFF_EXPIRY_MS });
    expect(w.rows()[0]).toMatchObject({ kind: "signin", text: ask.instruction });
    expect(w.rows()[0]!.signIn).toMatchObject({ instruction: ask.instruction, need: "sign_in", site: "github.com", url: "https://github.com/", place: "browser" });
    expect(w.helped).toEqual([{ botId: "dachs", threadId: "work", messageId: "m1", site: "github.com", place: "browser", instruction: ask.instruction }]);
    expect(signInOutcome(w.rows()[0]!.signIn!)).toBeNull();
  });

  it("works without a page: an empty site, and kind defaults to other", async () => {
    const w = world({ page: null });
    await w.requests.request(BOT, "work", { instruction: "Approve the transfer in the bank's app." });
    expect(w.rows()[0]!.signIn).toMatchObject({ site: "", url: "", need: "other" });
  });

  it("stacks handoffs instead of replacing the open one", async () => {
    const w = world();
    await w.requests.request(BOT, "work", ask);
    await w.requests.request(BOT, "work", { ...ask, instruction: "Solve the CAPTCHA.", kind: "captcha" });
    expect(w.rows().map((row) => row.signIn?.superseded ?? false)).toEqual([false, false]);
  });

  it("still lets a site sign-in replace the open one for its site", async () => {
    const w = world();
    await w.requests.request(BOT, "work", { site: "notion.so" });
    await w.requests.request(BOT, "work", { site: "notion.so" });
    expect(w.rows().map((row) => row.signIn?.superseded ?? false)).toEqual([true, false]);
    expect(w.rows()[1]!.signIn!.expiresAt).toBeUndefined();
  });

  it("refuses a bad kind or target, and a computer when there is none", async () => {
    const w = world();
    await expect(w.requests.request(BOT, "work", { ...ask, kind: "pay" })).resolves.toMatchObject({ status: 400 });
    await expect(w.requests.request(BOT, "work", { ...ask, target: "phone" })).resolves.toMatchObject({ status: 400 });
    expect(handoffPlace("computer", "browser", null, true)).toBeNull();
    expect(handoffPlace("computer", "browser", "cloud", true)).toBe("cloud");
    expect(handoffPlace("browser", "vm", "vm", false)).toBeNull();
    expect(handoffPlace(undefined, "vm", null, true)).toBe("vm");
  });

  it("Done resumes the bot with the person's note and a request to check the page", async () => {
    const w = world();
    await w.requests.request(BOT, "work", ask);
    expect(w.settle.settle("dachs", "work", "m1", "done", undefined, "  Used the work account\n")).toMatchObject({ status: 200 });
    const card = w.rows()[0]!.signIn!;
    expect(card).toMatchObject({ done: true, note: "Used the work account", resumed: true });
    expect(w.answered).toEqual([{ messageId: "m1", text: handoffResumePrompt({ instruction: ask.instruction, note: "Used the work account" }, "done") }]);
    expect(w.answered[0]!.text).toContain("outcome done");
    expect(w.answered[0]!.text).toContain("That is their claim and is unverified.");
    expect(w.answered[0]!.text).toContain("Re-read the page");
    expect(w.handedBack).toEqual(["work"]);
  });

  it("tells done, skipped and expired apart, and only done is a claim to check", () => {
    const texts = (["done", "cancelled", "expired"] as const).map((outcome) => handoffResumePrompt({ instruction: ask.instruction }, outcome));
    expect(new Set(texts).size).toBe(3);
    expect(texts.map((text) => /outcome (done|skipped|expired)/.exec(text)?.[1])).toEqual(["done", "skipped", "expired"]);
    expect(texts.map((text) => text.includes("unverified"))).toEqual([true, false, false]);
    expect(texts.every((text) => text.includes("Re-read the page first"))).toBe(true);
  });

  it("Skip resumes the bot with skipped", async () => {
    const w = world();
    await w.requests.request(BOT, "work", ask);
    w.settle.settle("dachs", "work", "m1", "cancelled");
    expect(signInOutcome(w.rows()[0]!.signIn!)).toBe("cancelled");
    expect(w.answered[0]!.text).toContain("outcome skipped");
  });

  it("expires after 30 minutes: the place goes back, the bot is told, and a late Done is refused", async () => {
    const w = world();
    await w.requests.request(BOT, "work", ask);
    w.advance(HANDOFF_EXPIRY_MS - 1);
    expect(w.answered).toEqual([]);
    w.advance(1);
    expect(signInOutcome(w.rows()[0]!.signIn!)).toBe("expired");
    expect(w.answered).toEqual([{ messageId: "m1", text: handoffResumePrompt({ instruction: ask.instruction }, "expired") }]);
    expect(w.handedBack).toEqual(["work"]);
    expect(w.settle.settle("dachs", "work", "m1", "done")).toMatchObject({ status: 409 });
  });

  it("a card answered before its time does not expire later", async () => {
    const w = world();
    await w.requests.request(BOT, "work", ask);
    w.settle.settle("dachs", "work", "m1", "done");
    w.advance(HANDOFF_EXPIRY_MS);
    expect(w.answered).toHaveLength(1);
    expect(w.rows()[0]!.signIn!.expired).toBeUndefined();
  });

  it("an open handoff outlives a restart: it is timed again, and one already past its time ends at boot", async () => {
    const before = world();
    await before.requests.request(BOT, "work", ask);
    await before.requests.request(BOT, "work", { ...ask, instruction: "Solve the CAPTCHA." });
    const saved = before.rows().map((row, index) => index === 0 ? { ...row, signIn: { ...row.signIn!, expiresAt: 1_000_000 + 60_000 } } : row);
    const after = world({ rows: saved, start: 1_000_000 + 120_000 });
    after.requests.boot();
    after.advance(0);
    expect(after.rows().map((row) => signInOutcome(row.signIn!))).toEqual(["expired", null]);
    after.advance(HANDOFF_EXPIRY_MS);
    expect(after.rows().map((row) => signInOutcome(row.signIn!))).toEqual(["expired", "expired"]);
  });

  it("reads no conversation at boot that has no open handoff", async () => {
    const before = world();
    await before.requests.request(BOT, "work", ask);
    before.settle.settle("dachs", "work", "m1", "done");
    const siteSignIn = { id: "site", at: 1_000_000, role: "bot", kind: "signin", signIn: { url: "https://github.com/", site: "github.com", place: "browser" } } as Message;
    const after = world({ rows: [...before.rows(), siteSignIn] });
    after.requests.boot();
    expect(after.readBackTo).toEqual([]);
    expect(after.requests.pending()).toBe(0);
  });

  it("times at boot only the handoffs on the branch the person sees", async () => {
    const before = world();
    await before.requests.request(BOT, "work", ask);
    await before.requests.request(BOT, "work", { ...ask, instruction: "Solve the CAPTCHA." });
    const [left, shown] = before.rows();
    const after = world({ rows: [shown!], leftBranch: [left!] });
    after.requests.boot();
    expect(after.readBackTo).toEqual([[left!.id, shown!.id]]);
    expect(after.requests.pending()).toBe(1);
    after.advance(HANDOFF_EXPIRY_MS);
    expect(after.rows().map((row) => [row.id, signInOutcome(row.signIn!)])).toEqual([[shown!.id, "expired"]]);
  });

  it("is not settled by a later step that merely mentions its site", async () => {
    const w = world();
    await w.requests.request(BOT, "work", ask);
    const rows = w.rows();
    rows.push({ id: "step", at: 2_000_000, role: "bot", kind: "activity", tool: { name: "agent_browser_open", ok: true, input: "https://github.com/" } } as Message);
    w.settle.verified("dachs", "work");
    expect(signInOutcome(w.rows()[0]!.signIn!)).toBeNull();
  });
});

describe("a site sign-in with a saved login is bounced to fill_login first", () => {
  it("refuses the ask with a pointer to fill_login, and makes no card", async () => {
    const w = world({ savedLogins: true });
    const refused = await w.requests.request(BOT, "work", ask);
    expect(refused).toMatchObject({ status: 409 });
    expect((refused as { error: string }).error).toContain("fill_login");
    expect(w.rows()).toEqual([]);
    expect(w.helped).toEqual([]);
  });

  it("still makes the card when the fill was already tried, when a reason is given, or when no login matches", async () => {
    const tried = world({ savedLogins: true, fillTried: true });
    await expect(tried.requests.request(BOT, "work", ask)).resolves.toMatchObject({ messageId: "m1" });
    const reasoned = world({ savedLogins: true });
    await expect(reasoned.requests.request(BOT, "work", { ...ask, reason: "the saved password was rejected" })).resolves.toMatchObject({ messageId: "m1" });
    const none = world({ savedLogins: false });
    await expect(none.requests.request(BOT, "work", ask)).resolves.toMatchObject({ messageId: "m1" });
  });

  it("releases the guard for 30 minutes after noteFillLogin for that bot and conversation", async () => {
    const w = world({ savedLogins: true });
    w.requests.noteFillLogin(BOT.id, "elsewhere");
    await expect(w.requests.request(BOT, "work", ask)).resolves.toMatchObject({ status: 409 });
    w.requests.noteFillLogin(BOT.id, "work");
    await expect(w.requests.request(BOT, "work", ask)).resolves.toMatchObject({ messageId: "m1" });
    w.advance(30 * 60_000 + 1);
    await expect(w.requests.request(BOT, "work", { ...ask, instruction: "Sign in again." })).resolves.toMatchObject({ status: 409 });
  });

  it("leaves other needs alone: a CAPTCHA ask is never bounced", async () => {
    const w = world({ savedLogins: true });
    await expect(w.requests.request(BOT, "work", { ...ask, instruction: "Solve the CAPTCHA.", kind: "captcha" })).resolves.toMatchObject({ messageId: "m1" });
  });
});
