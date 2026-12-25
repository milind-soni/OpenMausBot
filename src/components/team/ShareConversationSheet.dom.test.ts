// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Bot, Task } from "@/state/store";

const server = vi.hoisted(() => ({
  people: [] as Array<{ email: string; name: string }>,
  asked: [] as Array<{ path: string; body?: unknown }>,
  refuse: null as Error | null,
  slow: false,
}));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  api: vi.fn(async (path: string, init?: RequestInit) => {
    server.asked.push({ path, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (server.refuse) throw server.refuse;
    if (server.slow) await new Promise(() => {});
    return { shared: null, people: server.people };
  }),
}));

const { ShareConversationSheet } = await import("./ShareConversationSheet");
const { setTeamPeople } = await import("@/state/team-people");
const { setLocale } = await import("@/lib/i18n");

const BOB = { email: "bob@acme.test", name: "Bob Chen" }, CARA = { email: "cara@acme.test", name: "Cara Lind" };
const bot = (task: Partial<Task> = {}) => ({
  id: "triage", name: "Prod triage", threadId: "t1", messages: [], tasks: [{ threadId: "t1", title: "Rollback", createdAt: 1, private: true, ...task } as Task],
} as unknown as Bot);
const PATH = "/api/bots/triage/tasks/t1/share";

const onClose = vi.fn();
let host: HTMLDivElement, root: Root;
const q = (selector: string) => document.querySelector<HTMLElement>(selector);
const choices = () => [...document.querySelectorAll<HTMLElement>("[data-share-with]")];
const says = () => choices().map((row) => row.querySelector("[dir=auto]")!.parentElement!.textContent);
const share = () => q('button[type="submit"]') as HTMLButtonElement;
const press = (target: Element | null | undefined) => act(async () => { target!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); await Promise.resolve(); });
const pick = (email: string) => press(q(`[data-share-with="${email}"] input`));
const draw = async (value: Bot) => {
  await act(async () => root.render(createElement(ShareConversationSheet, { bot: value, threadId: "t1", onClose })));
  await act(async () => {});
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  Object.assign(server, { people: [BOB, CARA], asked: [], refuse: null, slow: false });
  onClose.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  setTeamPeople(null);
  vi.unstubAllGlobals();
});

it("asks who, with nobody chosen for them, and shares with the one that is", async () => {
  await draw(bot());
  expect(says()).toEqual(["Everyone Prod triage is shared with", "Bob Chen", "Cara Lind"]);
  expect(document.querySelectorAll("input:checked")).toHaveLength(0);
  expect(share().disabled).toBe(true);
  expect(q('[role="dialog"]')?.textContent).toContain("It can't be made private again.");
  await pick(CARA.email);
  await press(share());
  expect(server.asked).toEqual([{ path: PATH }, { path: PATH, body: { with: { email: CARA.email } } }]);
  expect(onClose).toHaveBeenCalledOnce();
});

it("opens once it knows who there is, or after a moment without them", async () => {
  vi.useFakeTimers();
  server.slow = true;
  await draw(bot());
  expect(q('[role="dialog"]')).toBeNull();
  await act(async () => { vi.advanceTimersByTime(400); });
  expect(says()).toEqual(["Everyone Prod triage is shared with"]);
  vi.useRealTimers();
});

it("shares with everyone who can use the bot", async () => {
  await draw(bot());
  await pick("team");
  await press(share());
  expect(server.asked.at(-1)).toEqual({ path: PATH, body: { with: "team" } });
});

it("has only everyone left for a conversation shared with one person, chosen, and asks for no people", async () => {
  await draw(bot({ private: undefined, shared: true, sharedWith: { name: "Bob Chen", byYou: true } }));
  expect(says()).toEqual(["Everyone Prod triage is shared with"]);
  expect(share().disabled).toBe(false);
  expect(server.asked).toEqual([]);
});

it("says why the server refused, in place of the warning, and lets the person choose again", async () => {
  await draw(bot());
  await pick(BOB.email);
  server.refuse = Object.assign(new Error("Prod triage is still working in this conversation."), { status: 409 });
  await press(share());
  expect(q('[role="alert"]')?.textContent).toBe("Prod triage is still working in this conversation.");
  expect(onClose).not.toHaveBeenCalled();
  expect(share().disabled).toBe(false);
  await pick("team");
  expect(q('[role="alert"]')).toBeNull();
});

it("says in its own words that the server was not reached, and tries again from there", async () => {
  const alert = () => q('[role="alert"]')?.textContent ?? null, again = () => press(q('[role="alert"] button'));
  server.refuse = new TypeError("Failed to fetch");
  await draw(bot());
  expect(alert()).toBe("Could not load your team. Try again");
  server.refuse = null;
  await again();
  expect([alert(), says().length]).toEqual([null, 3]);
  await pick(BOB.email);
  server.refuse = new TypeError("Failed to fetch");
  await press(share());
  expect(alert()).toBe("That did not save. Try again");
  server.refuse = null;
  await again();
  expect(server.asked.at(-1)).toEqual({ path: PATH, body: { with: { email: BOB.email } } });
  expect(onClose).toHaveBeenCalledOnce();
});

it("tells two people of one name apart, and searches only a long list", async () => {
  server.people = [BOB, { email: "bob.c@acme.test", name: "Bob Chen" }];
  await draw(bot());
  expect(says().slice(1)).toEqual(["Bob Chenbob@acme.test", "Bob Chenbob.c@acme.test"]);
  expect(q('input[type="search"]')).toBeNull();
  await act(async () => root.unmount());
  root = createRoot(host);
  server.people = Array.from({ length: 9 }, (_, index) => ({ email: `p${index}@acme.test`, name: `Person ${index}` }));
  await draw(bot());
  const field = q('input[type="search"]') as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "person 4");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(says()).toEqual(["Person 4"]);
});
