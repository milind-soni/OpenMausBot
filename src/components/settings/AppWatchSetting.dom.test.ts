// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

const MAILER = { id: "b1", name: "Mailer", color: "blue" }, ADA = { id: "b2", name: "Ada", color: "green" };
const WATCH = { id: "w1", botId: "b1", app: "gmail", appName: "Gmail", accountId: "ca_1", account: "me@x.com" };
const CAN = { botId: "b2", app: "gmail", appName: "Gmail", accountId: "ca_2", account: "shop@x.com" };
type Features = { appWatch?: "off" | "on" };
const fixture = vi.hoisted(() => ({
  state: { config: {} as { features?: Features }, bots: [] as unknown[] },
  sent: [] as Array<{ path: string; method: string; body: unknown }>,
  dispatched: [] as unknown[],
  list: { available: true, watches: [] as unknown[], canWatch: [] as unknown[] },
  after: undefined as undefined | { available: boolean; watches: unknown[]; canWatch: unknown[] },
  failure: null as Error | null,
}));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: fixture.state, dispatch: (action: unknown) => fixture.dispatched.push(action) }),
  api: async (path: string, init?: { method: string; body?: string }) => {
    if (!init) return fixture.list;
    fixture.sent.push({ path, method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
    if (fixture.failure) throw fixture.failure;
    return path === "/api/config" ? { features: JSON.parse(init.body!).features } : fixture.after;
  },
}));

const { AppWatchSetting } = await import("./AppWatchSetting");
const { SettingsLook } = await import("../SettingsPrimitives");

let container: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  Object.assign(fixture, { failure: null, after: undefined, list: { available: true, watches: [WATCH], canWatch: [CAN] } });
  fixture.state.bots = [MAILER, ADA];
  fixture.sent.length = 0;
  fixture.dispatched.length = 0;
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

const show = async (features: Features) => {
  fixture.state.config = { features };
  await act(async () => { root.render(createElement(SettingsLook.Provider, { value: true }, createElement(AppWatchSetting))); });
};
const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const press = async (label: string) => { await act(async () => { button(label)!.click(); }); };

it("is not there where the server lists no switch (a team's place)", async () => {
  await show({});
  expect(container.innerHTML).toBe("");
});

it("is one switch while it is off, and saves only that", async () => {
  await show({ appWatch: "off" });
  expect(container.querySelectorAll("button")).toHaveLength(1);
  expect(button("Watch apps for me")!.getAttribute("aria-checked")).toBe("false");
  await press("Watch apps for me");
  expect(fixture.sent).toEqual([{ path: "/api/config", method: "PUT", body: { features: { appWatch: "on" } } }]);
  expect(fixture.dispatched).toEqual([{ type: "configStatus", config: { features: { appWatch: "on" } } }]);
});

it("lists who watches what with Stop, and who could with Start watching", async () => {
  await show({ appWatch: "on" });
  expect(container.textContent).toContain("Watches me@x.com");
  expect(container.textContent).toContain("Can watch shop@x.com");
  fixture.after = { available: true, watches: [WATCH, { ...CAN, id: "w2" }], canWatch: [] };
  await press("Start watching: Ada, shop@x.com");
  expect(button("Start watching: Ada, shop@x.com")).toBeNull();
  fixture.after = { available: true, watches: [], canWatch: [] };
  await press("Stop: Mailer, me@x.com");
  expect(fixture.sent).toEqual([
    { path: "/api/app-watch", method: "POST", body: { botId: "b2", app: "gmail", accountId: "ca_2" } },
    { path: "/api/app-watch/w1/stop", method: "POST", body: undefined },
  ]);
  expect(container.textContent).toContain("Connect an app such as Gmail, then ask a bot to watch it for you.");
});

it("says why a start did not work, in that row, and keeps the list", async () => {
  await show({ appWatch: "on" });
  fixture.failure = new Error("Ada may not read your Gmail.");
  await press("Start watching: Ada, shop@x.com");
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Ada may not read your Gmail.");
  expect([button("Start watching: Ada, shop@x.com"), button("Stop: Mailer, me@x.com")].every(Boolean)).toBe(true);
});
