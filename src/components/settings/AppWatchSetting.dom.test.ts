// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

const MAILER = { id: "b1", name: "Mailer", color: "blue" }, ADA = { id: "b2", name: "Ada", color: "green" };
const WATCH = { id: "w1", botId: "b1", app: "gmail", appName: "Gmail", accountId: "ca_1", account: "me@x.com" };
const CAN = { botId: "b2", app: "gmail", appName: "Gmail", accountId: "ca_2", account: "shop@x.com" };
const MAILER_ME = "Mailer watches me@x.com", ADA_SHOP = "Ada watches shop@x.com";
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
const on = (label: string) => button(label)?.getAttribute("aria-checked");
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

it("lists who watches what first, then who could, each with one switch", async () => {
  await show({ appWatch: "on" });
  expect(container.textContent).toContain("Watches me@x.com");
  expect(container.textContent).toContain("Can watch shop@x.com");
  expect([...container.querySelectorAll("button")].map((one) => [one.getAttribute("role"), one.getAttribute("aria-label"), one.getAttribute("aria-checked")])).toEqual([
    ["switch", "Watch apps for me", "true"], ["switch", MAILER_ME, "true"], ["switch", ADA_SHOP, "false"],
  ]);
  fixture.after = { available: true, watches: [WATCH, { ...CAN, id: "w2" }], canWatch: [] };
  await press(ADA_SHOP);
  expect(on(ADA_SHOP)).toBe("true");
  fixture.after = { available: true, watches: [], canWatch: [] };
  await press(MAILER_ME);
  expect(fixture.sent).toEqual([
    { path: "/api/app-watch", method: "POST", body: { botId: "b2", app: "gmail", accountId: "ca_2" } },
    { path: "/api/app-watch/w1/stop", method: "POST", body: undefined },
  ]);
  expect(container.textContent).toContain("Connect an app such as Gmail, then ask a bot to watch it for you.");
});

it("puts more than three that could be watched behind one row, and a watch that goes off stays in sight", async () => {
  const could = (n: number) => Array.from({ length: n }, (_, i) => ({ ...CAN, accountId: `ca_${i + 2}`, account: `shop${i}@x.com` })), names = () => [...container.querySelectorAll("button")].map((one) => one.getAttribute("aria-label") ?? one.textContent);
  const more = () => [...container.querySelectorAll("button")].find((one) => one.textContent === "Watch another account");
  fixture.list = { available: true, watches: [WATCH], canWatch: could(3) };
  await show({ appWatch: "on" });
  expect([names().length, more()]).toEqual([5, undefined]);
  await act(async () => root.unmount()); root = createRoot(container);
  fixture.list = { available: true, watches: [WATCH], canWatch: could(4) };
  await show({ appWatch: "on" });
  expect([names(), more()!.getAttribute("aria-expanded")]).toEqual([["Watch apps for me", MAILER_ME, "Watch another account"], "false"]);
  await act(async () => { more()!.click(); });
  expect([names().length, more()!.getAttribute("aria-expanded")]).toEqual([7, "true"]);
  await act(async () => { more()!.click(); });
  const { id: _id, ...mailer } = WATCH;
  fixture.after = { available: true, watches: [], canWatch: [mailer, ...could(4)] };
  button(MAILER_ME)!.focus();
  await press(MAILER_ME);
  expect([on(MAILER_ME), document.activeElement === button(MAILER_ME), names()[1]]).toEqual(["false", true, "Watch an account"]);
});

it("says why a start did not work, in that row, and keeps the list", async () => {
  await show({ appWatch: "on" });
  fixture.failure = new Error("Ada may not read your Gmail.");
  await press(ADA_SHOP);
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Ada may not read your Gmail.");
  expect([button(ADA_SHOP), button(MAILER_ME)].every(Boolean)).toBe(true);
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
  await press(ADA_SHOP);
  fixture.reads.push(() => { reads += 1; return fixture.list; });
  const again = () => [...container.querySelectorAll("button")].find((one) => one.textContent === "Try again")!;
  expect(again().getAttribute("aria-disabled")).toBe("true");
  await act(async () => { again().click(); });
  expect(reads).toBe(0);
  await act(async () => { answer({ available: true, watches: [WATCH, { ...CAN, id: "w2" }], canWatch: [], unchecked: true }); });
  expect(on(ADA_SHOP)).toBe("true");
  await act(async () => { again().click(); });
  expect(reads).toBe(1);
});

it("keeps the keyboard on the switch, on and off", async () => {
  await show({ appWatch: "on" });
  const started = button(ADA_SHOP)!;
  started.focus();
  fixture.after = { available: true, watches: [WATCH, { ...CAN, id: "w2" }], canWatch: [] };
  await press(ADA_SHOP);
  expect([document.activeElement === started, on(ADA_SHOP)]).toEqual([true, "true"]);
  fixture.after = fixture.list;
  await press(ADA_SHOP);
  expect([document.activeElement === started, on(ADA_SHOP)]).toEqual([true, "false"]);
});

it("reads the list again when it was out of date, and says why also where the row is gone", async () => {
  await show({ appWatch: "on" });
  fixture.failure = new ApiError("Mailer already watches shop@x.com.", 409, {});
  fixture.list = { available: true, watches: [WATCH, { ...CAN, id: "w3", botId: "b1" }], canWatch: [] };
  await press(ADA_SHOP);
  expect([button(ADA_SHOP), Boolean(button("Mailer watches shop@x.com"))]).toEqual([null, true]);
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Mailer already watches shop@x.com.");
});
