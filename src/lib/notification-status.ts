import { useSyncExternalStore } from "react";
import { requestNotificationPermission } from "./notify";

type DesktopBridge = NonNullable<NonNullable<Window["ogb"]>["desktopNotifications"]>;
export type DesktopNotificationStatus = NonNullable<Awaited<ReturnType<NonNullable<DesktopBridge["status"]>>>>;
type DesktopNotificationTest = NonNullable<Awaited<ReturnType<NonNullable<DesktopBridge["test"]>>>>;

export type BrowserNotificationPermission = NotificationPermission | "unsupported";

/** `ask`: the browser has not asked yet, and asking is one click. `check`: the desktop app has shown nothing yet, so only a
 * test can tell (on macOS the first one is what makes macOS ask). `asking`: macOS may still be waiting on its question. */
export type NotificationStatusKind = "on" | "blocked" | "ask" | "check" | "asking" | "unavailable";

/** Whose settings decide: the desktop app's system, or the browser's site settings. */
export type NotificationSystem = "mac" | "windows" | "computer" | "browser";

export interface NotificationStatus {
  kind: NotificationStatusKind;
  system: NotificationSystem;
  /** The system's settings for this app can be opened from here. */
  settings: boolean;
}

export interface NotificationFacts {
  browser: BrowserNotificationPermission;
  /** What the desktop app's main read from the system: null in a browser, or in an app too old to say. */
  desktop: DesktopNotificationStatus | null;
  platform?: string;
  /** A test this browser itself showed was refused by the system. */
  browserTestFailed?: boolean;
}

const systemOf = (platform: string | undefined): NotificationSystem =>
  platform === "darwin" ? "mac" : platform === "win32" ? "windows" : "computer";

/** What the notifications row says. On the desktop app the page's own permission says only what the app allows a page:
 * the system's answer comes from main. */
export function notificationStatus({ browser, desktop, platform, browserTestFailed = false }: NotificationFacts): NotificationStatus {
  if (desktop) {
    const system = systemOf(platform);
    if (browser === "denied") return { kind: "blocked", system, settings: false };
    switch (desktop.state) {
      case "on": return { kind: "on", system, settings: desktop.settings };
      case "blocked": return { kind: "blocked", system, settings: desktop.settings };
      case "unasked": return { kind: "check", system, settings: desktop.settings };
      case "asking": return { kind: "asking", system, settings: desktop.settings };
      default: return { kind: "unavailable", system, settings: false };
    }
  }
  if (browser === "unsupported") return { kind: "unavailable", system: "browser", settings: false };
  if (browser === "denied") return { kind: "blocked", system: "browser", settings: false };
  if (browser === "default") return { kind: "ask", system: "browser", settings: false };
  return browserTestFailed ? { kind: "blocked", system: "computer", settings: false } : { kind: "on", system: "browser", settings: false };
}

/** Whether MausBot's intro offers to turn notifications on: only when they are known to be off and one click can help. */
export const offersNotificationChip = (status: NotificationStatus | null): boolean =>
  status !== null && (status.kind === "ask" || status.kind === "check" || status.kind === "asking" || (status.kind === "blocked" && status.settings));

export type TestOutcome = DesktopNotificationTest["tested"];

interface Snapshot {
  status: NotificationStatus | null;
  testing: boolean;
  tested: TestOutcome | null;
  /** The system's own words when it refused the last test. */
  detail: string | null;
}

const bridge = () => (typeof window === "undefined" ? undefined : window.ogb?.desktopNotifications);
const browserPermission = (): BrowserNotificationPermission => (typeof Notification === "undefined" ? "unsupported" : Notification.permission);
const platform = () => (typeof window === "undefined" ? undefined : window.ogb?.platform);

let desktop: DesktopNotificationStatus | null | undefined;
let browserTestFailed = false;
let snapshot: Snapshot = { status: null, testing: false, tested: null, detail: null };
const listeners = new Set<() => void>();

function publish(next: Partial<Snapshot>) {
  const facts = desktop === undefined ? null : { browser: browserPermission(), desktop, platform: platform(), browserTestFailed };
  snapshot = { ...snapshot, ...next, status: facts ? notificationStatus(facts) : null };
  for (const listener of listeners) listener();
}

/** Reads the state again without showing anything: never a banner, never a question. */
export async function refreshNotificationStatus(): Promise<void> {
  const read = bridge()?.status;
  try {
    desktop = read ? await read() : null;
  } catch {
    desktop = null;
  }
  publish({});
}

function refreshWhenBack() {
  if (document.visibilityState === "visible") void refreshNotificationStatus();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    void refreshNotificationStatus();
    window.addEventListener("focus", refreshWhenBack);
    document.addEventListener("visibilitychange", refreshWhenBack);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    window.removeEventListener("focus", refreshWhenBack);
    document.removeEventListener("visibilitychange", refreshWhenBack);
  };
}

const EMPTY: Snapshot = { status: null, testing: false, tested: null, detail: null };

export function useNotificationStatus(): Snapshot {
  return useSyncExternalStore(subscribe, () => snapshot, () => EMPTY);
}

export interface TestNote {
  title: string;
  body: string;
  silent: boolean;
}

const TEST_TAG = "openmausbot:test";
const BROWSER_TEST_WAIT_MS = 8_000;

function showInBrowser(note: TestNote): Promise<TestOutcome> {
  return new Promise((resolve) => {
    let banner: Notification;
    try {
      banner = new Notification(note.title, { body: note.body, silent: note.silent, tag: TEST_TAG });
    } catch {
      return resolve("failed");
    }
    const timer = window.setTimeout(() => resolve("unknown"), BROWSER_TEST_WAIT_MS);
    banner.onshow = () => { window.clearTimeout(timer); resolve("shown"); };
    banner.onerror = () => { window.clearTimeout(timer); resolve("failed"); };
    banner.onclick = () => { window.focus(); banner.close(); };
  });
}

/** Shows a test banner now, from a click: on macOS the first one is what makes macOS ask. */
export async function sendTestNotification(note: TestNote): Promise<void> {
  if (snapshot.testing) return;
  publish({ testing: true, tested: null, detail: null });
  let tested: TestOutcome = "unknown";
  let detail: string | null = null;
  try {
    const test = bridge()?.test;
    const answer = test ? await test(note) : null;
    if (answer) {
      desktop = { state: answer.state, settings: answer.settings };
      tested = answer.tested;
      detail = answer.detail || null;
    } else if (browserPermission() === "granted") {
      tested = await showInBrowser(note);
      browserTestFailed = tested === "failed";
    } else tested = "failed";
  } catch {
    tested = "failed";
  }
  publish({ testing: false, tested, detail });
}

/** The browser's own question, from a click. Resolves to the permission it moved to, null when nothing changed. */
export async function allowNotifications(): Promise<NotificationPermission | null> {
  if (browserPermission() !== "default") return null;
  const permission = await requestNotificationPermission();
  publish({});
  return permission === "default" ? null : permission;
}

export async function openNotificationSettings(): Promise<boolean> {
  try {
    return (await bridge()?.openSettings?.()) === true;
  } catch {
    return false;
  }
}
