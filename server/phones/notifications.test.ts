import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { MAX_NOTIFICATIONS, NOTIFICATION_KEEP_MS, NotificationInbox, phoneNotificationsPost } from "./notifications.ts";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(removeTempDir)); });

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 25, 12);

function inbox(now = () => NOW) {
  const dir = mkdtempSync(join(tmpdir(), "phone-notifications-"));
  dirs.push(dir);
  const file = join(dir, "phone-notifications.json");
  return { file, inbox: new NotificationInbox(file, now) };
}

const entry = (id: string, at: number, extra: Record<string, string> = {}) => ({ id, app: "Amazon", package: "in.amazon.mShop.android.shopping", at, ...extra });

describe("phone notification inbox", () => {
  it("keeps a phone's entries for its owner, once each, newest first in a search", () => {
    const { inbox: store } = inbox();
    expect(store.enabled("owner")).toBe(false);
    store.add("companion:d1", "owner", "Pixel", [entry("a", NOW - 2000, { title: "Delivered", text: "Your package was delivered" }), entry("b", NOW - 1000)]);
    store.add("companion:d1", "owner", "Pixel", [entry("a", NOW - 2000, { title: "Delivered" })]);
    expect(store.enabled("owner")).toBe(true);
    expect(store.enabled("someone")).toBe(false);
    expect(store.phones("owner")).toEqual([{ key: "companion:d1", name: "Pixel", at: NOW - 1000 }]);
    const found = store.search("companion:d1", {});
    expect(found.notifications.map((n) => n.at)).toEqual([new Date(NOW - 1000).toISOString(), new Date(NOW - 2000).toISOString()]);
    expect(found.notifications[1]).toEqual({ app: "Amazon", package: "in.amazon.mShop.android.shopping", at: new Date(NOW - 2000).toISOString(), title: "Delivered", text: "Your package was delivered" });
    expect(found.more).toBe(false);
  });

  it("an empty post turns the feature on with nothing kept yet", () => {
    const { inbox: store } = inbox();
    store.add("companion:d1", "owner", "Pixel", []);
    expect(store.enabled("owner")).toBe(true);
    expect(store.search("companion:d1", {}).notifications).toEqual([]);
  });

  it("drops entries older than seven days and keeps at most the newest MAX_NOTIFICATIONS", () => {
    const { inbox: store } = inbox();
    store.add("companion:d1", "owner", "Pixel", [entry("old", NOW - NOTIFICATION_KEEP_MS - 1), entry("new", NOW - DAY)]);
    expect(store.search("companion:d1", {}).notifications).toHaveLength(1);
    const many = Array.from({ length: MAX_NOTIFICATIONS + 5 }, (_, i) => entry(`m${i}`, NOW - 10_000 + i));
    for (let i = 0; i < many.length; i += 200) store.add("companion:d1", "owner", "Pixel", many.slice(i, i + 200));
    const all = store.search("companion:d1", { limit: 100 });
    expect(all.more).toBe(true);
    expect(store.count("companion:d1")).toBe(MAX_NOTIFICATIONS);
    expect(all.notifications[0]?.at).toBe(new Date(NOW - 10_000 + MAX_NOTIFICATIONS + 4).toISOString());
  });

  it("searches by every word, by app or package, and by time", () => {
    const { inbox: store } = inbox();
    store.add("companion:d1", "owner", "Pixel", [
      entry("a", NOW - 3 * DAY, { title: "Out for delivery" }),
      entry("b", NOW - 1000, { title: "Package delivered", text: "Left at the front door" }),
      { id: "c", app: "Swiggy", package: "in.swiggy.android", at: NOW - 500, title: "Order delivered" },
    ]);
    expect(store.search("companion:d1", { query: "DELIVERED door" }).notifications.map((n) => n.title)).toEqual(["Package delivered"]);
    expect(store.search("companion:d1", { app: "swiggy" }).notifications.map((n) => n.title)).toEqual(["Order delivered"]);
    expect(store.search("companion:d1", { app: "in.amazon" }).notifications).toHaveLength(2);
    expect(store.search("companion:d1", { from: new Date(NOW - DAY).toISOString() }).notifications).toHaveLength(2);
    expect(store.search("companion:d1", { to: new Date(NOW - DAY).toISOString() }).notifications.map((n) => n.title)).toEqual(["Out for delivery"]);
    expect(store.search("companion:d1", { limit: 1 })).toMatchObject({ more: true, notifications: [{ title: "Order delivered" }] });
    expect(store.search("companion:unknown", {}).notifications).toEqual([]);
  });

  it("removes a phone's record, and survives a restart with the file only the owner can read", () => {
    const { inbox: store, file } = inbox();
    store.add("companion:d1", "owner", "Pixel", [entry("a", NOW - 1000, { text: "secret" })]);
    store.add("companion:d2", "owner", "Tablet", [entry("b", NOW - 1000)]);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(new NotificationInbox(file, () => NOW).count("companion:d1")).toBe(1);
    expect(store.remove("companion:d1")).toBe(true);
    expect(store.remove("companion:d1")).toBe(false);
    expect(readFileSync(file, "utf8")).not.toContain("secret");
    expect(new NotificationInbox(file, () => NOW).phones("owner").map((p) => p.name)).toEqual(["Tablet"]);
  });

  it("takes entries past seven days out of the file though the phone posts no more", () => {
    let now = NOW;
    const { inbox: store, file } = inbox(() => now);
    store.add("companion:d1", "owner", "Pixel", [entry("a", NOW - 1000, { text: "secret" })]);
    now = NOW + NOTIFICATION_KEEP_MS;
    store.prune();
    expect(readFileSync(file, "utf8")).not.toContain("secret");
    expect(store.enabled("owner")).toBe(true);
  });

  it("starts empty from an unreadable file", () => {
    const { file } = inbox();
    writeFileSync(file, "not json");
    expect(new NotificationInbox(file, () => NOW).enabled("owner")).toBe(false);
  });
});

describe("phoneNotificationsPost", () => {
  it("cuts long fields to their limit instead of refusing the batch, and drops unknown fields", () => {
    const parsed = phoneNotificationsPost.safeParse({ phone: "Pixel", entries: [{ ...entry("a", NOW), text: "x".repeat(9000), extra: 1 }] });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.entries[0]?.text).toHaveLength(4000);
    expect(parsed.data?.entries[0]).not.toHaveProperty("extra");
  });

  it("refuses a bad id, a missing app or too many entries", () => {
    expect(phoneNotificationsPost.safeParse({ phone: "Pixel", entries: [{ ...entry("a b", NOW) }] }).success).toBe(false);
    expect(phoneNotificationsPost.safeParse({ phone: "Pixel", entries: [{ id: "a", package: "p", at: NOW }] }).success).toBe(false);
    expect(phoneNotificationsPost.safeParse({ phone: "Pixel", entries: Array.from({ length: 201 }, (_, i) => entry(`e${i}`, NOW)) }).success).toBe(false);
  });
});
