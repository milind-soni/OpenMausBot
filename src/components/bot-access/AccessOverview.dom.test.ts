// @vitest-environment happy-dom
// Settings → Bot access in a real DOM: the team's bots, each row opening the Share dialog; the team's people, each with
// the bots they were added to and a Remove; and a viewer's "Ask Ada to chat".
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";

const server = vi.hoisted(() => ({ members: {} as Record<string, { email: string; lead?: boolean }[]>, calls: [] as Array<{ path: string; body: unknown }>, bots: [] as unknown[], answer: {} as unknown,
  team: { id: "team-acme", name: "Acme" } as { id: string; name: string; cloudPage?: string }, opened: [] as string[] }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: vi.fn(async (path: string, init?: RequestInit) => {
    server.calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return server.answer;
  }),
  useStore: () => ({ state: { config: { team: server.team }, bots: server.bots, departmentMeta: { members: server.members } }, dispatch: vi.fn() }),
}));
vi.mock("@/lib/app-links", async (original) => ({ ...await original<typeof import("@/lib/app-links")>(), openExternalLink: async (url: string) => { server.opened.push(url); } }));
vi.mock("../Avatar", () => ({ BotAvatar: () => null }));

const { setTeamPeople } = await import("@/state/team-people");
const { AccessOverview } = await import("./AccessOverview");
const { AskToChat } = await import("./AskToChat");

const ADA = { email: "ada@acme.test", name: "Ada", role: "admin" };
const BOB = { email: "bob@acme.test", name: "Bob", role: "member" };
const CARA = { email: "cara@acme.test", name: "Cara", role: "member" };
const DAN = { email: "dan@acme.test", name: "Dan", role: "member" };
const bot = (fields: Partial<Bot>): Bot => ({
  id: "x", threadId: "t", name: "X", title: "", description: "", notifications: true, color: "teal", unread: false, messages: [],
  modelSelection: { instanceId: "claude", model: "claude-opus-5-5" }, yourAccess: "edit", createdBy: ADA.email, ...fields,
});
const payroll = bot({ id: "payroll", name: "Payroll", reportsTo: CARA.email, access: { everyone: "none", people: { [BOB.email]: "view" } } });
const helpdesk = bot({ id: "helpdesk", name: "Helpdesk", access: { everyone: "chat", people: {} } });
const bobsOwn = bot({ id: "bobs", name: "MausBot", defaultBot: { person: BOB.email } });

let host: HTMLDivElement;
let root: Root;
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const render = (node: ReturnType<typeof createElement>) => flushSync(() => root.render(node));
const overview = async () => { render(createElement(AccessOverview)); await settle(); };
const botRows = () => [...document.querySelectorAll<HTMLElement>("[data-access-row]")];
const summaryOf = (id: string) => document.querySelector(`[data-access-row="${id}"] [data-access-summary]`)!.textContent;
const search = async (text: string) => {
  const field = document.querySelector<HTMLInputElement>("[data-access-search]")!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text);
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await settle();
};
const byPerson = async () => {
  document.querySelector<HTMLElement>('[data-access-listing="person"]')!.click();
  await settle();
};
const openPerson = async (email: string) => {
  document.querySelector<HTMLElement>(`[data-access-person="${email}"]`)!.click();
  await settle();
};
const choose = async (label: string, key: string) => {
  document.querySelector<HTMLElement>(`button[aria-label="${label}"]`)!.click();
  await settle();
  document.querySelector<HTMLElement>(`[role="menu"] [data-menu-key="${key}"]`)!.click();
  await settle();
};

beforeEach(() => {
  server.calls.length = 0;
  server.members = {};
  server.bots = [payroll, helpdesk, bobsOwn];
  server.answer = {};
  server.team = { id: "team-acme", name: "Acme" };
  server.opened.length = 0;
  setTeamPeople({ people: [{ ...ADA, you: true }, BOB, CARA, DAN], me: { ...ADA, you: true }, admin: true, needsYou: [] });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  setTeamPeople(null);
});

it("lists each team bot once with its owner and a plain summary, leaving out each person's own MausBot", async () => {
  await overview();
  expect(botRows().map((row) => row.dataset.accessRow)).toEqual(["helpdesk", "payroll"]);
  expect(document.querySelector('[data-access-row="payroll"]')!.textContent).toContain("Owner: Cara");
  expect(summaryOf("payroll")).toBe("Only people added");
  expect(summaryOf("helpdesk")).toBe("Everyone can use it");
  expect(document.querySelector("[data-access-overview]")!.textContent).toContain("Each person's own MausBot is theirs alone, hidden from admins too, so it is not listed here.");
  expect(document.querySelector("[data-access-overview] table, [data-access-overview] select")).toBeNull();
});

it("says a bot nobody owns has no owner yet", async () => {
  server.bots = [bot({ id: "orphan", name: "Orphan", createdBy: undefined, access: { everyone: "view", people: {} } })];
  await overview();
  expect(document.querySelector('[data-access-row="orphan"]')!.textContent).toContain("No owner yet");
  expect(summaryOf("orphan"), "one column: a stored level reads the same").toBe("Everyone can use it");
});

it("stacks up to four faces of those with their own access, then +N, naming them all", async () => {
  const people = Object.fromEntries(["a", "b", "c", "d", "e", "f"].map((name) => [`${name}@acme.test`, "chat" as const]));
  server.bots = [bot({ id: "many", name: "Many", access: { everyone: "none", people: { ...people, [ADA.email]: "edit" } } })];
  await overview();
  const stack = document.querySelector<HTMLElement>("[data-access-stack]")!;
  expect(stack.dataset.accessStack).toBe("6");
  expect(stack.children).toHaveLength(5);
  expect(stack.lastElementChild!.textContent).toBe("+2");
  expect(stack.getAttribute("aria-label")).toBe("a@acme.test, b@acme.test, c@acme.test, d@acme.test, e@acme.test, f@acme.test");
});

it("opens the bot's Share dialog from its row, and a change there applies at once with Undo", async () => {
  await overview();
  document.querySelector<HTMLElement>('[data-access-row="payroll"]')!.click();
  await settle();
  expect(document.querySelector("[data-share-bot]")!.getAttribute("data-share-bot")).toBe("payroll");
  await choose("Bob's access", "remove");
  expect(server.calls.at(-1)).toEqual({ path: "/api/bots/payroll/access", body: { everyone: "none", people: {} } });
  const toast = document.querySelector<HTMLElement>("[data-access-toast]")!;
  expect(toast.textContent).toContain("Removed Bob");
  toast.querySelector("button")!.click();
  await settle();
  expect(server.calls.at(-1)).toEqual({ path: "/api/bots/payroll/access", body: payroll.access });
});

it("searches bots by name and by owner, and says when nothing matches", async () => {
  await overview();
  await search("help");
  expect(botRows().map((row) => row.dataset.accessRow)).toEqual(["helpdesk"]);
  await search("cara");
  expect(botRows().map((row) => row.dataset.accessRow)).toEqual(["payroll"]);
  await search("zzz");
  expect(botRows()).toEqual([]);
  expect(document.querySelector("[data-access-overview]")!.textContent).toContain("No bot matches");
});

it("lists every User by person with how many bots they have, and the search follows", async () => {
  await overview();
  await byPerson();
  const rows = [...document.querySelectorAll<HTMLElement>("[data-access-person]")];
  expect(rows.map((row) => row.dataset.accessPerson)).toEqual([BOB.email, CARA.email, DAN.email]);
  expect(rows[0]!.textContent).toContain("2 bots");
  expect(rows[2]!.textContent).toContain("1 bot");
  await search("dan@");
  expect([...document.querySelectorAll<HTMLElement>("[data-access-person]")].map((row) => row.dataset.accessPerson)).toEqual([DAN.email]);
  await search("zzz");
  expect(document.querySelector("[data-access-overview]")!.textContent).toContain("Nobody in the team matches");
});

it("shows a person's bots with a Remove on each they were added to, Undo after it, and goes back to their row", async () => {
  await overview();
  await byPerson();
  await openPerson(BOB.email);
  expect([...document.querySelectorAll<HTMLElement>("[data-access-person-bot]")].map((row) => row.dataset.accessPersonBot)).toEqual(["helpdesk", "payroll"]);
  expect(document.querySelector('[data-access-person-bot="payroll"]')!.textContent).toContain("View only");
  await choose("Bob’s access to Payroll", "remove");
  expect(server.calls.at(-1)).toEqual({ path: "/api/bots/payroll/access", body: { everyone: "none", people: {} } });
  const toast = document.querySelector<HTMLElement>("[data-access-toast]")!;
  expect(toast.textContent).toContain("Payroll: removed Bob");
  toast.querySelector("button")!.click();
  await settle();
  expect(server.calls.at(-1)!.body).toEqual(payroll.access);
  document.querySelector<HTMLElement>("[data-access-back]")!.click();
  await settle();
  expect(document.activeElement).toBe(document.querySelector(`[data-access-person="${BOB.email}"]`));
});

it("offers no Remove for access that comes from everyone, and marks the bots they own", async () => {
  await overview();
  await byPerson();
  await openPerson(BOB.email);
  const shared = document.querySelector('[data-access-person-bot="helpdesk"]')!;
  expect(shared.textContent).toContain("Everyone in Acme can use it");
  expect(shared.querySelector("button")?.textContent).toBe("Chat");
  shared.querySelector("button")!.click();
  await settle();
  expect(document.querySelector('[data-menu-key="remove"], [data-menu-key="view"]')).toBeNull();
  expect(document.querySelector('[data-menu-key="edit"]')).toBeTruthy();
  shared.querySelector("button")!.click();
  await settle();
  document.querySelector<HTMLElement>("[data-access-back]")!.click();
  await settle();
  await openPerson(CARA.email);
  const owned = document.querySelector('[data-access-person-bot="payroll"]')!;
  expect(owned.textContent).toContain("Owner");
  expect(owned.querySelector("button")).toBeNull();
});

it("says so when there are no bots, nobody but admins, or a person with no bots", async () => {
  server.bots = [];
  await overview();
  expect(document.querySelector("[data-access-overview]")!.textContent).toContain("There are no team bots yet.");
  await byPerson();
  await openPerson(BOB.email);
  expect(document.querySelector("[data-access-overview]")!.textContent).toContain("Bob has no bots yet.");
  document.querySelector<HTMLElement>("[data-access-back]")!.click();
  await settle();
  setTeamPeople({ people: [{ ...ADA, you: true }], me: { ...ADA, you: true }, admin: true, needsYou: [] });
  await settle();
  expect(document.querySelector("[data-access-overview]")!.textContent).toContain("Nobody but admins is on the team yet.");
});

it("offers the team's admins Invite people while nobody but admins is on the team, on the team's People page", async () => {
  server.team = { id: "team-acme", name: "Acme", cloudPage: "https://cloud.example.test/cloud" };
  setTeamPeople({ people: [{ ...ADA, you: true }], me: { ...ADA, you: true }, admin: true, needsYou: [] });
  await overview();
  await byPerson();
  const invite = document.querySelector<HTMLElement>("[data-access-no-people] [data-access-invite]")!;
  expect(invite.textContent).toBe("Invite people");
  invite.click();
  expect(server.opened).toEqual(["https://cloud.example.test/cloud/team/team-acme/people?do=invite"]);
  setTeamPeople({ people: [{ ...ADA, you: true }, BOB], me: { ...ADA, you: true }, admin: true, needsYou: [] });
  await settle();
  expect(document.querySelector("[data-access-invite]"), "once people are there, the list is the page").toBeNull();
});

it("asks the bot's owner by name, then says it asked", async () => {
  server.answer = { asked: [{ email: CARA.email, name: "Cara" }] };
  render(createElement(AskToChat, { bot: payroll }));
  const button = host.querySelector<HTMLButtonElement>("[data-ask-to-chat]")!;
  expect(button.textContent).toBe("Ask Cara to chat");
  button.click();
  await settle();
  expect(server.calls).toEqual([{ path: "/api/bots/payroll/access-request", body: {} }]);
  expect(host.querySelector('[data-ask-to-chat="asked"]')!.textContent).toBe("Asked Cara");
});

it("asks the admins when nobody on the team owns the bot", () => {
  render(createElement(AskToChat, { bot: bot({ id: "orphan", createdBy: "gone@acme.test" }) }));
  expect(host.querySelector("[data-ask-to-chat]")!.textContent).toBe("Ask an admin to chat");
});

it("changes a person's access without changing everyone else and can undo the change", async () => {
  await overview();
  await byPerson();
  await openPerson(BOB.email);
  await choose("Bob’s access to Payroll", "chat");
  expect(server.calls.at(-1)).toEqual({ path: "/api/bots/payroll/access", body: { everyone: "none", people: { [BOB.email]: "chat" } } });
  document.querySelector<HTMLElement>("[data-access-toast] button")!.click();
  await settle();
  expect(server.calls.at(-1)!.body).toEqual(payroll.access);
});

it("can return an editor to the team default without removing anyone else's access", async () => {
  server.bots = [{ ...helpdesk, access: { everyone: "chat", people: { [BOB.email]: "edit", [DAN.email]: "edit" } } }];
  await overview();
  await byPerson();
  await openPerson(BOB.email);
  await choose("Bob’s access to Helpdesk", "default");
  expect(server.calls.at(-1)!.body).toEqual({ everyone: "chat", people: { [DAN.email]: "edit" } });
});

it("counts department bots and respects the access people inherit from a department or domain", async () => {
  server.members = { Finance: [{ email: BOB.email, lead: true }] };
  server.bots = [
    { ...payroll, section: "Finance", access: { everyone: "none", people: {} } },
    { ...helpdesk, access: { everyone: "none", people: { "@acme.test": "chat" } } },
  ];
  await overview();
  await byPerson();
  expect(document.querySelector('[data-access-person="bob@acme.test"]')?.textContent).toContain("2 bots");
  await openPerson(BOB.email);
  const lead = document.querySelector('[data-access-person-bot="payroll"]')!;
  expect(lead.textContent).toContain("Edit and share");
  expect(lead.querySelector("button")).toBeNull();
  await choose("Bob’s access to Helpdesk", "edit");
  expect(server.calls.at(-1)!.body).toEqual({ everyone: "none", people: { "@acme.test": "chat", [BOB.email]: "edit" } });
});

it("keeps the access level read-only for a non-admin even when the bot is editable", async () => {
  setTeamPeople({ people: [ADA, BOB, CARA], me: CARA, admin: false, needsYou: [] });
  await overview();
  await byPerson();
  await openPerson(BOB.email);
  expect(document.querySelector("[data-access-person-bot] button")).toBeNull();
});
