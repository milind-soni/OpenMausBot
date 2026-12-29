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
  /** What the next reads of the list answer, before `list` does. */
  reads: [] as Array<() => unknown>,
}));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: fixture.state, dispatch: (action: unknown) => fixture.dispatched.push(action) }),
  api: async (path: string, init?: { method: string; body?: string }) => {
    if (!init) return fixture.reads.length ? fixture.reads.shift()!() : fixture.list;
    fixture.sent.push({ path, method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
    if (fixture.failure) throw fixture.failure;
    return path === "/api/config" ? { features: JSON.parse(init.body!).features } : fixture.after;
  },
}));

const { AppWatchSetting } = await import("./AppWatchSetting");
const { ApiError } = await import("@/state/store");
const { SettingsLook } = await import("../SettingsPrimitives");

let container: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  Object.assign(fixture, { failure: null, after: undefined, list: { available: true, watches: [WATCH], canWatch: [CAN] } });
  fixture.state.bots = [MAILER, ADA];
  fixture.sent.length = 0;
  fixture.reads.length = 0;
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

it("says that it is loading, and nothing of what it does not know yet", async () => {
  let answer = (_list: unknown) => {};
  fixture.reads.push(() => new Promise((done) => { answer = done; }));
  await show({ appWatch: "on" });
  expect(container.querySelector('[role="status"]')?.textContent).toBe("Loading…");
  await act(async () => { answer(fixture.list); });
  expect([container.querySelector('[role="status"]'), container.textContent!.includes("Watches me@x.com")]).toEqual([null, true]);
});

it("a list that could not be read can be asked for again", async () => {
  fixture.reads.push(() => { throw new Error("The server did not answer."); }, () => ({ available: true, watches: [], canWatch: [], unchecked: true }));
  const again = () => [...container.querySelectorAll("button")].find((one) => one.textContent === "Try again");
  await show({ appWatch: "on" });
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("The server did not answer.");
  await act(async () => { again()!.click(); });
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Your apps could not be checked.");
  expect(container.textContent).not.toContain("Connect an app such as Gmail");
  await act(async () => { again()!.click(); });
  expect([container.querySelector('[role="alert"]'), container.textContent!.includes("Watches me@x.com")]).toEqual([null, true]);
});

it("does not read the list again while a Start is on its way, which would show the old one", async () => {
  fixture.list = { available: true, watches: [WATCH], canWatch: [CAN], unchecked: true } as typeof fixture.list;
  await show({ appWatch: "on" });
  let answer = (_list: unknown) => {}, reads = 0;
  fixture.after = new Promise((done) => { answer = done; }) as never;
  await press("Start watching: Ada, shop@x.com");
  fixture.reads.push(() => { reads += 1; return fixture.list; });
  const again = () => [...container.querySelectorAll("button")].find((one) => one.textContent === "Try again")!;
  expect(again().getAttribute("aria-disabled")).toBe("true");
  await act(async () => { again().click(); });
  expect(reads).toBe(0);
  await act(async () => { answer({ available: true, watches: [WATCH, { ...CAN, id: "w2" }], canWatch: [], unchecked: true }); });
  expect(button("Stop: Ada, shop@x.com")).not.toBeNull();
  await act(async () => { again().click(); });
  expect(reads).toBe(1);
});

it("keeps the keyboard in the row after Start and Stop", async () => {
  await show({ appWatch: "on" });
  const started = button("Start watching: Ada, shop@x.com")!;
  started.focus();
  fixture.after = { available: true, watches: [WATCH, { ...CAN, id: "w2" }], canWatch: [] };
  await press("Start watching: Ada, shop@x.com");
  expect([document.activeElement === started, document.activeElement?.getAttribute("aria-label")]).toEqual([true, "Stop: Ada, shop@x.com"]);
  fixture.after = fixture.list;
  await press("Stop: Ada, shop@x.com");
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Start watching: Ada, shop@x.com");
});

it("reads the list again when it was out of date, and says why also where the row is gone", async () => {
  await show({ appWatch: "on" });
  fixture.failure = new ApiError("Mailer already watches shop@x.com.", 409, {});
  fixture.list = { available: true, watches: [WATCH, { ...CAN, id: "w3", botId: "b1" }], canWatch: [] };
  await press("Start watching: Ada, shop@x.com");
  expect([button("Start watching: Ada, shop@x.com"), Boolean(button("Stop: Mailer, shop@x.com"))]).toEqual([null, true]);
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Mailer already watches shop@x.com.");
});
