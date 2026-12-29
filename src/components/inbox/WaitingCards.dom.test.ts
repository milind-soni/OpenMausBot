// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BoardItem } from "../../../shared/board";
import type { InboxRow } from "../../../shared/inbox";
import type { AppState, Bot, Message } from "@/state/store";

const sent = vi.hoisted(() => ({ calls: [] as Array<{ path: string; body: unknown }>, fail: null as Error | null, board: [] as unknown[], known: true }));
vi.mock("./home-ready", () => ({ useHomeReady: () => true, useWaitingKnown: () => sent.known }));
vi.mock("@/lib/default-bot", async (original) => ({ ...await original<typeof import("@/lib/default-bot")>(), useViewerEmail: () => "ada@acme.test" }));
vi.mock("@/state/api", async (original) => ({ ...await original<typeof import("@/state/api")>(), api: vi.fn(async (path: string, init?: RequestInit) => {
  sent.calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
  if (path === "/api/board") return { items: sent.board, you: "me" };
  if (sent.fail) throw sent.fail;
  return { item: { ...WORK, updatedAt: 99, handoff: { ...WORK.handoff, phase: "accepted" } } };
}) }));

const { initialState, StoreContext } = await import("@/state/store");
const { ApiError } = await import("@/state/api");
const { closeInbox, currentInboxPanel, setInboxView } = await import("@/state/inbox");
const { setTeamPeople } = await import("@/state/team-people");
const { approvalRow, inboxView, messageRow, questionRow } = await import("@/testing/inbox-fixture");
const { WorkKeeper } = await import("@/testing/work-keeper");
const { asMessage } = await import("./inbox-answer");
const { InboxCardSlot, InboxFoot, SignInUnlessAsked } = await import("./InboxCard");
await (await import("../lazy-views")).WaitingCards.preload();

const WORK: BoardItem = { threadId: "work", groupId: "g", title: "Send the pricing", state: "ready", needs: [], labels: {}, attempts: 0, createdAt: 1, updatedAt: 2,
  createdBy: { kind: "person", id: "olive", name: "Olive Park" }, forPerson: { key: "me", name: "Ada" }, handoff: { target: { kind: "person", key: "me", name: "Ada" }, review: true, phase: "assigned", deliveries: [] } };
const maus = (messages: Message[] = []) => ({ id: "maus", name: "MausBot", threadId: "inbox", color: "gray", defaultBot: { person: "ada@acme.test" }, tasks: [], messages }) as unknown as Bot;
const line = (row: InboxRow) => ({ ...asMessage(row), inbox: { kind: row.kind, from: row.from } }) as Message;
const dispatch = vi.fn();
let root: Root;
const draw = (bot: Bot, child: ReactElement = createElement(InboxFoot, { bot }), teamLayout = true) => act(async () => root.render(createElement(StoreContext.Provider, { value: {
  state: { ...initialState, bots: [bot, { id: "scout", name: "Scout", color: "blue", threadId: "s", tasks: [], messages: [] }], groups: [{ id: "g", name: "Launch week", threadId: "gt", memberIds: [], tasks: [], messages: [] }],
    instances: [{ instanceId: "claude", displayName: "Claude" }], config: { team: { id: "acme", name: "Acme", role: "admin" }, features: { teamLayout } } } as unknown as AppState,
  dispatch, flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as never }, createElement(WorkKeeper), child)));
const things = () => [...document.querySelectorAll<HTMLElement>("[data-waiting]")].map((one) => one.dataset.waiting);
const press = (words: string) => act(async () => { [...document.querySelectorAll<HTMLElement>("button")].find((button) => button.textContent === words)!.click(); });
const needs = (items: unknown[]) => setTeamPeople({ people: [], me: null, admin: true, needsYou: items } as never);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  sent.calls = []; sent.fail = null; sent.board = []; sent.known = true;
  dispatch.mockReset();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => { root.unmount(); setTeamPeople(null); setInboxView(null); closeInbox(); });
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("what waits, at the foot of MausBot's chat", () => {
  it("is nothing while nothing waits, or while the one ask is above the composer", async () => {
    setInboxView(inboxView([messageRow]));
    await draw(maus([line(messageRow)]));
    expect(document.querySelector("[data-inbox-card]")).toBeNull();
    await act(async () => setInboxView(inboxView([approvalRow])));
    await draw(maus([line(approvalRow)]));
    expect(document.querySelector("[data-inbox-card]")).toBeNull();
  });

  it("answers an ask from further up right there, and offers no other inbox", async () => {
    setInboxView(inboxView([questionRow, messageRow]));
    await draw(maus([line(questionRow), { id: "said", role: "user", kind: "text", text: "ok", at: 1 } as Message]));
    expect(things()).toEqual(["ask"]);
    expect(document.body.textContent).not.toMatch(/Open inbox|for your info|need you/);
    await press("Pricing");
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "decideRequest", threadId: "inbox", requestId: "req-question", behavior: "answer", message: "Pricing" }));
  });

  it("asks once whether someone may use a bot, and says who and which", async () => {
    setInboxView(inboxView([{ ...questionRow, text: "Bob can view Payroll.", card: { ...questionRow.card!, options: ["Allow", "Not now"], accessRequest: { botId: "payroll", botName: "Payroll", email: "bob@acme.test", name: "Bob Chen" } } as never }]));
    await draw(maus());
    expect(document.querySelector("[data-waiting=ask]")!.textContent).toBe("Bob Chen wants to use PayrollNot nowAllow");
    await press("Allow");
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "decideRequest", threadId: "inbox", requestId: "req-question", behavior: "answer", message: "Allow" }));
    expect([...document.querySelectorAll<HTMLButtonElement>("[data-waiting=ask] button")].every((button) => button.disabled)).toBe(true);
    await act(async () => (dispatch.mock.lastCall![0] as { onError(reason: string): void }).onError("TypeError: Failed to fetch"));
    expect(document.querySelector("[data-waiting=ask]")!.textContent).toBe("Bob Chen wants to use PayrollNot nowAllowCouldn't send your answer. Try again.");
    expect(dispatch).toHaveBeenLastCalledWith({ type: "error", message: null });
  });

  it("holds what has to be fixed before anything ever arrived, with its one action", async () => {
    setInboxView({ botId: null, threadId: null, rows: [], anchor: null });
    needs([{ kind: "signed-out", id: "s", at: 1, instanceId: "claude", botIds: ["scout", "maus"] }]);
    await draw(maus());
    expect(document.body.textContent).toBe("Claude is signed outScout and 1 other bot can't answer until this is fixed.Sign in");
    await press("Sign in");
    expect(dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "engines" });
  });

  it("lets go of an ask once its line in the chat is answered, before the list is read again", async () => {
    setInboxView(inboxView([questionRow]));
    const said = { id: "said", role: "user", kind: "text", text: "ok", at: 1 } as Message, asked = line(questionRow);
    await draw(maus([asked, said]));
    expect(things()).toEqual(["ask"]);
    await draw(maus([{ ...asked, card: { ...asked.card!, answered: "answer" } }, said]));
    expect(things()).toEqual([]);
  });

  it("asks for a sign-in once in a chat", async () => {
    const chat = (instanceId: string, teamLayout = true) => draw({ ...maus(), modelSelection: { instanceId } } as Bot, createElement(SignInUnlessAsked, { bot: { ...maus(), modelSelection: { instanceId } } as Bot, children: "Sign in to Claude" }), teamLayout);
    needs([{ kind: "signed-out", id: "s", at: 1, instanceId: "claude", botIds: ["maus"] }]);
    await chat("claude");
    expect(document.body.textContent).toBe("");
    await chat("codex");
    expect(document.body.textContent).toBe("Sign in to Claude");
    await chat("claude", false);
    expect(document.body.textContent).toBe("Sign in to Claude");
  });

  it("opens a question from another chat at its card, and an approval with a word that is true", async () => {
    needs([{ kind: "question", id: "card", at: 1, botId: "scout", threadId: "s", text: "Which laptop?" }, { kind: "question", id: "run", at: 2, botId: "scout", threadId: "t", text: "Approve: git push", textCode: "chat.notice.approve" }]);
    await draw(maus());
    await press("Open");
    expect(dispatch).toHaveBeenCalledWith({ type: "focusMessage", threadId: "t", messageId: "run" });
    await press("Answer");
    expect(dispatch).toHaveBeenCalledWith({ type: "focusMessage", threadId: "s", messageId: "card" });
  });

  it("shows three and opens the rest in place", async () => {
    needs([1, 2, 3, 4, 5].map((n) => ({ kind: "question", id: `q${n}`, at: n, botId: "scout", threadId: `t${n}`, text: `Question ${n}` })));
    await draw(maus());
    expect(things()).toHaveLength(3);
    await press("2 more");
    expect(things()).toHaveLength(5);
  });

  it("moves nothing for a newer one once three are showing: it joins the count", async () => {
    const out = (at: number) => ({ kind: "place", id: `p${at}`, at, place: { name: `Place ${at}` }, botIds: ["scout"], threadId: "s" });
    const shown = () => [...document.querySelectorAll("[data-waiting]")].map((one) => one.textContent);
    await draw(maus());
    await act(async () => needs([out(1), out(2), out(3)]));
    const three = shown();
    expect(three).toHaveLength(3);
    await act(async () => needs([out(1), out(2), out(3), out(9)]));
    expect(shown()).toEqual(three);
    await press("1 more");
    expect(shown().slice(1)).toEqual(three);
  });

  it("shows the newest, whichever read answered first, until all that waits is known", async () => {
    const ask = (at: number) => ({ kind: "question", id: `q${at}`, at, botId: "scout", threadId: `t${at}`, text: `Question ${at}` });
    const shown = () => [...document.querySelectorAll<HTMLElement>("[data-waiting]")].map((one) => Number(/Question (\d)/.exec(one.textContent!)![1]));
    sent.known = false;
    needs([1, 2, 3].map(ask));
    await draw(maus());
    expect(shown()).toEqual([3, 2, 1]);
    await act(async () => needs([1, 2, 3, 4, 5].map(ask)));
    expect(shown()).toEqual([5, 4, 3]);
    [...document.querySelectorAll<HTMLElement>("[data-waiting]")][2]!.querySelector("button")!.focus();
    sent.known = true;
    await act(async () => needs([1, 2, 3, 4, 5, 6].map(ask)));
    expect(shown(), "a card being answered is not taken away").toEqual([6, 5, 3]);
    await act(async () => needs([1, 2, 3, 4, 5, 6, 7].map(ask)));
    expect(shown()).toEqual([6, 5, 3]);
  });

  it("takes work given to the person, and it is done waiting", async () => {
    sent.board = [WORK];
    await draw(maus());
    expect(document.querySelector("[data-waiting=work]")!.textContent).toBe("Olive Park gave you thisSend the pricingOpenAccept");
    await press("Accept");
    expect(sent.calls).toContainEqual({ path: "/api/board/items/work", body: { action: "accept", expectedAt: 2 } });
    expect(document.querySelector("[data-inbox-card]")).toBeNull();
    expect(currentInboxPanel(), "the work itself opens, to be handed in").toMatchObject({ open: true, teamWork: { threadId: "work" } });
  });

  it("says when the work is due", async () => {
    sent.board = [{ ...WORK, handoff: { ...WORK.handoff!, dueAt: Date.UTC(2999, 0, 15, 12) } }];
    await draw(maus());
    expect(document.querySelector("[data-waiting=work]")!.textContent).toBe("Olive Park gave you this· Due Jan 15Send the pricingOpenAccept");
  });

  it("puts a newer one over the cards on screen while there is room", async () => {
    const asks = (from: number) => [0, 1].map((n) => ({ kind: "question", id: `q${from + n}`, at: from + n, botId: "scout", threadId: `t${from + n}`, text: `Question ${from + n}` }));
    needs(asks(1));
    await draw(maus());
    const before = [...document.querySelectorAll("[data-waiting]")];
    await act(async () => needs([...asks(1), ...asks(4).slice(0, 1)]));
    const after = [...document.querySelectorAll("[data-waiting]")];
    expect(after.slice(1)).toEqual(before);
    expect(after[0]!.textContent).toContain("Question 4");
  });

  it("hands the focus to the next card when one is done, and to the composer after the last", async () => {
    vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => { run(0); return 0; });
    const composer = document.body.appendChild(document.createElement("div"));
    composer.innerHTML = '<div data-tour="composer"><textarea></textarea></div>';
    const asks = [1, 2].map((n) => ({ kind: "question", id: `q${n}`, at: n, botId: "scout", threadId: `t${n}`, text: `Question ${n}` }));
    needs(asks);
    await draw(maus());
    const cards = () => [...document.querySelectorAll<HTMLElement>("[data-waiting]")];
    cards()[0]!.querySelector("button")!.focus();
    await act(async () => needs(asks.slice(0, 1)));
    expect(document.activeElement).toBe(cards()[0]);
    expect(cards()[0]!.textContent).toContain("Question 1");
    await act(async () => needs([]));
    expect(document.activeElement).toBe(composer.querySelector("textarea"));
  });

  it("leaves the focus alone when a card elsewhere goes", async () => {
    needs([{ kind: "question", id: "q1", at: 1, botId: "scout", threadId: "t1", text: "Question 1" }]);
    await draw(maus());
    await act(async () => needs([]));
    expect(document.activeElement).toBe(document.body);
  });

  it("says when the work changed under them", async () => {
    sent.board = [WORK];
    sent.fail = new ApiError("changed", 409, {} as never);
    await draw(maus());
    await press("Accept");
    expect(currentInboxPanel().open).toBe(false);
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("This work changed. Check the latest version before continuing.");
  });

  it("stands in no other chat, and only once in this one", async () => {
    setInboxView(inboxView([approvalRow]));
    await draw({ ...maus(), defaultBot: { person: "bob@acme.test" } } as Bot);
    expect(document.querySelector("[data-inbox-card]")).toBeNull();
    const slot = createElement(InboxCardSlot, { threadId: "inbox", messageId: approvalRow.id });
    await draw(maus(), slot);
    expect(document.querySelectorAll("[data-inbox-card]")).toHaveLength(1);
    await draw(maus(), createElement("div", null, slot, createElement(InboxFoot, { bot: maus() })));
    expect(document.querySelectorAll("[data-inbox-card]")).toHaveLength(1);
    await draw(maus(), createElement(InboxFoot, { bot: maus() }), false);
    expect(document.querySelector("[data-inbox-card]")).toBeNull();
  });
});
