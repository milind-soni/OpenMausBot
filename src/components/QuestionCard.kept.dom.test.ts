// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BotEditorStore, type Message, type useStore } from "@/state/store";
import { followKeptAnswers, keepAnswer, keptAnswer, MAX_KEPT_ANSWERS } from "@/lib/kept-answers";
import { publishLiveFrame } from "@/lib/live-events";
import { noteRefusedRequest, sessionCheck } from "@/lib/session-ended";
import type { ServerFrame } from "../../shared/wire";
import type { InboxRow } from "../../shared/inbox";
import type { AskQuestion } from "../../shared/ask-question";
import { InboxQuestionAnswer } from "./inbox/InboxQuestionAnswer";
import { QuestionCard } from "./QuestionCard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const city: AskQuestion = { question: "Which city?", header: "City", options: [{ label: "Lisbon" }, { label: "Oslo" }] };
const agenda: AskQuestion = { question: "What should the agenda cover?", header: "Agenda", options: [{ label: "Roadmap" }, { label: "Hiring" }] };
const WORDS = "The roadmap first, then an hour on hiring.";

type Card = NonNullable<Message["card"]>;
const asked = (over: Partial<Card> = {}, questions = [city, agenda]) => ({
  id: "m1", role: "bot", kind: "options", at: 1,
  card: { title: "Your bot has a question", subtitle: questions[0]!.question, options: [], requestId: "req-1", requestType: "question", questionRequest: { version: 1, questions }, ...over },
}) as unknown as Message;

let host: HTMLDivElement;
let root: Root;
let stop: () => void;
const dispatch = vi.fn();
const accounts = { id: "a1", changed: () => {} };

const show = (element: Parameters<Root["render"]>[0]) => act(() => root.render(createElement(BotEditorStore, {
  value: { state: { bots: [] }, dispatch } as unknown as ReturnType<typeof useStore>, children: element,
})));
const open = (message = asked(), threadId = "t1") => show(createElement(QuestionCard, { key: `${threadId} ${message.id}`, threadId, asker: { name: "Dev", color: "teal" }, message }));
const openInbox = (message = asked({}, [agenda]), threadId = "t1") => show(createElement(InboxQuestionAnswer, {
  row: { id: "r1", card: message.card } as unknown as InboxRow, threadId, question: agenda, onAnswer: dispatch,
}));
const leave = () => show(null);
const frame = (value: unknown) => act(() => publishLiveFrame(value as ServerFrame));
const patched = (card: Partial<Card>, threadId = "t1") => frame({ kind: "message.patch", threadId, message: asked(card) });

const press = (label: string) => act(() => {
  Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.trim().startsWith(label))!.click();
});
const field = () => host.querySelector("textarea");
function write(text: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field(), text);
    field()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
/** Picks the first answer, which moves on to the second question, and writes there. */
function fillIn(text = WORDS) {
  press("Lisbon");
  write(text);
}
const shown = () => ({ tab: host.querySelector('[role="tab"][aria-selected="true"]')?.textContent, answered: host.querySelectorAll('[role="tab"] svg').length, words: field()?.value });
const filled = { tab: "Agenda", answered: 2, words: WORDS };
const blank = { tab: "City", answered: 0, words: "" };

beforeEach(() => {
  accounts.id = "a1";
  (window as unknown as { ogb: unknown }).ogb = { accounts: { list: async () => ({ active: { id: accounts.id } }), onChanged: (changed: () => void) => { accounts.changed = changed; return () => {}; } } };
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  dispatch.mockReset();
  stop = followKeptAnswers();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  stop();
  delete (window as unknown as { ogb?: unknown }).ogb;
});

describe("a question card left half filled in", () => {
  it("is as it was left after a look at another chat, and sends nothing and takes no focus", () => {
    const composer = document.body.appendChild(document.createElement("textarea"));
    open(); fillIn(); leave();
    composer.focus();
    open();
    expect(shown()).toEqual(filled);
    expect(document.activeElement).toBe(composer);
    expect(dispatch).not.toHaveBeenCalled();
    composer.remove();
  });

  it("keeps the inbox's answer the same way", () => {
    openInbox(); press("Roadmap"); write(WORDS); leave(); openInbox();
    expect(field()!.value).toBe(WORDS);
    expect(host.querySelector('[aria-checked="true"]')?.textContent).toContain("Roadmap");
  });

  it("keeps the person's own answer to a question a bot decided, and opens it there", () => {
    const decided = asked({ answered: "answer", answeredText: "Lisbon", answeredBy: { kind: "bot", name: "Chief" } as Card["answeredBy"] });
    open(decided);
    expect(field()).toBeNull();
    press("Change"); write("Rather Porto"); leave(); open(decided);
    expect(field()!.value).toBe("Rather Porto");
  });

  it("is not shown in another chat, or for the same ids in another place", () => {
    open(); fillIn(); leave();
    for (const threadId of ["t2", "cloud:t1", "s0123abcd:t1"]) {
      open(asked(), threadId);
      expect(shown()).toEqual(blank);
    }
    open(asked({ requestId: "req-2" }));
    expect(shown()).toEqual(blank);
  });

  it.each([
    ["answered on another device", { answered: "answer" }], ["expired", { expired: true }], ["stopped", { answered: "unavailable", stopped: true }], ["withdrawn", { answered: "deny", dismissed: true }],
  ] as Array<[string, Partial<Card>]>)("is forgotten once the question is %s while another chat is open", (_what, settled) => {
    open(); fillIn(); leave();
    patched(settled);
    open();
    expect(shown()).toEqual(blank);
  });

  it("is forgotten when its copy in the inbox is answered, and not for a question of another place", () => {
    open(); fillIn(); leave();
    patched({ answered: "answer" }, "cloud:inbox");
    open();
    expect(shown()).toEqual(filled);
    leave();
    patched({ answered: "answer" }, "inbox");
    open();
    expect(shown()).toEqual(blank);
  });

  it("is forgotten when the card comes back settled and nothing was heard of it", () => {
    open(); fillIn(); leave();
    open(asked({ answered: "answer" }));
    expect(keptAnswer({ threadId: "t1", requestId: "req-1", part: "card" })).toBeUndefined();
  });

  it("is forgotten with its conversation", () => {
    open(); fillIn(); leave();
    frame({ kind: "thread.deleted", botId: "b1", threadIds: ["t1"] });
    open();
    expect(shown()).toEqual(blank);
  });

  it("is forgotten once another account is in use, and not when the same one is read again", async () => {
    await act(async () => {});
    open(); fillIn(); leave();
    await act(async () => accounts.changed());
    open();
    expect(shown()).toEqual(filled);
    leave();
    accounts.id = "a2";
    await act(async () => accounts.changed());
    open();
    expect(shown()).toEqual(blank);
  });

  it("stays when sending it failed in another chat, and is forgotten once it arrives", () => {
    open(); fillIn(); press("Submit answers");
    const { onError } = dispatch.mock.calls[0]![0] as { onError(reason: string): void };
    leave();
    act(() => onError("The server is not reachable."));
    open();
    expect(shown()).toEqual(filled);
    press("Submit answers");
    expect(dispatch).toHaveBeenCalledTimes(2);
    patched({ answered: "answer" });
    leave(); open();
    expect(shown()).toEqual(blank);
  });

  it("keeps no password, and still keeps the other answers", () => {
    const password: AskQuestion = { question: "What is the router's password?", header: "Router", options: [] };
    const both = asked({}, [city, password]);
    open(both); fillIn("correct horse battery staple"); leave();
    expect(JSON.stringify(keptAnswer({ threadId: "t1", requestId: "req-1", part: "card" }))).not.toContain("horse");
    open(both);
    expect(shown()).toEqual({ tab: "Router", answered: 1, words: "" });
  });

  it("is never written to the browser's storage", () => {
    open(); fillIn(); leave();
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain("roadmap");
  });
});

it("keeps the newest answers only", () => {
  for (let i = 0; i <= MAX_KEPT_ANSWERS; i++) keepAnswer({ threadId: "t", requestId: `r${i}`, part: "card" }, i);
  expect(keptAnswer({ threadId: "t", requestId: "r0", part: "card" })).toBeUndefined();
  expect(keptAnswer({ threadId: "t", requestId: "r1", part: "card" })).toBe(1);
  expect(keptAnswer({ threadId: "t", requestId: `r${MAX_KEPT_ANSWERS}`, part: "card" })).toBe(MAX_KEPT_ANSWERS);
});

it("forgets everything when the person is signed out", async () => {
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "forbidden" }), { status: 403 }));
  const spot = { threadId: "t", requestId: "r", part: "card" } as const;
  keepAnswer(spot, WORDS);
  noteRefusedRequest();
  await sessionCheck();
  expect(keptAnswer(spot)).toBeUndefined();
  vi.unstubAllGlobals();
});
