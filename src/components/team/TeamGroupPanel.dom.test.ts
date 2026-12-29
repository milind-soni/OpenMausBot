// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { AppState, Bot, Group } from "@/state/store";
import { ApiError } from "@/state/api";

const store = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn(), sheet: vi.fn() }));
vi.mock("@/lib/team-sheets", async (original) => ({ ...await original<typeof import("@/lib/team-sheets")>(), openTeamSheet: store.sheet }));
vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), api: store.api }));
vi.mock("@/state/api", async (original) => ({
  ...await original<typeof import("@/state/api")>(),
  api: async (path: string) => path.endsWith("/plan") ? { summary: "", pages: [] } : store.api(path),
}));
vi.mock("../DesktopCapabilities", async (original) => ({
  ...await original<typeof import("../DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { host: { packaged: true, platform: "other" } }, ready: true }),
}));

const { RoomPanel } = await import("../room-panel/RoomPanel");
const { InlineText } = await import("./InlineText");
const { BotEditorStore, initialState } = await import("@/state/store");
const { closeRoomPanel, openRoomPanel } = await import("@/lib/room-panel");
const { setAdvancedMode } = await import("@/lib/interface-mode");
const { setLocale } = await import("@/lib/i18n");
const { setTeamPeople } = await import("@/state/team-people");

const bot = (id: string, extra: Partial<Bot> = {}) => ({ id, name: id, threadId: `${id}-t`, messages: [], tasks: [], color: "teal", ...extra } as unknown as Bot);
const bots = [bot("Scout"), bot("Payroll"), bot("Books"), bot("Legal", { yourAccess: "view" })];
const room = (extra: Partial<Group> = {}) => ({ id: "room", threadId: "main", name: "Launch week", memberIds: ["Scout", "Payroll"], defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 1, messages: [], ...extra }) as Group;
let host: HTMLDivElement, root: Root;
const q = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const press = async (selector: string) => act(async () => q(selector).click());
const draw = async (group = room(), admin = true) => {
  setTeamPeople({ directMessages: true, people: [], me: null, admin, needsYou: [] });
  openRoomPanel(group.id);
  const state = { ...initialState, bots, config: { team: { id: "acme", name: "Acme" }, features: { teamLayout: true } } } as unknown as AppState;
  await act(async () => root.render(createElement(BotEditorStore, {
    value: { state, dispatch: store.dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} }, children: createElement(RoomPanel, { group }),
  })));
};
const edit = async (which: string, text: string, key: string) => {
  await press(`[data-edit="${which}"]`);
  await act(async () => {
    const field = q<HTMLTextAreaElement>(`textarea[data-edit="${which}"]`);
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { q(`textarea[data-edit="${which}"]`).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  setLocale("en");
  setAdvancedMode(false);
  store.api.mockReset().mockResolvedValue({ group: { id: "room" } });
  store.dispatch.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); setTeamPeople(null); closeRoomPanel(); vi.unstubAllGlobals(); });

it("lets an admin change the name and what it is for where they stand", async () => {
  await draw();
  expect(InlineText).toBeTypeOf("function");
  await edit("name", "Launch month", "Enter");
  await edit("about", "Everything for the launch", "Enter");
  await edit("name", "Never mind", "Escape");
  await edit("name", " ", "Enter");
  expect(store.dispatch.mock.calls.map(([action]) => action.patch)).toEqual([{ name: "Launch month" }, { description: "Everything for the launch" }]);
});
it("adds and removes bots, and says why a bot stays", async () => {
  await draw();
  await press('button[aria-label="Remove Scout"]');
  expect(store.api).toHaveBeenLastCalledWith("/api/groups/room", { method: "PATCH", body: JSON.stringify({ memberIds: ["Payroll"] }) });
  store.api.mockRejectedValueOnce(new ApiError("working", 409));
  await press('button[aria-label="Remove Payroll"]');
  expect(q('[role="alert"]').textContent).toBe("Payroll is working here, or an automation needs it.");
  await press("[data-group-add]");
  await press('[data-bot-choice="Books"]');
  await act(async () => { q("[data-group-add-bots]").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(store.api).toHaveBeenLastCalledWith("/api/groups/room", { method: "PATCH", body: JSON.stringify({ memberIds: ["Scout", "Payroll", "Books"] }) });
  expect(q("[data-group-add-bots]")).toBeNull();
});
it("keeps the keyboard in the panel once a bot is gone, and names it and its choices", async () => {
  await draw();
  q('button[aria-label="Remove Scout"]').focus();
  await press('button[aria-label="Remove Scout"]');
  expect(document.activeElement).toBe(q("[data-room-panel]"));
  expect(q("[data-room-panel]").getAttribute("aria-label")).toBe("Launch week");
  expect(q("[data-group-answers] button").getAttribute("aria-label")).toBe("Who answers: Only bots you @");
});
it("lets a group of people take a bot everyone can see", async () => {
  bots.push(bot("Private", { onlyPeopleAdded: true }));
  await draw(room({ memberIds: [] }));
  await press("[data-group-add]");
  expect([...document.querySelectorAll<HTMLElement>("[data-bot-choice]")].map((one) => one.dataset.botChoice)).toEqual(["Books", "Payroll", "Scout"]);
  bots.pop();
});
it("keeps the last bot", async () => {
  await draw(room({ memberIds: ["Scout"] }));
  expect(q('button[aria-label="Remove Scout"]')).toBeNull();
});
it("hands deleting to the dialog that asks first", async () => {
  await draw();
  await press("button:has([data-group-more])");
  await act(async () => { [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((one) => one.textContent === "Delete group chat")!.click(); });
  expect(store.dispatch).not.toHaveBeenCalled();
  expect(store.sheet).toHaveBeenLastCalledWith({ kind: "delete", id: "room" });
});
it("shows a member the group without anything they would be refused", async () => {
  await draw(room({ description: "For the launch" }), false);
  expect(q("#room-panel-title").textContent).toBe("Launch week");
  expect(q("[data-room-panel]").textContent).toContain("For the launch");
  expect([...q("[data-room-panel]").querySelectorAll("button")].map((one) => one.getAttribute("aria-label"))).toEqual(["Close settings"]);
  expect(q("[data-group-plan]").textContent).toContain("Plan");
});
it("gives whoever made the group everything an admin has, on the server's word", async () => {
  await draw(room({ youManage: true }), false);
  await edit("name", "Launch month", "Enter");
  expect(store.dispatch).toHaveBeenCalledWith({ type: "patchGroup", groupId: "room", patch: { name: "Launch month" } });
  expect(q("[data-edit=about], [data-group-more]")).not.toBeNull();
  expect(q("[data-group-answers]")).not.toBeNull();
  await press("[data-group-add]");
  expect([...document.querySelectorAll<HTMLElement>("[data-bot-choice]")].map((one) => one.dataset.botChoice), "not a bot they may only look at").toEqual(["Books"]);
  await draw(room({ youManage: true, name: "Everyone", defaultKind: "team" }), false);
  expect(q("[data-edit], [data-group-add], [data-group-more], button[aria-label^='Remove']")).toBeNull();
});
it("keeps the team's own group as the server made it, even for an admin", async () => {
  await draw(room({ name: "Everyone", defaultKind: "team" }));
  expect(q("#room-panel-title").textContent).toBe("Everyone");
  expect(q("[data-edit], [data-group-add], [data-group-more], button[aria-label^='Remove']")).toBeNull();
  expect(q("[data-group-answers]")).not.toBeNull();
});
it("lists the bots the chat names, without a Chief nobody wrote to, but counts it for who can read", async () => {
  bots.push(bot("Seedling", { chiefOfStaff: true }), bot("Audit", { onlyPeopleAdded: true }));
  const listed = () => [...document.querySelectorAll<HTMLElement>("[data-group-bot]")].map((one) => one.dataset.groupBot);
  await draw(room({ memberIds: ["Seedling", "Audit"] }));
  expect(listed()).toEqual(["Audit"]);
  expect(q('button[aria-label="Remove Audit"]'), "the last one shown stays").toBeNull();
  expect(q("[data-group-readers]").textContent).toBe("Everyone in Acme can read this group chat.");
  await draw(room({ memberIds: ["Seedling", "Audit"], defaultResponder: { kind: "member", botId: "Seedling" } }));
  expect(listed(), "it answers here").toEqual(["Seedling", "Audit"]);
  bots.splice(-2);
});
it("names no narrower audience when a bot of the group is not known here", async () => {
  await draw(room({ memberIds: ["Scout", "elsewhere"] }));
  expect(q("[data-group-readers]").textContent).toBe("Everyone in Acme can read this group chat.");
});
