// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { ICloudCalendarConnectAnswer, ICloudCalendarStatus } from "../../shared/icloud-calendar";

const fixture = vi.hoisted(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  return { api: vi.fn() };
});
vi.mock("@/state/store", () => ({ api: fixture.api }));

import { ICloudCalendarCard } from "./ICloudCalendarCard";

const ACCOUNT = { appleId: "tester@example.com", connectedAt: "2026-12-01T10:00:00.000Z" };
const APP_PASSWORD = "abcd-efgh-ijkl-mnop";

interface Server {
  status: ICloudCalendarStatus;
  answer: ICloudCalendarConnectAnswer;
  calls: Array<[string, unknown]>;
}
let server: Server;
let host: HTMLDivElement;
let root: Root;
let onConnection: ReturnType<typeof vi.fn<(connected: boolean | null) => void>>;

const settle = () => act(async () => { for (let turn = 0; turn < 8; turn += 1) await Promise.resolve(); });
const card = () => host.querySelector<HTMLElement>('[data-app-tile="icloudcalendar"]');
const text = () => card()?.textContent ?? "";
const button = (label: string) => [...host.querySelectorAll("button")].find((element) => element.textContent?.trim() === label);
const input = (type: string) => host.querySelector<HTMLInputElement>(`[data-icloud-calendar-form] input[type="${type}"]`)!;

async function mount(state: Partial<Server>) {
  server = { status: { state: "signed-out" }, answer: { ok: true, account: ACCOUNT, calendars: ["Home", "Work"] }, calls: [], ...state };
  fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (path !== "/api/icloud-calendar") throw new Error(`unexpected ${method} ${path}`);
    server.calls.push([method, typeof init?.body === "string" ? JSON.parse(init.body) : undefined]);
    if (method === "POST" && server.answer.ok) server.status = { state: "connected", account: server.answer.account };
    if (method === "POST") return server.answer;
    if (method === "DELETE") server.status = { state: "signed-out" };
    return server.status;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(ICloudCalendarCard, { onConnection })));
  await settle();
}

async function type(element: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function click(label: string) {
  await act(async () => { button(label)!.click(); });
  await settle();
}
async function submit() {
  await act(async () => { host.querySelector<HTMLFormElement>("[data-icloud-calendar-form]")!.requestSubmit(); });
  await settle();
}

beforeEach(() => {
  setLocale("en");
  fixture.api.mockReset();
  onConnection = vi.fn<(connected: boolean | null) => void>();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("the iCloud Calendar card in Apps", () => {
  it("connects with an Apple ID and an app-specific password, says how many calendars it found, and forgets the password", async () => {
    await mount({});
    expect(card()?.dataset.icloudCalendarState).toBe("signed-out");
    expect(text()).toContain("iCloud Calendar");
    expect(onConnection).toHaveBeenLastCalledWith(false);
    await click("Connect");
    expect(host.querySelector<HTMLAnchorElement>('a[href="https://account.apple.com/account/manage"]')).not.toBeNull();
    await type(input("text"), " tester@example.com ");
    await type(input("password"), APP_PASSWORD);
    await submit();
    expect(server.calls.filter(([method]) => method === "POST")).toEqual([["POST", { appleId: "tester@example.com", password: APP_PASSWORD }]]);
    expect(card()?.dataset.icloudCalendarState).toBe("connected");
    expect(text()).toContain("tester@example.com");
    expect(text()).toContain("Connected. Calendars found: 2.");
    expect(host.querySelector("[data-icloud-calendar-form]")).toBeNull();
    expect(host.innerHTML).not.toContain(APP_PASSWORD);
    expect(onConnection).toHaveBeenLastCalledWith(true);
  });

  it("takes a phone-number Apple ID, and drops its \"Connected\" line once a refresh finds it signed out elsewhere", async () => {
    await mount({});
    await click("Connect");
    await type(input("text"), "+14155552671");
    await type(input("password"), APP_PASSWORD);
    await submit();
    expect(server.calls.filter(([method]) => method === "POST")).toEqual([["POST", { appleId: "+14155552671", password: APP_PASSWORD }]]);
    expect(text()).toContain("Connected. Calendars found: 2.");
    server.status = { state: "signed-out" };
    await act(async () => root.render(createElement(ICloudCalendarCard, { onConnection, refreshKey: 1 })));
    await settle();
    expect(card()?.dataset.icloudCalendarState).toBe("signed-out");
    expect(text()).not.toContain("Connected. Calendars found");
  });

  it("says when a later status check fails, and clears it once a retry reads the status", async () => {
    await mount({ status: { state: "connected", account: ACCOUNT } });
    const ok = fixture.api.getMockImplementation()!;
    fixture.api.mockImplementation(async () => { throw new Error("offline"); });
    await act(async () => root.render(createElement(ICloudCalendarCard, { onConnection, refreshKey: 1 })));
    await settle();
    expect(text()).toContain("Couldn't check iCloud Calendar just now.");
    expect(text()).toContain(ACCOUNT.appleId);
    fixture.api.mockImplementation(ok);
    await click("Retry");
    await settle();
    expect(text()).not.toContain("Couldn't check iCloud Calendar just now.");
  });

  it("shows Apple's refusal and keeps the form open to try again", async () => {
    await mount({ answer: { ok: false, error: "Apple refused that Apple ID and password." } });
    await click("Connect");
    await type(input("text"), "tester@example.com");
    await type(input("password"), "wrong");
    await submit();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Apple refused that Apple ID and password.");
    expect(host.querySelector("[data-icloud-calendar-form]")).not.toBeNull();
    expect(onConnection).toHaveBeenLastCalledWith(false);
  });

  it("shows a connected account's problem and disconnects it", async () => {
    await mount({ status: { state: "connected", account: { ...ACCOUNT, problem: "Apple stopped accepting this password." } } });
    expect(text()).toContain("Apple stopped accepting this password.");
    await click("Disconnect");
    expect(server.calls.at(-1)).toEqual(["DELETE", undefined]);
    expect(card()?.dataset.icloudCalendarState).toBe("signed-out");
    expect(onConnection).toHaveBeenLastCalledWith(false);
  });

  it("keeps a connect's answer when the first status read comes back after it, and locks the card while connecting", async () => {
    let answerFirstRead!: () => void;
    await mount({});
    const firstRead = new Promise<void>((resolve) => { answerFirstRead = resolve; });
    const serveNow = fixture.api.getMockImplementation()!;
    let reads = 0;
    let answerConnect!: () => void;
    const connecting = new Promise<void>((resolve) => { answerConnect = resolve; });
    fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "GET" && reads++ === 0) { const stale = { state: "signed-out" }; await firstRead; return stale; }
      if (method === "POST") await connecting;
      return serveNow(path, init);
    });
    await act(async () => root.render(createElement(ICloudCalendarCard, { onConnection, refreshKey: 1 })));
    await click("Connect");
    await type(input("text"), "tester@example.com");
    await type(input("password"), APP_PASSWORD);
    await submit();
    expect(button("Cancel")?.disabled).toBe(true);
    await act(async () => { answerConnect(); });
    await settle();
    expect(card()?.dataset.icloudCalendarState).toBe("connected");
    await act(async () => { answerFirstRead(); });
    await settle();
    expect(card()?.dataset.icloudCalendarState).toBe("connected");
    expect(onConnection).toHaveBeenLastCalledWith(true);
  });

  it("stays out of Apps where iCloud Calendar can't run", async () => {
    await mount({ status: { state: "unavailable", reason: "not here" } });
    expect(card()).toBeNull();
  });
});
