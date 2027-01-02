// @vitest-environment happy-dom
// The inbox panel as a tab: a searchable list of three-line rows, and a line read in full with the bot's words in context,
// answered there (a question's choices as cards, a note, send), which then gives way to the next line.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({
  calls: [] as Array<{ path: string; method: string; body?: unknown }>,
  context: [] as unknown[],
  pages: {} as Record<string, unknown[]>,
  failPath: null as string | null,
  holdPath: null as { path: string; resolve?: () => void; reject?: (error: Error) => void } | null,
  savedChoices: [] as Array<{ id: string; name: string }>,
}));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("../../state/api", () => ({
  api: vi.fn(async (path: string, init?: RequestInit) => {
    server.calls.push({ path, method: init?.method ?? "GET", ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (server.holdPath && path === server.holdPath.path) {
      await new Promise<void>((resolve, reject) => {
        server.holdPath!.resolve = resolve;
        server.holdPath!.reject = reject;
      });
    }
    if (server.failPath && path === server.failPath) throw new Error("Card is locked");
    if (/^\/api\/threads\/[\w-]+\/messages\?/.test(path)) return { messages: server.pages[path] ?? server.context };
    if (/^\/api\/bots\/[\w-]+\/secret-cards\/[\w-]+\/saved\?/.test(path)) return { choices: server.savedChoices };
    return null;
  }),
}));

import { setAdvancedMode } from "@/lib/interface-mode";
import { initialState, StoreContext, type AppState } from "@/state/store";
import { closeInbox, currentInboxPanel, currentInbox, openInbox, readInboxLine, setInboxView } from "@/state/inbox";
import type { InboxRow, InboxView } from "../../../shared/inbox";
import { InboxPanel } from "./InboxPanel";
import { ThreadRefsContext } from "../ThreadRefs";
import { answerKindOf, choicesLine, headlineOf, nextAfter, recommendedOf } from "./inbox-answer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const AT = Date.now() - 60_000;
const hoster: InboxRow = {
  id: "q1", kind: "ask", tab: "needs-you", unread: true, at: AT, from: { name: "Planner", botId: "planner" },
  origin: { botId: "planner", threadId: "plan-thread", title: "Self-hosting setup", messageId: "q1" }, text: "Who is the self-hoster?",
  card: {
    title: "A question", subtitle: "Who is the self-hoster?", options: [], requestId: "req-q1", requestType: "question",
    questionRequest: { version: 1, questions: [{ question: "Who is the self-hoster?", header: "Q1: who is the self-hoster", options: [
      { label: "Small team (Recommended)", description: "One workspace on their own cloud or VPS" },
      { label: "Enterprise", description: "On-prem or private VPC" },
      { label: "Solo developer", description: "One box or a laptop" },
    ] }] },
  },
};
const why: InboxRow = {
  id: "q2", kind: "ask", tab: "needs-you", unread: true, at: AT - 1, from: { name: "Planner", botId: "planner" },
  origin: { botId: "planner", threadId: "plan-other", title: "Self-hosting setup", messageId: "q2" }, text: "Why are we doing it?",
  card: { title: "A question", subtitle: "Why are we doing it?", options: ["Trust and data control", "Open-source adoption"], requestId: "req-q2", requestType: "question" },
};
const news: InboxRow = {
  id: "n1", kind: "result", tab: "info", unread: false, at: AT - 2, from: { name: "Reporter", botId: "reporter" },
  origin: { botId: "reporter", threadId: "rep-daily", title: "Daily digest", messageId: "n1" }, text: "Daily digest: 3 new leads.",
};
const placeView = (rows: InboxRow[]): InboxView => ({ botId: null, threadId: null, rows, anchor: null });

let root: Root;
const dispatch = vi.fn();
const mount = () => act(async () => {
  root.render(createElement(StoreContext.Provider,
    { value: { state: { ...initialState, bots: [] } as AppState, dispatch, flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as never }, createElement(InboxPanel)));
});
const click = (selector: string) => act(async () => { document.querySelector<HTMLElement>(selector)!.click(); });
const type = (element: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
});
const listed = () => [...document.querySelectorAll<HTMLElement>("[data-inbox-row]")].map((row) => row.dataset.inboxRow);

beforeEach(() => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  server.calls.length = 0;
  server.context = [];
  server.pages = {};
  server.failPath = null;
  server.holdPath = null;
  server.savedChoices = [];
  dispatch.mockClear();
  setInboxView(placeView([hoster, why, news]));
  openInbox();
});
afterEach(() => {
  act(() => root.unmount());
  closeInbox();
  setInboxView(null);
  document.body.innerHTML = "";
  setAdvancedMode(false);
});

describe("the inbox's words", () => {
  it("marks the recommended choice, joins the choices and says what a line is about", () => {
    expect(recommendedOf("Small team (Recommended)")).toEqual({ label: "Small team", recommended: true });
    expect(recommendedOf("Enterprise")).toEqual({ label: "Enterprise", recommended: false });
    expect(choicesLine(hoster)).toBe("Small team (recommended) / Enterprise / Solo developer");
    expect(choicesLine(news)).toBeNull();
    expect(headlineOf(hoster)).toBe("Q1: who is the self-hoster");
    expect(headlineOf(why)).toBe("Why are we doing it?");
    expect(answerKindOf(hoster)).toBe("question");
    expect(answerKindOf({ ...news, replies: true, kind: "message" })).toBe("reply");
    expect(answerKindOf({ ...news, tab: "done" })).toBe("none");
    expect(nextAfter(["a", "b", "c"], "b")).toBe("c");
    expect(nextAfter(["a", "b", "c"], "c")).toBe("b");
    expect(nextAfter(["a"], "a")).toBeNull();
  });

  it("keys a password, a sign-in and an app to connect by what the line waits on the person for", () => {
    const secret: InboxRow = { ...news, kind: "ask", tab: "needs-you", secret: { target: "custom", label: "Stripe key", description: "", placeholder: "", helpUrl: "", requestKey: "k" } as unknown as InboxRow["secret"] };
    const signIn: InboxRow = { ...news, kind: "ask", tab: "needs-you", signIn: { url: "https://shop.test", site: "shop.test", place: "browser" } as InboxRow["signIn"] };
    const connect: InboxRow = { ...news, kind: "ask", tab: "needs-you", connector: { label: "Gmail", description: "Read mail", resumeKey: "r1" } as InboxRow["connector"] };
    expect(answerKindOf(secret)).toBe("password");
    expect(answerKindOf(signIn)).toBe("sign-in");
    expect(answerKindOf(connect)).toBe("connect");
    expect(answerKindOf({ ...signIn, signIn: { ...signIn.signIn!, done: true } })).toBe("none");
    expect(answerKindOf({ ...secret, secret: { ...secret.secret!, provided: true } })).toBe("none");
    expect(headlineOf(signIn)).toBe("Sign in to shop.test");
    expect(headlineOf(connect)).toBe("Connect Gmail");
  });
});

describe("the inbox tab", () => {
  it("is a tab with its count that closes, and lists three-line rows a search filters", async () => {
    setAdvancedMode(true);
    await mount();
    const chip = document.querySelector("[data-inbox-tab-chip]")!;
    expect(chip.textContent).toContain("Inbox");
    expect(chip.querySelector("[data-inbox-tab-count]")!.textContent).toBe("2");
    expect(listed()).toEqual(["q1", "q2", "n1"]);
    const first = document.querySelector('[data-inbox-row="q1"]')!;
    expect(first.querySelector("[data-inbox-from]")!.textContent).toBe("Planner");
    expect(first.querySelector("[data-inbox-subject]")!.textContent).toBe("Q1: who is the self-hoster");
    expect(first.querySelector("[data-inbox-choices]")!.textContent).toBe("Small team (recommended) / Enterprise / Solo developer");
    expect(document.querySelector('[data-inbox-row="n1"] [data-inbox-choices]')).toBeNull();
    await type(document.querySelector<HTMLInputElement>('input[type="search"]')!, "digest");
    expect(listed()).toEqual(["n1"]);
    await type(document.querySelector<HTMLInputElement>('input[type="search"]')!, "nothing like it");
    expect(listed()).toEqual([]);
    expect(document.body.textContent).toContain("Nothing in the inbox matches.");
    await click('[aria-label="Close inbox"]');
    expect(currentInboxPanel().open).toBe(false);
  });
});

describe("a line read in full", () => {
  it("shows where it is with steps up and down, the way it came, and the bot's words before it in context", async () => {
    server.context = [
      { id: "m0", role: "user", kind: "text", text: "Set up self-hosting", at: AT - 10 },
      { id: "m1", role: "bot", kind: "text", text: "Grilling round 1. **A small team** first.", at: AT - 5 },
    ];
    await mount();
    await click('[data-inbox-row="q1"] > button');
    expect(document.querySelector("[data-inbox-position]")!.textContent).toBe("1 of 3");
    expect(document.querySelector("nav")!.textContent).toContain("Self-hosting setup");
    expect(document.querySelector("nav")!.textContent).toContain("Q1: who is the self-hoster");
    expect(server.calls).toContainEqual({ path: "/api/threads/plan-thread/messages?limit=8&before=q1", method: "GET" });
    const words = document.querySelector("[data-inbox-words]")!;
    expect(words.textContent).toContain("Grilling round 1.");
    expect(words.querySelector("strong")?.textContent, "drawn as the chat's Markdown").toBe("A small team");
    expect(words.textContent, "what the person said is not the bot's").not.toContain("Set up self-hosting");
    await click('[aria-label="Next"]');
    expect(currentInboxPanel().reading).toBe("q2");
    expect(document.querySelector("[data-inbox-position]")!.textContent).toBe("2 of 3");
    await click('[aria-label="Previous"]');
    expect(currentInboxPanel().reading).toBe("q1");
    await click('[aria-label="Back to the list"]');
    expect(currentInboxPanel().reading).toBeNull();
  });

  it("shows a routine's question in the report that asked it, not the report before it, and alone when that report can't be read", async () => {
    const asked = (id: string, at: number): InboxRow => ({
      id, kind: "ask", tab: "needs-you", unread: true, at, from: { name: "Scout", botId: "scout" },
      origin: { botId: "scout", threadId: "scout-results", title: "Results", messageId: id }, text: "Which day should we ask Maya to hold?",
    });
    const report = { id: "north", role: "bot", kind: "text", at: AT, text: "North Hall: Maya can hold Tuesday or Thursday until noon.\n\nWhich day should we ask Maya to hold?" };
    server.pages = {
      "/api/threads/scout-results/messages?limit=8&before=north": [{ id: "south", role: "bot", kind: "text", text: "South Hall is booked for Wednesday.", at: AT - 60_000 }],
      "/api/threads/scout-results/messages?limit=1&around=north": [report],
    };
    server.failPath = "/api/threads/scout-results/messages?limit=1&around=gone";
    setInboxView(placeView([asked("north", AT), asked("gone", AT - 1)]));
    await act(async () => { readInboxLine("north"); });
    await mount();
    const words = () => document.querySelector("[data-inbox-words]")!.textContent!;
    expect(words()).toContain("Maya can hold Tuesday or Thursday until noon.");
    expect(words()).not.toContain("South Hall");
    expect(words().split("Which day should we ask Maya to hold?").length - 1, "the question once").toBe(1);
    expect(server.calls.map((call) => call.path)).not.toContain("/api/threads/scout-results/messages?limit=8&before=north");

    await click('[aria-label="Next"]');
    expect(currentInboxPanel().reading).toBe("gone");
    expect(words()).toBe("Which day should we ask Maya to hold?");
  });

  it("answers a question with its choices as cards, a number key and a note, where it was asked, then moves to the next line", async () => {
    await mount();
    await click('[data-inbox-row="q1"] > button');
    const options = [...document.querySelectorAll<HTMLElement>("[data-inbox-option]")];
    expect(options.map((option) => option.dataset.inboxOption)).toEqual(["Small team", "Enterprise", "Solo developer"]);
    expect(options[0]!.querySelector("[data-inbox-recommended]")?.textContent).toBe("Recommended");
    expect(options[1]!.textContent).toContain("On-prem or private VPC");
    expect(document.querySelector<HTMLButtonElement>("[data-inbox-send]")!.disabled, "nothing to send yet").toBe(true);
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "2", bubbles: true })); });
    expect(options[1]!.getAttribute("aria-checked")).toBe("true");
    await type(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Add a note"]')!, "Mostly agencies");
    await click("[data-inbox-send]");
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "decideRequest", threadId: "plan-thread", requestId: "req-q1", behavior: "answer" }));
    const sent = dispatch.mock.calls.find(([action]) => action.type === "decideRequest")![0].message as string;
    expect(sent).toContain("Q: Who is the self-hoster?\nA: Enterprise, Mostly agencies");
    expect(currentInbox()!.rows.find((row) => row.id === "q1")!.tab, "it leaves the list at once").toBe("done");
    expect(currentInboxPanel().reading, "the next line opens").toBe("q2");
    expect(document.querySelector('[data-inbox-reading="q2"]')).not.toBeNull();
  });

  it("goes back to the list once the last line waiting is answered, and × closes a question unanswered", async () => {
    setInboxView(placeView([why]));
    await act(async () => { readInboxLine("q2"); });
    await mount();
    await click('[data-inbox-option="Trust and data control"]');
    await click("[data-inbox-send]");
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "decideRequest", threadId: "plan-other", requestId: "req-q2", behavior: "answer", message: "Trust and data control" }));
    expect(currentInboxPanel().reading).toBeNull();
    expect(document.querySelector("[data-inbox-list]")).not.toBeNull();

    dispatch.mockClear();
    setInboxView(placeView([hoster]));
    await act(async () => { readInboxLine("q1"); });
    await click('[data-inbox-answer="question"] [data-inbox-action="close"]');
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "decideRequest", threadId: "plan-thread", requestId: "req-q1", behavior: "answer" }));
    expect(currentInboxPanel().reading).toBeNull();
  });

  it("answers a password, a sign-in and an app to connect with the chat's own card for each", async () => {
    const base = { ...news, kind: "ask" as const, tab: "needs-you" as const };
    const rows: InboxRow[] = [
      { ...base, id: "pw", secret: { target: "custom", label: "Stripe key", description: "For the billing report", placeholder: "sk_live_…", helpUrl: "", requestKey: "k", reason: "To read invoices" } as unknown as InboxRow["secret"] },
      { ...base, id: "si", signIn: { url: "https://shop.test", site: "shop.test", place: "browser", reason: "To see the order" } as InboxRow["signIn"] },
      { ...base, id: "co", connector: { label: "Gmail", description: "Read mail", resumeKey: "r1", status: "required" } as InboxRow["connector"] },
    ];
    setInboxView(placeView(rows));
    await mount();
    for (const [id, kind, words] of [["pw", "password", "Stripe key"], ["si", "sign-in", "shop.test"], ["co", "connect", "Gmail"]] as const) {
      await act(async () => { readInboxLine(id); });
      const answer = document.querySelector<HTMLElement>(`[data-inbox-reading="${id}"] [data-inbox-answer-kind]`)!;
      expect(answer.dataset.inboxAnswerKind).toBe(kind);
      expect(answer.textContent, kind).toContain(words);
    }
  });

  it("reads news with Done, which moves on to what is left", async () => {
    await act(async () => { readInboxLine("n1"); });
    await mount();
    expect(document.querySelector("[data-inbox-answer-kind]")!.getAttribute("data-inbox-answer-kind")).toBe("none");
    expect(document.querySelector("[data-inbox-words]")!.textContent).toContain("Daily digest: 3 new leads.");
    await click('[data-inbox-reading] [data-inbox-action="done"]');
    expect(server.calls).toContainEqual({ path: "/api/inbox/n1/done", method: "POST" });
    expect(currentInboxPanel().reading, "news was last in the list: the line above it opens").toBe("q2");
  });

  it("dismisses a secret card from Inbox, settles the row, refreshes the inbox, and moves to the next line", async () => {
    const base = { ...news, kind: "ask" as const, tab: "needs-you" as const, unread: true };
    const pw: InboxRow = {
      ...base, id: "pw", at: AT,
      secret: { target: "customSecret", label: "Stripe key", description: "For billing", placeholder: "sk_live_…", helpUrl: "", requestKey: "k", delivery: "file", reason: "To read invoices" },
    };
    setInboxView(placeView([pw, why]));
    await act(async () => { readInboxLine("pw"); });
    await mount();
    server.calls.length = 0;
    await click('[data-inbox-reading="pw"] [aria-label="Not now"]');
    expect(server.calls).toContainEqual({ path: "/api/bots/reporter/secret-cards/pw/dismiss", method: "POST", body: { threadId: "rep-daily" } });
    expect(server.calls).toContainEqual({ path: "/api/inbox", method: "GET" });
    expect(currentInbox()!.rows.find((row) => row.id === "pw")!.tab).toBe("done");
    expect(currentInboxPanel().reading).toBe("q2");
  });

  it("shows an error and keeps a secret card open when dismissing fails", async () => {
    const pw: InboxRow = {
      ...news, id: "pw", kind: "ask", tab: "needs-you", unread: true, at: AT,
      secret: { target: "customSecret", label: "Stripe key", description: "For billing", placeholder: "sk_live_…", helpUrl: "", requestKey: "k", delivery: "file", reason: "To read invoices" },
    };
    server.failPath = "/api/bots/reporter/secret-cards/pw/dismiss";
    setInboxView(placeView([pw]));
    await act(async () => { readInboxLine("pw"); });
    await mount();
    await click('[data-inbox-reading="pw"] [aria-label="Not now"]');
    expect(document.querySelector('[data-inbox-reading="pw"] [role="alert"]')?.textContent).toContain("Card is locked");
    expect(currentInbox()!.rows.find((row) => row.id === "pw")!.tab).toBe("needs-you");
    expect(currentInboxPanel().reading).toBe("pw");
  });

  it("settles and refreshes Inbox after saving a custom secret or picking a Vault secret", async () => {
    const pw1: InboxRow = {
      ...news, id: "pw1", kind: "ask", tab: "needs-you", unread: true, at: AT,
      secret: { target: "customSecret", label: "Stripe key", description: "For billing", placeholder: "sk_live_…", helpUrl: "", requestKey: "k1", delivery: "file", reason: "To read invoices" },
    };
    const pw2: InboxRow = {
      ...news, id: "pw2", kind: "ask", tab: "needs-you", unread: true, at: AT - 1,
      secret: { target: "customSecret", label: "GitHub token", description: "For pushes", placeholder: "ghp_…", helpUrl: "", requestKey: "k2", delivery: "file", reason: "To push branches" },
    };
    server.savedChoices = [{ id: "vault-gh", name: "GitHub PAT" }];
    setInboxView(placeView([pw1, pw2]));
    await act(async () => { readInboxLine("pw1"); });
    await mount();
    server.calls.length = 0;
    await type(document.querySelector<HTMLInputElement>('[data-inbox-reading="pw1"] input[type="password"]')!, "sk_live_test_123");
    await act(async () => {
      document.querySelector<HTMLFormElement>('[data-inbox-reading="pw1"] form')!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(server.calls).toContainEqual({ path: "/api/bots/reporter/secret-cards/pw1/save", method: "POST", body: { threadId: "rep-daily", value: "sk_live_test_123" } });
    expect(server.calls).toContainEqual({ path: "/api/inbox", method: "GET" });
    expect(currentInbox()!.rows.find((row) => row.id === "pw1")!.tab).toBe("done");
    expect(currentInboxPanel().reading).toBe("pw2");

    await act(async () => {});
    server.calls.length = 0;
    await click('[data-inbox-reading="pw2"] [data-vault-choice="vault-gh"]');
    expect(server.calls).toContainEqual({ path: "/api/bots/reporter/secret-cards/pw2/use", method: "POST", body: { threadId: "rep-daily", itemId: "vault-gh" } });
    expect(server.calls).toContainEqual({ path: "/api/inbox", method: "GET" });
    expect(currentInbox()!.rows.find((row) => row.id === "pw2")!.tab).toBe("done");
    expect(currentInboxPanel().reading).toBeNull();
  });

  it("settles and refreshes Inbox when dismissing a connect card or cancelling a sign-in card", async () => {
    const co: InboxRow = {
      ...news, id: "co", kind: "ask", tab: "needs-you", unread: true, at: AT,
      connector: { slug: "gmail", label: "Gmail", description: "Read mail", resumeKey: "r1", status: "required" },
    };
    const si: InboxRow = {
      ...news, id: "si", kind: "ask", tab: "needs-you", unread: true, at: AT - 1,
      signIn: { url: "https://shop.test", site: "shop.test", place: "browser", reason: "To see the order" },
    };
    setInboxView(placeView([co, si]));
    await act(async () => { readInboxLine("co"); });
    await mount();
    server.calls.length = 0;
    await click('[data-inbox-reading="co"] [aria-label="Not now"]');
    expect(server.calls).toContainEqual({ path: "/api/bots/reporter/connector-cards/co/dismiss", method: "POST", body: { threadId: "rep-daily" } });
    expect(server.calls).toContainEqual({ path: "/api/inbox", method: "GET" });
    expect(currentInbox()!.rows.find((row) => row.id === "co")!.tab).toBe("done");
    expect(currentInboxPanel().reading).toBe("si");

    server.calls.length = 0;
    const cancel = [...document.querySelectorAll<HTMLButtonElement>('[data-inbox-reading="si"] button')].find((btn) => btn.textContent?.includes("Cancel"))!;
    await act(async () => { cancel.click(); });
    expect(server.calls).toContainEqual({ path: "/api/bots/reporter/sign-in-cards/si/cancel", method: "POST", body: { threadId: "rep-daily" } });
    expect(server.calls).toContainEqual({ path: "/api/inbox", method: "GET" });
    expect(currentInbox()!.rows.find((row) => row.id === "si")!.tab).toBe("done");
    expect(currentInboxPanel().reading).toBeNull();
  });

  it("does not leak a failed secret dismiss error onto the next secret card when stepping Next", async () => {
    const pw1: InboxRow = {
      ...news, id: "pw1", kind: "ask", tab: "needs-you", unread: true, at: AT,
      secret: { target: "customSecret", label: "Stripe key", description: "For billing", placeholder: "sk_live_…", helpUrl: "", requestKey: "k1", delivery: "file", reason: "To read invoices" },
    };
    const pw2: InboxRow = {
      ...news, id: "pw2", kind: "ask", tab: "needs-you", unread: true, at: AT - 1,
      secret: { target: "customSecret", label: "Webhook secret", description: "For hooks", placeholder: "whsec_…", helpUrl: "", requestKey: "k2", delivery: "file", reason: "To verify hooks" },
    };
    server.failPath = "/api/bots/reporter/secret-cards/pw1/dismiss";
    setInboxView(placeView([pw1, pw2]));
    await act(async () => { readInboxLine("pw1"); });
    await mount();
    await click('[data-inbox-reading="pw1"] [aria-label="Not now"]');
    expect(document.querySelector('[data-inbox-reading="pw1"] [role="alert"]')?.textContent).toContain("Card is locked");
    await click('[aria-label="Next"]');
    expect(currentInboxPanel().reading).toBe("pw2");
    expect(document.querySelector('[data-inbox-reading="pw2"] [role="alert"]')).toBeNull();
  });

  it("settles the original connect card when stepping Next mid-dismiss, guards duplicate clicks, and surfaces dismiss errors", async () => {
    const co1: InboxRow = {
      ...news, id: "co1", kind: "ask", tab: "needs-you", unread: true, at: AT,
      connector: { slug: "gmail", label: "Gmail", description: "Read mail", resumeKey: "r1", status: "required" },
    };
    const co2: InboxRow = {
      ...news, id: "co2", kind: "ask", tab: "needs-you", unread: true, at: AT - 1,
      connector: { slug: "slack", label: "Slack", description: "Post updates", resumeKey: "r2", status: "required" },
    };
    server.holdPath = { path: "/api/bots/reporter/connector-cards/co1/dismiss" };
    setInboxView(placeView([co1, co2]));
    await act(async () => { readInboxLine("co1"); });
    await mount();
    server.calls.length = 0;
    await click('[data-inbox-reading="co1"] [aria-label="Not now"]');
    await click('[data-inbox-reading="co1"] [aria-label="Not now"]');
    expect(server.calls.filter((call) => call.path.endsWith("/co1/dismiss"))).toHaveLength(1);
    await click('[aria-label="Next"]');
    expect(currentInboxPanel().reading).toBe("co2");
    await act(async () => { server.holdPath!.resolve!(); await Promise.resolve(); });
    expect(currentInbox()!.rows.find((row) => row.id === "co1")!.tab).toBe("done");
    expect(currentInbox()!.rows.find((row) => row.id === "co2")!.tab).toBe("needs-you");
    expect(currentInboxPanel().reading).toBe("co2");

    server.holdPath = null;
    server.failPath = "/api/bots/reporter/connector-cards/co2/dismiss";
    await click('[data-inbox-reading="co2"] [aria-label="Not now"]');
    expect(document.querySelector('[data-inbox-reading="co2"] [role="alert"]')?.textContent).toContain("Card is locked");
    expect(currentInbox()!.rows.find((row) => row.id === "co2")!.tab).toBe("needs-you");
  });

  it("resolves relative chat links in a local inbox message against its origin even when a cloud bot is selected", async () => {
    const localMsg: InboxRow = {
      id: "link1", kind: "result", tab: "info", unread: false, at: AT, from: { name: "Planner", botId: "planner" },
      origin: { botId: "planner", threadId: "plan-thread", title: "Self-hosting setup", messageId: "link1" },
      text: "See [Review](/chat/review-42) for details.",
    };
    server.context = [
      { id: "m1", role: "bot", kind: "text", text: "Earlier [Review](/chat/review-42).", at: AT - 5 },
    ];
    setInboxView(placeView([localMsg]));
    await act(async () => { readInboxLine("link1"); });
    await act(async () => {
      root.render(createElement(StoreContext.Provider,
        { value: { state: { ...initialState, bots: [] } as AppState, dispatch, flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as never },
        createElement(ThreadRefsContext.Provider, {
          value: {
            currentBotId: "cloud:planner",
            threads: [
              { botId: "planner", botName: "Planner", threadId: "review-42", title: "Local review" },
              { botId: "cloud:planner", botName: "Planner", threadId: "cloud:review-42", title: "Cloud review" },
            ],
          },
        }, createElement(InboxPanel))));
    });
    const links = [...document.querySelectorAll<HTMLElement>("[data-inbox-words] [data-thread-link]")].map((el) => el.dataset.threadLink);
    expect(links).toEqual(["review-42", "review-42"]);
  });

  it("settles and refreshes Inbox when skipping a handoff sign-in card", async () => {
    const handoff: InboxRow = {
      ...news, id: "ho1", kind: "ask", tab: "needs-you", unread: true, at: AT,
      signIn: { url: "https://shop.test/login", site: "shop.test", place: "browser", need: "sign_in", instruction: "Finish signing in to shop.test" },
    };
    setInboxView(placeView([handoff]));
    await act(async () => { readInboxLine("ho1"); });
    await mount();
    server.calls.length = 0;
    const skip = [...document.querySelectorAll<HTMLButtonElement>('[data-inbox-reading="ho1"] button')].find((btn) => btn.textContent?.includes("Skip"))!;
    await act(async () => { skip.click(); });
    expect(server.calls).toContainEqual({ path: "/api/bots/reporter/sign-in-cards/ho1/cancel", method: "POST", body: { threadId: "rep-daily" } });
    expect(server.calls).toContainEqual({ path: "/api/inbox", method: "GET" });
    expect(currentInbox()!.rows.find((row) => row.id === "ho1")!.tab).toBe("done");
    expect(currentInboxPanel().reading).toBeNull();
  });
});
