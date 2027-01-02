import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LINK_LIMITS, REFUSAL_TEXT, type FillLoginResult, type OpCancel, type OpRequest, type OtpSupplied } from "../../../shared/browser-link.ts";
import { loginMatchesHost, loginOriginCheck, loginPlace } from "../../../shared/logins.ts";
import { ownAddressMatcher } from "../../platform/app-admin.ts";
import { CODE_FROM_INBOX, CODE_MISS, FROM_MAILBOX, type EmailCodeAnswer, type FillCandidate, type FillLoginInput } from "../../login-fill.ts";
import { BotTabs, executeExtensionTool, LINK_CANCELLED, LINK_LOST, LINK_TIMEOUT, outcomeText } from "./dispatch.ts";
import { ExtensionEngine, extensionSpec, extensionTarget, LOGINS_NOT_SENT } from "./engine.ts";
import { CODE_FROM_PERSON, fillLoginInChrome } from "./fill-login.ts";
import type { Grant, LiveLink } from "./links.ts";
import { keepOffOwnPages, OwnPageWatch, type OwnPages } from "./own-pages.ts";
import { linkUrlRefusal } from "./url-check.ts";
import { opBudget, OpClient, type OpOutcome, type SentOp } from "./ops.ts";
import { parseToolCall } from "../tools.ts";
import { NOT_CONNECTED, pickChrome, WHICH_CHROME } from "./select.ts";

type Sent = OpRequest | OpCancel | OtpSupplied;

afterEach(() => { vi.useRealTimers(); });

describe("the op client", () => {
  it("gives the extension the place's remaining budget less the link's allowance, with a deadline on the place's clock", async () => {
    const sent: Sent[] = [];
    const ops = new OpClient((one) => sent.push(one), () => 1_000);
    const pending = ops.request({ op: "status", args: {}, tab: { grant: "g1" }, botId: "b1", threadId: "t1", remainingMs: 10_000 });
    const op = sent[0] as OpRequest;
    expect(op).toMatchObject({ t: "op", op: "status", budgetMs: 10_000 - LINK_LIMITS.linkAllowanceMs, deadlineAt: 1_000 + 10_000 - LINK_LIMITS.linkAllowanceMs, botId: "b1", threadId: "t1" });
    ops.receive({ v: 1, t: "result", opId: op.opId, ok: true, value: { url: "https://example.com/" }, elapsedMs: 3 });
    expect(await pending).toEqual({ ok: true, value: { url: "https://example.com/" } });
    expect(opBudget(LINK_LIMITS.linkAllowanceMs)).toBe(0);
  });

  it("sends nothing when no budget is left, and refuses as a step that came too late", async () => {
    const sent: Sent[] = [];
    const ops = new OpClient((one) => sent.push(one));
    expect(await ops.request({ op: "status", args: {}, tab: { grant: "g1" }, botId: "b", threadId: "t", remainingMs: LINK_LIMITS.linkAllowanceMs })).toEqual({ ok: false, refusal: "expired-deadline", message: "" });
    expect(sent).toEqual([]);
  });

  it("cancels the op in the extension when its caller gives up", async () => {
    const sent: Sent[] = [];
    const ops = new OpClient((one) => sent.push(one));
    const controller = new AbortController();
    const pending = ops.request({ op: "click", args: { target: { ref: "e1" } } as never, tab: { grant: "g1" }, botId: "b", threadId: "t", remainingMs: 30_000, signal: controller.signal });
    controller.abort();
    expect(await pending).toEqual({ ok: false, lost: "cancelled" });
    expect(sent.at(-1)).toEqual({ v: 1, t: "cancel", opId: (sent[0] as OpRequest).opId });
    expect(ops.size).toBe(0);
  });

  it("cancels when the budget and the allowance run out without an answer, and ignores the late result", async () => {
    vi.useFakeTimers();
    const sent: Sent[] = [];
    const ops = new OpClient((one) => sent.push(one));
    const pending = ops.request({ op: "status", args: {}, tab: { grant: "g1" }, botId: "b", threadId: "t", remainingMs: 5_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await pending).toEqual({ ok: false, lost: "timeout" });
    expect(sent.at(-1)).toMatchObject({ t: "cancel" });
    ops.receive({ v: 1, t: "result", opId: (sent[0] as OpRequest).opId, ok: true, value: null, elapsedMs: 1 });
    expect(ops.size).toBe(0);
  });

  it("passes a refusal and a driver error through, and answers every waiting op when the link closes", async () => {
    const sent: Sent[] = [];
    const ops = new OpClient((one) => sent.push(one));
    const ask = () => ops.request({ op: "status", args: {}, tab: { grant: "g1" }, botId: "b", threadId: "t", remainingMs: 30_000 });
    const refused = ask(), failed = ask(), lost = ask();
    const [first, second] = sent as OpRequest[];
    ops.receive({ v: 1, t: "result", opId: first!.opId, ok: false, refusal: "payment", message: "pay page", elapsedMs: 1 });
    ops.receive({ v: 1, t: "result", opId: second!.opId, ok: false, driverError: "Element e9 is not on the page.", elapsedMs: 1 });
    ops.close();
    expect(await refused).toEqual({ ok: false, refusal: "payment", message: "pay page" });
    expect(await failed).toEqual({ ok: false, driverError: "Element e9 is not on the page." });
    expect(await lost).toEqual({ ok: false, lost: "closed" });
    expect(await ask()).toEqual({ ok: false, lost: "closed" });
  });
});

describe("what the bot hears", () => {
  it("a refusal as its sentence, with the limit and the site filled in", () => {
    expect(outcomeText({ ok: false, refusal: "payment", message: "x" })).toBe(REFUSAL_TEXT.payment);
    expect(outcomeText({ ok: false, refusal: "upload-too-large", message: "" })).toContain("The limit is 25 MB.");
    expect(outcomeText({ ok: false, refusal: "site-mismatch-for-fillLogin", message: "" }, { site: "example.com" })).toContain("example.com's sign-in page");
  });

  it("a driver error as the extension wrote it, and each way an op was lost", () => {
    expect(outcomeText({ ok: false, driverError: "Element e9 is not on the page." })).toBe("Element e9 is not on the page.");
    expect(outcomeText({ ok: false, lost: "closed" })).toBe(LINK_LOST);
    expect(outcomeText({ ok: false, lost: "timeout" })).toBe(LINK_TIMEOUT);
    expect(outcomeText({ ok: false, lost: "cancelled" })).toBe(LINK_CANCELLED);
  });
});

describe("which Chrome a turn uses", () => {
  const link = (sessionId: string, computerId: string | null = null) => ({ sessionId, computerId });

  it("the only one, the one on the computer that sent the turn, then the one whose MausBot sent it", () => {
    expect(pickChrome([link("s1")], null)).toEqual({ link: link("s1") });
    expect(pickChrome([link("s1", "c1"), link("s2", "c2")], { computerId: "c2", session: null })).toEqual({ link: link("s2", "c2") });
    expect(pickChrome([link("s1", "c1"), link("s2", "c2")], { computerId: null, session: "s1" })).toEqual({ link: link("s1", "c1") });
    expect(pickChrome([link("s1", "c1"), link("s2", "c1")], { computerId: "c1", session: "s2" })).toEqual({ link: link("s2", "c1") });
  });

  it("never guesses between two at the same rank", () => {
    expect(pickChrome([link("s1"), link("s2")], null)).toEqual({ ambiguous: true });
    expect(pickChrome([link("s1", "c1"), link("s2", "c1")], { computerId: "c1", session: null })).toEqual({ ambiguous: true });
    expect(pickChrome([], null)).toEqual({ none: true });
    expect(WHICH_CHROME).toContain("open MausBot in the Chrome you want to use");
    expect(NOT_CONNECTED).toContain("isn't connected");
  });
});

describe("the engine", () => {
  it("names a profile's sessions in the person's Chrome by its own command", () => {
    expect(extensionTarget("bot-1", extensionSpec("p1"))).toEqual({ session: "bot-1", profileId: "p1" });
    expect(extensionTarget("bot-1", { command: "agent-browser", args: ["p1"] })).toBeNull();
  });

  it("lists the same tools, and answers a turn that may not use Chrome with the refusal", async () => {
    const engine = new ExtensionEngine({ choose: () => ({ refusal: "Bots here can't use the person's Chrome." }), mayReceiveLogins: () => true });
    const listed = await engine.agentRpc("s", "tools/list", {}) as { tools: Array<{ name: string }> };
    expect(listed.tools.map((tool) => tool.name)).toContain("agent_browser_snapshot");
    const refused = await engine.agentRpc("s", "tools/call", { name: "agent_browser_snapshot", arguments: {} }, undefined, { botId: "b", threadId: "t", generation: "g" } as never) as { isError?: boolean; content: Array<{ text: string }> };
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain("can't use the person's Chrome");
  });

  it("sends no saved login to a Chrome whose person may not view saved logins", async () => {
    const request = vi.fn();
    const link = { sessionId: "s1", person: "member", installation: "mbx_x", ops: { request }, grants: () => [], grant: () => null } as never;
    const asked: string[] = [];
    const engine = new ExtensionEngine({
      choose: () => ({ link }),
      mayReceiveLogins: (one) => { asked.push(one.person); return false; },
    });
    const outcome = await engine.fillLogin({ botId: "b", threadId: "t", generation: "g" }, { site: "bank.example" } as never, { remember: () => undefined });
    expect(outcome).toEqual({ ok: false, text: LOGINS_NOT_SENT });
    expect(asked).toEqual(["member"]);
    expect(request).not.toHaveBeenCalled();
  });
});

describe("the bot's tab in front", () => {
  /** A link whose extension answers every snapshot with the page of the tab it names. */
  function linkWith(grants: Grant[]) {
    const sent: OpRequest[] = [];
    let ops!: OpClient;
    ops = new OpClient((one) => {
      if (one.t !== "op") return;
      sent.push(one);
      const tab = grants.find((grant) => "grant" in one.tab && grant.grant === one.tab.grant)!;
      queueMicrotask(() => ops.receive({ v: 1, t: "result", opId: one.opId, ok: true, value: { url: tab.url, title: tab.title, tree: `- heading "${tab.title}"`, refs: 0, frames: 1, truncated: false }, elapsedMs: 1 }));
    });
    const link = { sessionId: "s1", ops, grants: () => grants, grant: (id: string) => grants.find((grant) => grant.grant === id) ?? null, remember: () => undefined, noteThread: () => undefined, local: false, personControl: { held: () => false } } as unknown as LiveLink;
    return { link, sent };
  }
  const snapshot = () => { const parsed = parseToolCall("agent_browser_snapshot", {}); if (!parsed.ok) throw new Error(parsed.error); return parsed.call; };
  const own: Grant = { grant: "tg_own0000000000000", botId: "b1", via: "open", url: "https://shop.test/", title: "Shop", heldByPerson: false };
  const handed: Grant = { grant: "tg_hand000000000000", botId: "b1", via: "handover", url: "https://mail.test/", title: "Mail", heldByPerson: false };

  it("is a tab the person just handed over, once; then the bot's own choice again", async () => {
    const grants = [own];
    const { link, sent } = linkWith(grants);
    const tabs = new BotTabs();
    const context = { link, botId: "b1", threadId: "t1", tabs, deadline: Date.now() + 60_000 };
    await executeExtensionTool(context, snapshot());
    expect(tabs.front).toBe(own.grant);
    grants.push(handed);
    const first = await executeExtensionTool(context, snapshot());
    expect(first.content[0]).toMatchObject({ text: expect.stringContaining('Page t2: "Mail"') });
    tabs.front = own.grant;
    await executeExtensionTool(context, snapshot());
    expect(sent.map((op) => (op.tab as { grant: string }).grant)).toEqual([own.grant, handed.grant, own.grant]);
  });
});

describe("what this place itself lets a bot open in the person's Chrome", () => {
  const open = (url: string) => { const parsed = parseToolCall("agent_browser_open", { url }); if (!parsed.ok) throw new Error(parsed.error); return parsed.call; };
  function linkAt(local: boolean) {
    const sent: OpRequest[] = [];
    const noted: string[] = [];
    let ops!: OpClient;
    ops = new OpClient((one) => {
      if (one.t !== "op") return;
      sent.push(one);
      queueMicrotask(() => ops.receive({ v: 1, t: "result", opId: one.opId, ok: true, value: { url: String((one.args as { url?: string }).url ?? "https://x.test/"), title: "T", status: 200, tree: '- heading "T"', refs: 0, frames: 1, truncated: false }, tab: { grant: "g_new", url: "https://x.test/", title: "T" }, elapsedMs: 1 }));
    });
    const link = { sessionId: "s1", ops, local, grants: () => [], grant: () => null, remember: () => undefined, noteThread: (grant: string, thread: string) => noted.push(`${grant}:${thread}`), personControl: { held: () => false } } as unknown as LiveLink;
    return { link, sent, noted };
  }

  it("never sends a page that isn't a website, nor a private address except on This computer", async () => {
    for (const url of ["file:///etc/passwd", "chrome://settings", "javascript:alert(1)", "data:text/html,x", "http://192.168.1.1/", "http://127.0.0.1:8080/", "http://localhost/", "http://router/", "http://2130706433/", "http://[::ffff:127.0.0.1]/", "http://0.0.0.0/", "http://169.254.169.254/latest", "http://[fd00::1]/"]) {
      const { link, sent } = linkAt(false);
      const answer = await executeExtensionTool({ link, botId: "b1", threadId: "t1", tabs: new BotTabs(), deadline: Date.now() + 60_000 }, open(url));
      expect(answer.isError, url).toBe(true);
      expect(sent, `${url} never reached the extension`).toEqual([]);
    }
    const desktop = linkAt(true);
    await executeExtensionTool({ link: desktop.link, botId: "b1", threadId: "t1", tabs: new BotTabs(), deadline: Date.now() + 60_000 }, open("http://192.168.1.1/"));
    expect(desktop.sent[0]?.op, "This computer's own network is the person's").toBe("open");
    const web = linkAt(false);
    await executeExtensionTool({ link: web.link, botId: "b1", threadId: "t1", tabs: new BotTabs(), deadline: Date.now() + 60_000 }, open("https://example.com/"));
    expect(web.sent[0]?.op).toBe("open");
    expect(web.noted[0], "the tab remembers the conversation that used it").toBe("g_new:t1");
  });

  it("checks the address itself: http and https only, and private ranges", () => {
    expect(linkUrlRefusal("about:blank", false)).toBeNull();
    expect(linkUrlRefusal("https://example.com/a", false)).toBeNull();
    expect(linkUrlRefusal("ftp://example.com/", false)).toBe("chrome-page");
    expect(linkUrlRefusal("not a url", true)).toBe("chrome-page");
    expect(linkUrlRefusal("http://10.0.0.5/", false)).toBe("private-network");
    expect(linkUrlRefusal("http://10.0.0.5/", true)).toBeNull();
    expect(linkUrlRefusal("http://0x7f.1/", false), "a hex IPv4 the URL parser reads as 127.0.0.1").toBe("private-network");
    for (const named of ["http://localhost./", "http://printer.local./", "http://router./", "http://my.ts.net./"]) expect(linkUrlRefusal(named, false), named).toBe("private-network");
    for (const address of [
      "http://[::127.0.0.1]/", "http://[::ffff:10.0.0.1]/", "http://[::ffff:8.8.8.8]/", "http://[::ffff:0:127.0.0.1]/", "http://[::]/", "http://[::1]/",
      "http://[64:ff9b::a00:1]/", "http://[64:ff9b:1::1]/", "http://[2001::1]/", "http://[2002:7f00:1::]/", "http://[2002:a9fe:a9fe::]/",
      "http://[fec0::1]/", "http://[fe80::1]/", "http://[fd12:3456::1]/", "http://[ff02::1]/", "http://100.100.100.200/", "http://224.0.0.1/", "http://239.255.255.250/",
      "http://255.255.255.255/", "http://198.18.0.1/", "http://192.0.0.8/", "http://0.0.0.0/",
      "http://router.lan/", "http://nas.internal/", "http://printer.local/", "http://box.home.arpa/", "http://intranet/",
    ]) expect(linkUrlRefusal(address, false), address).toBe("private-network");
    for (const address of ["http://[2001:4860:4860::8888]/", "https://8.8.8.8/", "https://example.com/", "https://sub.example.co.uk/x"]) expect(linkUrlRefusal(address, false), address).toBeNull();
    expect(linkUrlRefusal("http://router.lan/", true), "This computer's own network is the person's").toBeNull();
  });
});

describe("this server's own pages in the person's Chrome", () => {
  const own = ownAddressMatcher(() => ["https://maus.example.test"], 8799, () => "https://admin.example.test");
  function guarded(at: { url: string }, moved?: string) {
    const sent: string[] = [];
    let ops!: OpClient;
    ops = new OpClient((one) => {
      if (one.t !== "op") return;
      sent.push(one.op);
      if (moved) at.url = moved;
      queueMicrotask(() => ops.receive({ v: 1, t: "result", opId: one.opId, ok: true, value: { url: at.url, title: "", tree: "omp_secret" }, elapsedMs: 1 }));
    });
    const kept = keepOffOwnPages(ops, () => at.url, own);
    const ask = (op: "snapshot" | "click" | "navigate" | "close", args: object = {}) =>
      kept.request({ op, args: args as never, tab: { grant: "g1" }, botId: "b", threadId: "t", remainingMs: 30_000 });
    return { ask, sent };
  }

  it("are never opened, read or pressed by a bot, which may only leave one", async () => {
    const away = guarded({ url: "https://example.com/" });
    expect(await away.ask("navigate", { url: "https://maus.example.test/?settings=customers" })).toMatchObject({ ok: false, refusal: "consent-page" });
    expect(await away.ask("snapshot")).toMatchObject({ ok: true });
    expect(away.sent).toEqual(["snapshot"]);
    for (const url of ["https://maus.example.test/", "https://admin.example.test/", "http://127.0.0.1:8799/", "http://192.168.1.20:8799/"]) {
      const there = guarded({ url });
      for (const op of ["snapshot", "click"] as const) expect(await there.ask(op), url).toMatchObject({ ok: false, refusal: "consent-page" });
      expect(there.sent).toEqual([]);
      expect(await there.ask("close")).toMatchObject({ ok: true });
    }
    expect(await guarded({ url: "http://127.0.0.1:3000/" }).ask("click"), "another program's page").toMatchObject({ ok: true });
  });

  it("give nothing back when a page moved there while the step ran", async () => {
    const { ask, sent } = guarded({ url: "https://example.com/" }, "https://maus.example.test/");
    expect(await ask("click")).toEqual({ ok: false, refusal: "consent-page", message: "" });
    expect(await ask("snapshot")).toMatchObject({ ok: false });
    expect(sent).toEqual(["click"]);
  });

  it("are asked about after a step that failed, and only after one that may have pressed something there", async () => {
    const own: OwnPages = { kept: () => true, has: (url) => url === "own" };
    const fails: OpOutcome = { ok: false, driverError: "no such element" };
    const follow = async (op: SentOp["op"], outcome: OpOutcome, answer: string | undefined, pages = own) => {
      const watch = new OwnPageWatch(pages, () => 0), ask = vi.fn(async () => answer);
      watch.follow({ op, tab: { grant: "g1" }, botId: "b", threadId: "t", deadlineAt: 0, outcome: Promise.resolve(outcome) }, ask);
      return { doubted: await watch.mayHavePressed(() => []), asked: ask.mock.calls.length };
    };
    expect(await follow("click", fails, "elsewhere")).toEqual({ doubted: false, asked: 1 });
    expect(await follow("click", fails, "own")).toEqual({ doubted: true, asked: 1 });
    expect(await follow("click", fails, undefined), "nobody says where the tab is").toEqual({ doubted: true, asked: 1 });
    expect(await follow("press", { ok: true, value: null }, "own"), "an answer without an address").toEqual({ doubted: true, asked: 1 });
    expect(await follow("press", { ok: true, value: null, tab: { grant: "g1", url: "elsewhere", title: "" } }, "own")).toEqual({ doubted: false, asked: 0 });
    for (const op of ["wait", "navigate", "close", "open", "snapshot"] as const) expect(await follow(op, fails, undefined), op).toEqual({ doubted: false, asked: 0 });
    expect(await follow("click", fails, "own", { ...own, kept: () => false }), "a server without tenants").toEqual({ doubted: false, asked: 0 });
  });
});

describe("fill_login in the person's Chrome", () => {
  const PASSWORD = "correct horse battery staple";
  const login: FillCandidate = {
    id: "login-1", site: "example.com", hosts: ["login.example.com"], exactHost: false, username: "ada@example.com", source: "settings",
    secrets: async () => ({ password: PASSWORD, totp: null }),
  };
  const input: FillLoginInput = { candidates: async () => [login], available: async () => [login] };
  const grant: Grant = { grant: "g1", botId: "b1", via: "open", url: "https://login.example.com/", title: "Sign in", heldByPerson: false };

  /** A link whose extension answers status with the page, asks for the emailed code mid-fill, then reports `result`. */
  function chrome(result: (otp: OtpSupplied | undefined) => FillLoginResult) {
    const sent: Sent[] = [];
    let ops!: OpClient;
    ops = new OpClient((one) => {
      sent.push(one);
      if (one.t !== "op") return;
      queueMicrotask(async () => {
        if (one.op === "status") return ops.receive({ v: 1, t: "result", opId: one.opId, ok: true, value: { url: "https://login.example.com/sign-in", title: "Sign in" }, elapsedMs: 1 });
        await ops.otpNeeded({ v: 1, t: "otp-needed", opId: one.opId });
        const supplied = sent.find((frame): frame is OtpSupplied => frame.t === "otp-supplied");
        ops.receive({ v: 1, t: "result", opId: one.opId, ok: true, value: result(supplied), elapsedMs: 5 });
      });
    });
    const link = { sessionId: "s1", ops, noteThread: () => undefined, personControl: { held: () => false } } as unknown as LiveLink;
    return { link, sent };
  }

  it("sends one fillLogin op and types the code it read from the mailbox when the extension asks mid-fill", async () => {
    const { link, sent } = chrome((otp) => ({ filled: otp?.otp ? ["username", "password", "otp"] : ["username", "password"], submitted: true, url: "https://example.com/home", title: "Home" }));
    const typed = vi.fn();
    const remembered: string[] = [];
    const outcome = await fillLoginInChrome(input, {
      link, botId: "b1", threadId: "t1", tab: () => grant, remember: (value) => remembered.push(value),
      emailCode: async (): Promise<EmailCodeAnswer> => ({ kind: "code", code: "481516", typed }),
    });
    const fills = sent.filter((frame): frame is OpRequest => frame.t === "op" && frame.op === "fillLogin");
    expect(fills).toHaveLength(1);
    expect(fills[0]!.args).toMatchObject({ loginSite: "example.com", hosts: ["login.example.com"], username: "ada@example.com", password: PASSWORD, emailedOtp: true, submit: true });
    expect(sent.find((frame) => frame.t === "otp-supplied")).toEqual({ v: 1, t: "otp-supplied", opId: fills[0]!.opId, otp: "481516" });
    expect(outcome).toMatchObject({ ok: true, host: "login.example.com", loginId: "login-1", filled: ["username", "password", "code"] });
    expect(outcome.text).toContain("and submitted it");
    expect(outcome.text.endsWith(FROM_MAILBOX)).toBe(true);
    expect(outcome.text).not.toContain(PASSWORD);
    expect(outcome.text).not.toContain("481516");
    expect(typed).toHaveBeenCalledOnce();
    expect(remembered).toEqual([PASSWORD, "481516"]);
  });

  it("answers the extension with no code and why when the mailbox has none, and tells the bot", async () => {
    const { link, sent } = chrome(() => ({ filled: ["username", "password"], submitted: true, url: "https://login.example.com/verify", title: "Verify", stopped: "code-needed" }));
    const outcome = await fillLoginInChrome(input, {
      link, botId: "b1", threadId: "t1", tab: () => grant, remember: () => undefined,
      emailCode: async (): Promise<EmailCodeAnswer> => ({ kind: "miss", why: "not-found" }),
    });
    expect(sent.find((frame) => frame.t === "otp-supplied")).toMatchObject({ otp: null, miss: `${CODE_MISS["not-found"]} ${CODE_FROM_PERSON}` });
    expect(outcome.ok).toBe(true);
    expect(outcome.text).toContain("The page now asks for a one-time code");
    expect(outcome.text).toContain(CODE_MISS["not-found"]);
    expect(outcome.text, "MausBot refuses a code the bot types in the person's Chrome").not.toContain(CODE_FROM_INBOX);
    expect(outcome.text.endsWith(CODE_FROM_PERSON)).toBe(true);
  });

  it("asks for no emailed code without a mailbox, and offers one when the page wants it", async () => {
    const { link, sent } = chrome(() => ({ filled: [], submitted: false, url: "https://login.example.com/verify", title: "Verify", stopped: "code-needed" }));
    const outcome = await fillLoginInChrome(input, { link, botId: "b1", threadId: "t1", tab: () => grant, remember: () => undefined });
    const fill = sent.find((frame): frame is OpRequest => frame.t === "op" && frame.op === "fillLogin")!;
    expect(fill.args).not.toHaveProperty("emailedOtp");
    expect(outcome.ok).toBe(false);
    expect(outcome.text).toContain("asks for a one-time code");
    expect(outcome.text, "MausBot refuses a code the bot types in the person's Chrome").not.toContain(CODE_FROM_INBOX);
    expect(outcome.text.endsWith(CODE_FROM_PERSON)).toBe(true);
  });

  it("refuses before any op on a tab the person holds, or with no tab", async () => {
    const sent: Sent[] = [];
    const ops = new OpClient((one) => sent.push(one));
    const held = { sessionId: "s1", ops, noteThread: () => undefined, personControl: { held: () => true } } as unknown as LiveLink;
    expect((await fillLoginInChrome(input, { link: held, botId: "b1", threadId: "t1", tab: () => grant, remember: () => undefined })).text).toBe(REFUSAL_TEXT["held-by-person"]);
    expect((await fillLoginInChrome(input, { link: held, botId: "b1", threadId: "t1", tab: () => null, remember: () => undefined })).text).toContain("No tab is open for you");
    expect(sent).toEqual([]);
  });

  it("uses the live username and rules when re-read before filling, and sends no fillLogin op on a mismatch", async () => {
    const { link, sent } = chrome(() => ({ filled: ["username", "password"], submitted: true, url: "https://example.com/home", title: "Home" }));
    const updated: FillCandidate = {
      ...login, username: "old@example.com", source: "bitwarden",
      prepare: async () => ({
        login: { ...login, hosts: ["login.example.com"], exactHost: true, username: "fresh@example.com", source: "bitwarden" },
        secrets: { password: "fake-fresh-chrome-pass", totp: null },
      }),
    };
    const remembered: string[] = [];
    const ok = await fillLoginInChrome({ candidates: async () => [updated], available: async () => [updated] },
      { link, botId: "b1", threadId: "t1", tab: () => grant, remember: (value) => remembered.push(value) });
    const fill = sent.find((frame): frame is OpRequest => frame.t === "op" && frame.op === "fillLogin");
    expect(fill?.args).toMatchObject({ hosts: ["login.example.com"], exact: true, username: "fresh@example.com", password: "fake-fresh-chrome-pass" });
    expect(remembered).toEqual(["fake-fresh-chrome-pass"]);
    expect(ok.ok).toBe(true);
    expect(ok.text).toContain("fresh@example.com");
    const blocked = chrome(() => ({ filled: [], submitted: false, url: "https://login.example.com/sign-in", title: "Sign in" }));
    const rejected: FillCandidate = { ...login, source: "bitwarden", prepare: async () => null };
    const denied = await fillLoginInChrome({ candidates: async () => [rejected], available: async () => [rejected] },
      { link: blocked.link, botId: "b1", threadId: "t1", tab: () => grant, remember: () => undefined });
    expect(denied.ok).toBe(false);
    expect(blocked.sent.filter((frame): frame is OpRequest => frame.t === "op" && frame.op === "fillLogin")).toEqual([]);
    const mismatch = chrome(() => ({ filled: [], submitted: false, url: "https://login.example.com/sign-in", title: "Sign in" }));
    const renamed = await fillLoginInChrome({ username: "old@example.com", candidates: async () => [updated], available: async () => [updated] },
      { link: mismatch.link, botId: "b1", threadId: "t1", tab: () => grant, remember: () => undefined });
    expect(renamed.ok).toBe(false);
    expect(renamed.text).toContain("has the username");
    expect(mismatch.sent.filter((frame): frame is OpRequest => frame.t === "op" && frame.op === "fillLogin")).toEqual([]);
  });
});

describe("the login site check shared with MausBot", () => {
  it("imports nothing from Node, so the extension can run it", () => {
    const source = readFileSync(join(import.meta.dirname, "../../../shared/logins.ts"), "utf8");
    expect(source).not.toMatch(/from\s+["']node:/);
    expect(source).not.toMatch(/from\s+["'](fs|path|crypto|os|url)["']/);
  });

  it("fills a login on its site or its sign-in hosts over https only", () => {
    const place = loginPlace("example.com", ["login.microsoftonline.com"]);
    expect(loginOriginCheck("https://accounts.example.com/sign-in", place)).toEqual({ ok: true, pageHost: "accounts.example.com" });
    expect(loginOriginCheck("https://login.microsoftonline.com/", place)).toMatchObject({ ok: true });
    expect(loginOriginCheck("https://example.org/", place)).toMatchObject({ ok: false, reason: "host" });
    expect(loginOriginCheck("http://example.com/", place)).toMatchObject({ ok: false, reason: "insecure" });
    expect(loginMatchesHost(loginPlace("alice.github.io"), "bob.github.io")).toBe(false);
  });
});
