// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { initialState, type AppState, type Bot, type Group } from "./state/store";

let state: AppState;
vi.mock("./state/store", async (original) => ({
  ...await original<typeof import("./state/store")>(),
  StoreProvider: ({ children }: { children: ReactNode }) => children,
  useStore: () => ({ state, dispatch: () => {}, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} }),
}));
vi.mock("./lib/analytics", () => ({ initAnalytics: () => {}, track: () => {}, emailGateDone: () => true }));
const { default: App } = await import("./App");
const { resetTeamWelcome } = await import("./lib/team-welcome");
const { setAdvancedMode } = await import("./lib/interface-mode");
const { closeInbox, openInboxWork } = await import("./state/inbox");
const { rememberTeamSignIn } = await import("./lib/session");
const { openBackLayer } = await import("./lib/phone-back");
const { TOUCH_SCREEN } = await import("./lib/use-media-query");
const views = await import("./components/lazy-views");
for (const view of [views.TeamWelcome, views.CloudEngineSignIn, views.CloudWelcome, views.GroupView, views.WorkPanel]) await view.preload();

const WHO = { owner: "olive@acme.test", admin: "ada@acme.test", member: "bob@acme.test" } as const;
type Role = keyof typeof WHO;
let host: HTMLDivElement, root: Root;

async function open(role: Role, { layout = true, ai = true, inGroup = false, settings = true } = {}) {
  const email = WHO[role], admin = role !== "member";
  vi.stubGlobal("fetch", async (url: string) => {
    const path = new URL(String(url), "http://localhost").pathname;
    if (path === "/api/auth/session") return Response.json({ email, role, scopes: admin ? ["admin"] : [], canSave: admin, cloudHome: true, hosted: true, team: { id: "team-acme", name: "Acme", role }, teamRole: role, authenticated: true, kind: "session" });
    if (path === "/api/me") return Response.json({ welcome: { invitedBy: role === "owner" ? null : WHO.owner, welcomedAt: null, hints: [] } });
    return new Promise(() => {});
  });
  const maus = { id: "maus", threadId: "main", name: "MausBot", title: "", description: "", color: "chrome", defaultBot: { person: email }, messages: [{ id: "hello", role: "bot", kind: "text", text: "Hello", at: 1 }],
    tasks: [{ threadId: "main", title: "", createdAt: 1, private: true }], modelSelection: { instanceId: "claude", model: "sonnet" } } as unknown as Bot;
  const group = { id: "everyone", name: "Everyone", description: "", bulletin: "", memberIds: [], unread: false, threadId: "everyone-main", messages: [], tasks: [] } as unknown as Group;
  state = { ...initialState, connected: true, hydrated: true, bots: [maus], groups: [group], selectedId: inGroup ? group.id : "maus",
    config: settings ? { cloudHome: true, team: { id: "team-acme", name: "Acme", role }, onboarding: { completedAt: null, version: 1, hintsSeen: [] }, features: { teamLayout: layout } } as unknown as AppState["config"] : null,
    instances: [{ instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", models: { default: "sonnet", options: [{ id: "sonnet", label: "Sonnet" }] }, snapshot: { state: "available", authenticated: ai } }] };
  await act(async () => { root.render(createElement(App)); for (let turn = 0; turn < 6; turn++) await new Promise((done) => setTimeout(done, 0)); });
}
const has = (selector: string) => host.ownerDocument.querySelector(selector) !== null;
const chat = () => has("[data-chathead-pill]");

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear(); sessionStorage.clear();
  setAdvancedMode(false);
  resetTeamWelcome();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it.each(["owner", "admin", "member"] as const)("opens the %s of a team on their MausBot's chat, with nothing in front of it", async (role) => {
  await open(role);
  expect(chat()).toBe(true);
  for (const page of ["[data-team-welcome]", "[data-cloud-welcome]", "[data-cloud-setup]", "[data-cloud-sign-in]", '[role="dialog"]']) expect(has(page), page).toBe(false);
});

it("draws a team's bots and chats in no layout before the settings say which one", async () => {
  rememberTeamSignIn("https://cloud.example.test/cloud/team/team-acme");
  await open("member", { settings: false });
  expect(has("[data-sidebar-root]") || has('[data-look="composer"]')).toBe(false);
  await open("member");
  expect(has("[data-team-sidebar]")).toBe(true);
  expect(chat()).toBe(true);
});

it("still opens someone invited on the welcome while the team keeps the layout off", async () => {
  await open("member", { layout: false });
  expect(has("[data-team-welcome]")).toBe(true);
});

it("asks an owner or an admin to connect an AI first, and never a member", async () => {
  await open("admin", { ai: false });
  expect(has("[data-cloud-sign-in]")).toBe(true);
  await open("admin");
  expect(has("[data-cloud-sign-in]")).toBe(false);
  expect(chat()).toBe(true);
});

it("opens a member of a team with no AI on the chat all the same", async () => {
  await open("member", { ai: false });
  expect(has("[data-cloud-sign-in]")).toBe(false);
  expect(chat()).toBe(true);
});

it.each([[true, 1], [false, 0]])("gives Back to what is open on top of a wide touch screen, with the layout %s", async (layout, taken) => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === TOUCH_SCREEN, addEventListener: () => {}, removeEventListener: () => {} }));
  const back = vi.fn();
  await open("member", { layout });
  let close = () => {};
  await act(async () => { close = openBackLayer({ steps: 1, back: () => { back(); close(); } }); });
  await act(async () => { window.dispatchEvent(new PopStateEvent("popstate", { state: null })); });
  expect(back).toHaveBeenCalledTimes(taken);
  if (!taken) await act(async () => close());
});

it("keeps a group chat open for an admin of a team with no AI: people talk there", async () => {
  await open("admin", { ai: false, inGroup: true });
  expect(has("[data-cloud-sign-in]")).toBe(false);
  expect(has("[data-with-people]")).toBe(true);
});

it("opens the team's work while the inbox has not answered", async () => {
  await open("member");
  await act(async () => openInboxWork());
  expect(has("[data-work-panel]")).toBe(true);
  await act(async () => closeInbox());
});
