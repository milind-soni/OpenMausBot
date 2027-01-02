// @vitest-environment happy-dom
// A bot's menu opens the bot's working folder from the desktop app on the computer that holds it, and says so in the
// menu when the folder is gone.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({ advanced: false, admin: true, bots: [] as Bot[], config: {} as object }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, api: async () => ({}), useStore: () => ({ state: { ...original.initialState, bots: fixture.bots, config: fixture.config }, dispatch: vi.fn() }) };
});
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.advanced, readAdvancedMode: () => fixture.advanced, setAdvancedMode: vi.fn() }));
vi.mock("@/lib/thread-preferences", () => ({ useShowThreads: () => fixture.advanced }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));
vi.mock("./Avatar", () => ({ BotAvatar: () => null, MausAvatar: () => null }));

const { setLocale, t } = await import("@/lib/i18n");
const { BotContextMenu } = await import("./SidebarBotMenu");

const bot = (extra: Partial<Bot> = {}): Bot => ({
  id: "morning", threadId: "main", name: "Morning", title: "", description: "", notifications: true, color: "green", unread: false, messages: [],
  modelSelection: { instanceId: "claude", model: "m" }, tasks: [{ threadId: "main", title: "Main", createdAt: 1 }], ...extra,
});
const foldered = () => bot({ cwd: "/projects/site" });
const LABEL = "Open working folder";
const openFolder = vi.fn();
const onClose = vi.fn();
let root: Root;

const settle = async () => { for (let at = 0; at < 6; at += 1) await new Promise((done) => setTimeout(done, 0)); };
const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
/** The menu's labels, with More open where the menu has it. */
async function shown(shownBot: Bot, advanced: boolean): Promise<string[]> {
  fixture.advanced = advanced;
  fixture.bots = [shownBot];
  flushSync(() => root.render(createElement(BotContextMenu, { menu: { botId: shownBot.id, x: 10, y: 10 }, onClose, onArchive: vi.fn(), onDelete: vi.fn(), onMoveToSection: vi.fn(), onNewFolder: vi.fn(), onNewTaskFolder: vi.fn() })));
  await settle();
  const more = items().find((row) => row.textContent?.trim() === "More");
  if (more) { flushSync(() => more.click()); await settle(); }
  return items().map((row) => row.textContent?.trim() ?? "");
}
const press = async (label: string) => {
  const row = items().find((item) => item.textContent?.trim() === label);
  expect(row, label).toBeDefined();
  flushSync(() => row!.click());
  await settle();
};

beforeEach(() => {
  document.documentElement.dataset.reducedMotion = "true";
  setLocale("en");
  fixture.admin = true;
  openFolder.mockReset().mockResolvedValue("opened");
  onClose.mockReset();
  vi.stubGlobal("ogb", { openFolder });
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); document.body.innerHTML = ""; vi.unstubAllGlobals(); });

it("offers it to an owner or an admin of a bot with a folder of its own, in both menus", async () => {
  expect(await shown(foldered(), false)).toContain(LABEL);
  expect(await shown(foldered(), true)).toContain(LABEL);
});

it("leaves it out for a member, a bot with no folder of its own, a bot of another place, a browser and a window on another computer", async () => {
  fixture.admin = false;
  expect(await shown(foldered(), false)).not.toContain(LABEL);
  expect(await shown(foldered(), true)).not.toContain(LABEL);
  fixture.admin = true;
  expect(await shown(bot(), true)).not.toContain(LABEL);
  expect(await shown(bot({ id: "cloud:morning", cwd: "/projects/site" }), true)).not.toContain(LABEL);
  vi.stubGlobal("ogb", { openFolder, remoteClient: { active: true } });
  expect(await shown(foldered(), true)).not.toContain(LABEL);
  vi.stubGlobal("ogb", undefined);
  expect(await shown(foldered(), true)).not.toContain(LABEL);
});

it("opens the folder where the bot works, and closes the menu", async () => {
  await shown(foldered(), true);
  await press(LABEL);
  expect(openFolder).toHaveBeenCalledWith("/projects/site");
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(document.querySelector('[data-bot-menu] [role="alert"]')).toBeNull();
});

it("keeps the menu open and says what to do when the folder is gone", async () => {
  openFolder.mockResolvedValue("missing");
  await shown(foldered(), false);
  await press(LABEL);
  expect(onClose).not.toHaveBeenCalled();
  expect(document.querySelector('[data-bot-menu-flyout="more"] [role="alert"]')?.textContent).toBe(t("botAccess.folder.gone"));
});
