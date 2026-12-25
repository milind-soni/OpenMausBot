// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { AppState, Bot } from "@/state/store";

const store = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn() }));
vi.mock("../lazy-views", () => ({
  ShareSheet: ({ bot, onClose }: { bot: Bot; onClose: () => void }) => createElement("button", { "data-share": bot.id, onClick: onClose }),
  ShareConversationSheet: ({ bot, threadId }: { bot: Bot; threadId: string }) => createElement("i", { "data-conversation": `${bot.id}/${threadId}` }),
  CreateGroupDialog: () => createElement("i", { "data-group": "" }),
}));
vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), api: store.api }));

const { TeamSheets } = await import("./TeamSheets");
await import("./ArchivedBotsSheet");
const { ApiError, BotEditorStore, initialState } = await import("@/state/store");
const { setTeamPeople } = await import("@/state/team-people");
const { announceArchiveNotice } = await import("../bot-archive");
const { openTeamSheet } = await import("@/lib/team-sheets");
const { setLocale } = await import("@/lib/i18n");

const bot = (id: string, extra: Partial<Bot> = {}) => ({ id, name: id, threadId: `${id}-t`, messages: [], tasks: [], ...extra } as unknown as Bot);
let host: HTMLDivElement, root: Root;
const press = (button: Element | null | undefined) => act(async () => (button as HTMLElement).click());
const named = (within: ParentNode | null) => [...within?.querySelectorAll("button") ?? []].map((button) => button.getAttribute("aria-label") ?? button.textContent);
const sheet = () => document.querySelector("[data-archived-bots]");
const question = () => document.querySelector('[role="alertdialog"]');
const show = (...bots: Bot[]) => act(async () => root.render(createElement(BotEditorStore, {
  value: { state: { ...initialState, bots } as AppState, dispatch: store.dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} }, children: createElement(TeamSheets),
})));
const openArchived = async (admin: boolean) => {
  await act(async () => setTeamPeople({ admin, people: [], me: { email: "bob@acme.test", name: "Bob", role: admin ? "admin" : "member" }, needsYou: [] }));
  await act(async () => { openTeamSheet({ kind: "archived" }); await vi.dynamicImportSettled(); });
};
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  store.api.mockReset();
  store.dispatch.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await show(
    bot("triage"), bot("old", { hidden: true, title: "Screens applicants", yourAccess: "edit", createdBy: "ada@acme.test" }),
    bot("desk", { hidden: true, yourAccess: "chat", createdBy: "ada@acme.test" }), bot("moved", { hidden: true, movedTo: "cloud" as never }),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  setTeamPeople(null);
  vi.unstubAllGlobals();
});

it("shows the one dialog asked for, and none for a bot that is gone", async () => {
  await act(async () => openTeamSheet({ kind: "share", botId: "triage" }));
  expect(host.innerHTML).toContain('data-share="triage"');
  await act(async () => host.querySelector<HTMLElement>("[data-share]")!.click());
  expect(host.innerHTML).toBe("");
  await act(async () => openTeamSheet({ kind: "share", botId: "gone" }));
  expect(host.innerHTML).toBe("");
  await act(async () => openTeamSheet({ kind: "conversation", botId: "triage", threadId: "rollback" }));
  expect(host.innerHTML).toBe('<i data-conversation="triage/rollback"></i>');
  await act(async () => openTeamSheet({ kind: "group" }));
  expect(host.querySelector("[data-group]")).not.toBeNull();
});

it("lists the archived bots with Restore on the row and Delete in its menu, for whoever may", async () => {
  await openArchived(false);
  expect([...sheet()!.querySelectorAll("li")].map((row) => row.querySelector('[dir="auto"]')!.textContent)).toEqual(["old", "desk"]);
  expect(sheet()!.querySelector("li")!.textContent).toContain("Screens applicants");
  expect(named(sheet())).toEqual(["Restore: old", "Done"]);
  await openArchived(true);
  expect(named(sheet())).toEqual(["Restore: old", "More for old", "More for desk", "Done"]);
  store.api.mockResolvedValue({ bot: bot("old") });
  await press(sheet()!.querySelector('[aria-label="Restore: old"]'));
  expect(store.api.mock.calls).toEqual([["/api/bots/old", { method: "PATCH", body: JSON.stringify({ hidden: false }) }]]);
  expect(sheet()).not.toBeNull();
  await show(bot("triage"), bot("old"));
  expect(sheet(), "nothing is left to bring back").toBeNull();
});

it("asks before an archived bot goes for good, and keeps the question with what went wrong", async () => {
  await openArchived(true);
  await press(sheet()!.querySelector('[aria-label="More for old"]'));
  await press([...document.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent === "Delete"));
  expect(question()!.textContent).toContain("Delete old?");
  expect(store.api).not.toHaveBeenCalled();
  const confirm = () => press([...question()!.querySelectorAll("button")].find((button) => button.textContent === "Delete"));
  store.api.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await confirm();
  expect(question()!.querySelector('[role="alert"]')!.textContent).toBe("That didn't work. Try again.");
  store.api.mockRejectedValueOnce(new ApiError("Only an admin can delete it", 403));
  await confirm();
  expect(question()!.querySelector('[role="alert"]')!.textContent).toBe("Only an admin can delete it");
  store.api.mockResolvedValue({ ok: true });
  await confirm();
  expect(store.api).toHaveBeenLastCalledWith("/api/bots/old", { method: "DELETE" });
  expect(question()).toBeNull();
  expect(sheet()).not.toBeNull();
});

it("offers to undo an archive, and puts the bot back", async () => {
  store.api.mockResolvedValue({ bot: bot("old") });
  await act(async () => announceArchiveNotice({ error: false, text: "old archived", restoreBot: { id: "old", name: "old" } }));
  const notice = document.querySelector<HTMLElement>('[role="status"]')!;
  expect(notice.textContent).toBe("old archivedUndo");
  await act(async () => notice.querySelector("button")!.click());
  expect(store.api).toHaveBeenCalledWith("/api/bots/old", { method: "PATCH", body: JSON.stringify({ hidden: false }) });
  expect(document.querySelector('[role="status"]')?.textContent).toContain("old");
});

it("says in the note that a bot did not come back, and never the browser's words", async () => {
  store.api.mockRejectedValue(new TypeError("Failed to fetch"));
  await act(async () => announceArchiveNotice({ error: false, text: "old archived", restoreBot: { id: "old", name: "old" } }));
  await press(document.querySelector('[role="status"] button'));
  expect(document.querySelector('[role="status"]')!.textContent).toBe("That didn't work. Try again.");
});
