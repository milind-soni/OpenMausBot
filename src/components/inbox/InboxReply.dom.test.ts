// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({ sent: [] as unknown[], fails: null as Error | null, when: Promise.resolve() }));
vi.mock("@/state/api", async (original) => ({
  ...await original<typeof import("@/state/api")>(),
  api: vi.fn(async (path: string, init?: RequestInit) => {
    if (!path.endsWith("/messages")) return null;
    server.sent.push(JSON.parse(String(init!.body)));
    await server.when;
    if (server.fails) throw server.fails;
    return {};
  }),
}));

import { forgetKeptDrafts } from "@/lib/kept-drafts";
import { ApiError } from "@/state/api";
import { initialState, StoreContext } from "@/state/store";
import type { InboxRow, InboxView } from "../../../shared/inbox";
import { InboxAnswer } from "./InboxAnswer";

const line = (id: string): InboxRow => ({
  id, kind: "message", tab: "info", unread: false, replies: true, at: 1, from: { name: "Noa", botId: "noa" },
  origin: { botId: "noa", threadId: `thread-${id}`, title: "Noa", messageId: id }, text: "Which day suits you?",
});
const view: InboxView = { botId: null, threadId: null, rows: [], anchor: null };
let host: HTMLDivElement, root: Root;

const read = (id: string) => act(async () => root.render(createElement(StoreContext.Provider, { value: { state: initialState, dispatch: vi.fn() } as never },
  createElement(InboxAnswer, { kind: "reply", view, row: line(id) }))));
const box = () => host.querySelector("textarea")!;
const write = (text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), text);
  box().dispatchEvent(new Event("input", { bubbles: true }));
});
const send = () => act(async () => host.querySelector<HTMLButtonElement>("form button")!.click());

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  server.sent.length = 0;
  server.fails = null;
  server.when = Promise.resolve();
  forgetKeptDrafts();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("keeps a reply for its own line while another is read, and sends nothing on coming back", async () => {
  await read("a"); await write("Friday works.");
  await read("b");
  expect(box().value).toBe("");
  await read("a");
  expect(box().value).toBe("Friday works.");
  expect(server.sent).toEqual([]);
});

it("keeps no reply that was sent, also when the line was left before the answer came", async () => {
  await read("a"); await write("Friday works.");
  const sending = send(); await read("b"); await sending;
  await read("a");
  expect(box().value).toBe("");
});

it.each([["away", null], ["back", null], ["away", new TypeError("Failed to fetch")], ["back", new TypeError("Failed to fetch")]])(
  "keeps newer words when a slow reply ends while the person is %s (%s)", async (where, fails) => {
    let answer = () => {};
    server.when = new Promise((done) => { answer = done; });
    await read("a"); await write("Friday works."); await send(); await read("b");
    await read("a");
    expect(box().value).toBe("");
    await write("Or Monday?");
    if (where === "away") await read("b");
    server.fails = fails;
    await act(async () => answer());
    if (where === "back") {
      expect(box().value).toBe("Or Monday?");
      expect(host.querySelector('[role="alert"]')?.textContent).toBe(fails ? "Couldn't send your answer. Try again." : undefined);
      await read("b");
    }
    await read("a");
    expect(box().value).toBe("Or Monday?");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(fails ? "Couldn't send your answer. Try again." : undefined);
    expect(server.sent).toHaveLength(1);
  });

it("keeps a reply that did not go while another line was read, and why until the next one is sent", async () => {
  let answer = () => {};
  server.when = new Promise((done) => { answer = done; });
  server.fails = new TypeError("Failed to fetch");
  await read("a"); await write("Friday works."); await send(); await read("b");
  await act(async () => answer());
  const reason = () => host.querySelector('[role="alert"]')?.textContent;
  for (const visit of [1, 2]) {
    await read("a");
    expect([visit, box().value, reason()]).toEqual([visit, "Friday works.", "Couldn't send your answer. Try again."]);
    await read("b");
    expect(reason()).toBeUndefined();
  }
  await read("a"); await write("Friday works!"); await read("b"); await read("a");
  expect([box().value, reason()]).toEqual(["Friday works!", "Couldn't send your answer. Try again."]);
  server.fails = null;
  await send(); await read("b"); await read("a");
  expect([box().value, reason()]).toEqual(["", undefined]);
});

it("says that a reply with a key did not go while another line was read", async () => {
  let answer = () => {};
  server.when = new Promise((done) => { answer = done; });
  server.fails = new ApiError("Noa was deleted.", 404);
  await read("a"); await write(`Use sk-ant-api03-${"a1B2".repeat(12)}`); await send(); await read("b");
  await act(async () => answer());
  await read("a");
  expect([box().value, host.querySelector('[role="alert"]')?.textContent]).toEqual(["", "Noa was deleted."]);
});

it("shows a reply that did not go, and why, to a person who came back before the answer", async () => {
  let answer = () => {};
  server.when = new Promise((done) => { answer = done; });
  server.fails = new ApiError("Noa was deleted.", 404);
  await read("a"); await write("Friday works."); await send(); await read("b"); await read("a");
  expect(box().value).toBe("");
  await act(async () => answer());
  expect(box().value).toBe("Friday works.");
  expect(host.querySelector('[role="alert"]')!.textContent).toBe("Noa was deleted.");
  await read("b");
  expect(box().value).toBe("");
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it.each(["away", "back"])("keeps nothing of a reply that did not go once everything was forgotten (%s)", async (where) => {
  let answer = () => {};
  server.when = new Promise((done) => { answer = done; });
  server.fails = new TypeError("Failed to fetch");
  await read("a"); await write("Friday works."); await send(); await read("b");
  if (where === "back") await read("a");
  forgetKeptDrafts();
  await act(async () => answer());
  expect(host.querySelector('[role="alert"]')).toBeNull();
  await read("a");
  expect(box().value).toBe("");
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("forgets why a reply did not go with everything else", async () => {
  let answer = () => {};
  server.when = new Promise((done) => { answer = done; });
  server.fails = new TypeError("Failed to fetch");
  await read("a"); await write("Friday works."); await send(); await read("b");
  await act(async () => answer());
  forgetKeptDrafts();
  await read("a");
  expect([box().value, host.querySelector('[role="alert"]')]).toEqual(["", null]);
});

it("keeps no key", async () => {
  await read("a"); await write(`Use sk-ant-api03-${"a1B2".repeat(12)}`);
  await read("b"); await read("a");
  expect(box().value).toBe("");
});

it("says that a reply did not go, and why when the server says so", async () => {
  await read("a"); await write("Friday works.");
  server.fails = new TypeError("Failed to fetch");
  await send();
  expect(host.querySelector('[role="alert"]')!.textContent).toBe("Couldn't send your answer. Try again.");
  expect(box().value).toBe("Friday works.");
  server.fails = new ApiError("Noa was deleted.", 404);
  await send();
  expect(host.querySelector('[role="alert"]')!.textContent).toBe("Noa was deleted.");
  server.fails = null;
  await send();
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(box().value).toBe("");
});
