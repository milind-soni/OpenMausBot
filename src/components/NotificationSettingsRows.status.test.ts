// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { DesktopNotificationStatus } from "@/lib/notification-status";

type DesktopNotificationTest = DesktopNotificationStatus & { tested: "shown" | "failed" | "unknown"; detail?: string };

const prefs = vi.hoisted(() => ({ setFinishedNotifications: vi.fn() }));
vi.mock("@/lib/notification-preferences", () => ({
  useNotificationSounds: () => true,
  setNotificationSounds: vi.fn(),
  useNotificationFeed: () => false,
  setNotificationFeed: vi.fn(),
  useFinishedNotifications: () => true,
  setFinishedNotifications: prefs.setFinishedNotifications,
  useReportNotifications: () => true,
  setReportNotifications: vi.fn(),
}));

let root: Root | undefined;
let container: HTMLDivElement;
let permission: NotificationPermission;
const requestPermission = vi.fn(async (): Promise<NotificationPermission> => { permission = "granted"; return "granted"; });
const shown: { title: string; options: NotificationOptions }[] = [];

class FakeNotification {
  static get permission() { return permission; }
  static requestPermission = requestPermission;
  onshow: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onclick: (() => void) | null = null;
  constructor(title: string, options: NotificationOptions) {
    shown.push({ title, options });
    queueMicrotask(() => this.onshow?.());
  }
  close() {}
}

function desktopBridge(status: DesktopNotificationStatus, test?: DesktopNotificationTest) {
  const bridge = {
    show: vi.fn(), onOpen: vi.fn(),
    status: vi.fn(async () => status),
    test: vi.fn(async () => test ?? { ...status, tested: "shown" as const }),
    openSettings: vi.fn(async () => true),
  };
  Object.assign(window, { ogb: { platform: "darwin", desktopNotifications: bridge } });
  return bridge;
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  shown.length = 0;
  permission = "default";
  setLocale("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("Notification", FakeNotification);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  container.remove();
  delete (window as { ogb?: unknown }).ogb;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount(advanced = false) {
  const { NotificationRows } = await import("./NotificationSettingsRows");
  await act(async () => root!.render(createElement(NotificationRows, { simple: true, advanced })));
}
const button = (name: string) => [...container.querySelectorAll("button")].find((each) => each.textContent === name);
const click = async (name: string) => { await act(async () => button(name)!.click()); };

it("in a browser, asks only from a click, then says notifications are on and turns finished notices on", async () => {
  await mount();
  expect(container.textContent).toContain("Notifications aren't on yet");
  expect(requestPermission).not.toHaveBeenCalled();
  await click("Allow notifications");
  expect(requestPermission).toHaveBeenCalledOnce();
  expect(prefs.setFinishedNotifications).toHaveBeenCalledWith(true);
  expect(container.textContent).toContain("Notifications are on");
  expect(button("Send a test")).toBeDefined();
});

it("in a browser, a test shows a banner and says where to look if it didn't appear", async () => {
  permission = "granted";
  await mount();
  await click("Send a test");
  expect(shown).toEqual([{ title: "MausBot can notify you", options: expect.objectContaining({ tag: "openmausbot:test", silent: false }) }]);
  expect(container.textContent).toContain("Test sent. Didn't see it?");
});

it("in a browser that blocks the site, says so with no button that can't help", async () => {
  permission = "denied";
  await mount();
  expect(container.textContent).toContain("This browser is blocking MausBot's notifications");
  expect(container.textContent, "said once, by the status").not.toContain("Notifications are blocked for this site");
  expect(button("Send a test")).toBeUndefined();
  expect(button("Allow notifications")).toBeUndefined();
});

it("in the desktop app, reads what macOS said without showing anything, and opens its settings when blocked", async () => {
  const bridge = desktopBridge({ state: "blocked", settings: true });
  permission = "granted";
  await mount();
  expect(bridge.status).toHaveBeenCalled();
  expect(bridge.test).not.toHaveBeenCalled();
  expect(container.textContent).toContain("macOS isn't showing MausBot's notifications");
  expect(button("Send a test")).toBeUndefined();
  await click("Open System Settings");
  expect(bridge.openSettings).toHaveBeenCalledOnce();
  expect(button("Open System Settings"), "back from System Settings, a test tells whether it worked").toBeUndefined();
  bridge.test.mockResolvedValueOnce({ state: "blocked", settings: true, tested: "failed" });
  await click("Send a test");
  expect(button("Open System Settings"), "still refused: System Settings again").toBeDefined();
  await click("Open System Settings");
  bridge.test.mockResolvedValueOnce({ state: "on", settings: true, tested: "shown" });
  await click("Send a test");
  expect(container.textContent).toContain("Notifications are on");
});

it("in the desktop app, a test the system showed turns the row on, and one it refused turns it blocked, with its words", async () => {
  const bridge = desktopBridge({ state: "unasked", settings: true }, { state: "on", settings: true, tested: "shown" });
  permission = "granted";
  await mount();
  expect(container.textContent).toContain("Check that notifications reach you");
  expect(container.textContent).not.toContain("aren't on yet");
  await click("Send a test");
  expect(bridge.test).toHaveBeenCalledWith({ title: "MausBot can notify you", body: expect.any(String), silent: false });
  expect(prefs.setFinishedNotifications, "a test never turns a switch the person set").not.toHaveBeenCalled();
  expect(container.textContent).toContain("Notifications are on");
  expect(container.textContent).toContain("Test sent.");

  bridge.test.mockResolvedValueOnce({ state: "blocked", settings: true, tested: "failed", detail: "Notifications are not allowed for this application" });
  await click("Send a test");
  expect(container.textContent).toContain("macOS isn't showing MausBot's notifications");
  expect(container.querySelector("[data-notification-detail]")?.textContent).toBe("Notifications are not allowed for this application");
  expect(button("Open System Settings")).toBeDefined();
});

it("on macOS, a first refusal says to answer macOS's question", async () => {
  desktopBridge({ state: "asking", settings: true });
  permission = "granted";
  await mount();
  expect(container.textContent).toContain("Choose Allow when macOS asks");
  expect(button("Send a test")).toBeDefined();
  expect(button("Open System Settings")).toBeUndefined();
});

it("Simple keeps the status, finished notices and sounds; Advanced adds scheduled reports and the feed", async () => {
  permission = "granted";
  await mount();
  const titles = () => [...container.querySelectorAll('[data-setting-row], [role="group"]')].map((row) => row.textContent ?? "");
  expect(titles().some((row) => row.includes("Scheduled report notifications"))).toBe(false);
  expect(titles().some((row) => row.includes("Notification feed"))).toBe(false);
  expect(container.textContent).toContain("Notification sounds");
  expect(container.querySelector('[data-settings-block="notification-status"]')).not.toBeNull();
  await act(async () => root!.unmount());
  root = createRoot(container);
  await mount(true);
  expect(container.textContent).toContain("Scheduled report notifications");
  expect(container.textContent).toContain("Notification feed");
});
