// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { AppState, Bot } from "@/state/store";
import { ApiError } from "@/state/api";

const store = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn(), close: vi.fn() }));
vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), api: store.api }));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));

const { CreateGroupDialog } = await import("./CreateGroupDialog");
const { groupableBots } = await import("./BotChoices");
const { BotEditorStore, initialState } = await import("@/state/store");
const { setLocale } = await import("@/lib/i18n");

const bot = (id: string, extra: Partial<Bot> = {}) => ({ id, name: id, threadId: `${id}-t`, messages: [], tasks: [], color: "teal", ...extra } as unknown as Bot);
const bots = [bot("Scout"), bot("Payroll", { onlyPeopleAdded: true }), bot("Books", { onlyPeopleAdded: true }), bot("Watched", { yourAccess: "view" }),
  bot("Old", { hidden: true }), bot("MausBot", { defaultBot: { person: "ada@acme.test" } as never })];
let host: HTMLDivElement, root: Root;
const q = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const type = async (selector: string, text: string) => act(async () => {
  const field = q<HTMLInputElement>(selector);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});
const pick = async (id: string) => act(async () => q(`[data-bot-choice="${id}"]`).click());
const submit = async () => act(async () => { q("[data-create-group]").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
const listed = () => [...document.querySelectorAll<HTMLElement>("[data-bot-choice]")].map((one) => one.dataset.botChoice);
const sent = () => JSON.parse(String(store.api.mock.calls[0]![1].body)) as Record<string, unknown>;
const NAME = "[data-create-group] label input", SEARCH = 'input[aria-label="Search bots"]';

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  for (const mock of [store.api, store.dispatch, store.close]) mock.mockReset();
  store.api.mockResolvedValue({ group: { id: "g1", name: "Launch" } });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const state = { ...initialState, bots, config: { team: { id: "acme", name: "Acme" } } } as unknown as AppState;
  await act(async () => root.render(createElement(BotEditorStore, {
    value: { state, dispatch: store.dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} }, children: createElement(CreateGroupDialog, { onClose: store.close }),
  })));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it("starts in the name and offers the bots this person can use", () => {
  expect(document.activeElement).toBe(q(NAME));
  expect(listed()).toEqual(["Scout", "Payroll", "Books"]);
  expect(groupableBots(bots).map((one) => one.id)).toEqual(listed());
  expect(q<HTMLButtonElement>('[data-create-group] button[type="submit"]').disabled).toBe(true);
});
it("says who will be able to read it as bots are picked", async () => {
  expect(q("[data-group-readers]").textContent).toBe("Everyone in Acme can read this. Without a bot now, none can join later.");
  await pick("Payroll");
  expect(q("[data-group-readers]").textContent).toBe("Anyone Payroll is shared with can read this, and so can admins.");
  await pick("Books");
  expect(q("[data-group-readers]").textContent).toBe("Anyone Payroll or Books is shared with can read this, and so can admins.");
  await pick("Scout");
  expect(q("[data-group-readers]").textContent).toBe("Everyone in Acme can read this group chat.");
});
it("finds a bot, and Enter in the search picks it instead of making the group", async () => {
  await type(SEARCH, "pay");
  expect(listed()).toEqual(["Payroll"]);
  await act(async () => { q(SEARCH).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  expect(q('[data-bot-choice="Payroll"]').getAttribute("aria-checked")).toBe("true");
  expect(store.api).not.toHaveBeenCalled();
  await type(SEARCH, "zzz");
  expect(q("[data-bot-choices]").textContent).toBe("No bot has that name.");
});
it("makes the group and opens it", async () => {
  await type(NAME, " Launch ");
  await pick("Scout");
  await submit();
  expect(sent()).toEqual({ memberIds: ["Scout"], name: "Launch", setup: { bulletin: "", defaultResponder: { kind: "mentions" } } });
  expect(store.close).toHaveBeenCalled();
  expect(store.dispatch.mock.calls.map(([action]) => action)).toEqual([{ type: "groupPatched", group: { id: "g1", name: "Launch" } }, { type: "select", id: "g1" }]);
});
it("makes a group for people alone when no bot is picked", async () => {
  await type(NAME, "Lunch");
  await submit();
  expect(sent()).toMatchObject({ memberIds: [], name: "Lunch", peopleOnly: true });
});
it("stays open and says why when it can't be made", async () => {
  store.api.mockRejectedValue(new ApiError("Bots in one room must be visible to the same people.", 400));
  await pick("Scout");
  await pick("Payroll");
  await submit();
  expect(q('[data-create-group] [role="alert"]').textContent).toBe("These bots are shared with different people, so they can not be in one group chat.");
  expect(store.close).not.toHaveBeenCalled();
  store.api.mockRejectedValue(new Error("offline"));
  await submit();
  expect(q('[data-create-group] [role="alert"]').textContent).toBe("Could not create the group chat. Try again.");
});
