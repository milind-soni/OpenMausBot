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
vi.mock("../ArchivedBotsPanel", () => ({ ArchivedBotsPanel: ({ bots }: { bots: Bot[] }) => createElement("i", { "data-archived": bots.map((bot) => bot.id).join() }) }));
vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), api: store.api }));

const { TeamSheets } = await import("./TeamSheets");
const { BotEditorStore, initialState } = await import("@/state/store");
const { announceArchiveNotice } = await import("../bot-archive");
const { openTeamSheet } = await import("@/lib/team-sheets");
const { setLocale } = await import("@/lib/i18n");

const bot = (id: string, extra: Partial<Bot> = {}) => ({ id, name: id, threadId: `${id}-t`, messages: [], tasks: [], ...extra } as unknown as Bot);
let host: HTMLDivElement, root: Root;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  store.api.mockReset();
  store.dispatch.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const state = { ...initialState, bots: [bot("triage"), bot("old", { hidden: true }), bot("moved", { hidden: true, movedTo: "cloud" as never })] } as AppState;
  await act(async () => root.render(createElement(BotEditorStore, {
    value: { state, dispatch: store.dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} }, children: createElement(TeamSheets),
  })));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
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
  await act(async () => openTeamSheet({ kind: "archived" }));
  expect(host.querySelector("[data-archived]")?.getAttribute("data-archived")).toBe("old");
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
