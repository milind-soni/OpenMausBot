import { describe, expect, it } from "vitest";
import { notificationStatus, offersNotificationChip, type NotificationFacts } from "./notification-status";

const browser = (permission: NotificationFacts["browser"], browserTestFailed = false) => notificationStatus({ browser: permission, desktop: null, browserTestFailed });
const desktop = (state: "on" | "blocked" | "unasked" | "asking" | "unsupported", platform = "darwin", settings = true) =>
  notificationStatus({ browser: "granted", desktop: { state, settings }, platform });

describe("what the notifications row says", () => {
  it("in a browser, the site's permission: asked from a click, blocked in the browser's own settings", () => {
    expect(browser("default")).toEqual({ kind: "ask", system: "browser", settings: false });
    expect(browser("granted")).toEqual({ kind: "on", system: "browser", settings: false });
    expect(browser("denied")).toEqual({ kind: "blocked", system: "browser", settings: false });
    expect(browser("unsupported")).toEqual({ kind: "unavailable", system: "browser", settings: false });
  });

  it("in a browser, a test the system refused while the site was allowed is the computer blocking it", () => {
    expect(browser("granted", true)).toEqual({ kind: "blocked", system: "computer", settings: false });
    expect(browser("default", true).kind).toBe("ask");
  });

  it("in the desktop app, what the system said, never the page's own permission, which the app always grants", () => {
    expect(desktop("on")).toEqual({ kind: "on", system: "mac", settings: true });
    expect(desktop("blocked")).toEqual({ kind: "blocked", system: "mac", settings: true });
    expect(desktop("unasked"), "no banner yet: an app updated from before this knew nothing, so only a test can tell").toEqual({ kind: "check", system: "mac", settings: true });
    expect(desktop("asking")).toEqual({ kind: "asking", system: "mac", settings: true });
    expect(desktop("unsupported", "linux", false)).toEqual({ kind: "unavailable", system: "computer", settings: false });
    expect(desktop("blocked", "win32")).toEqual({ kind: "blocked", system: "windows", settings: true });
    expect(desktop("blocked", "linux", false)).toEqual({ kind: "blocked", system: "computer", settings: false });
  });

  it("in the desktop app, a page the app itself does not let notify is blocked, with no system page to fix it", () => {
    expect(notificationStatus({ browser: "denied", desktop: { state: "on", settings: true }, platform: "darwin" }))
      .toEqual({ kind: "blocked", system: "mac", settings: false });
  });
});

describe("MausBot's Turn on notifications chip", () => {
  it("shows only while notifications are known to be off and a click can turn them on", () => {
    expect(offersNotificationChip(null)).toBe(false);
    expect(offersNotificationChip(browser("default"))).toBe(true);
    expect(offersNotificationChip(desktop("unasked"))).toBe(true);
    expect(offersNotificationChip(desktop("asking"))).toBe(true);
    expect(offersNotificationChip(desktop("blocked"))).toBe(true);
    expect(offersNotificationChip(desktop("blocked", "linux", false))).toBe(false);
    expect(offersNotificationChip(browser("denied"))).toBe(false);
    expect(offersNotificationChip(browser("granted"))).toBe(false);
    expect(offersNotificationChip(desktop("on"))).toBe(false);
    expect(offersNotificationChip(browser("unsupported"))).toBe(false);
  });
});
