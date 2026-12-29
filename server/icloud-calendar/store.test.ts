import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ICLOUD_CALENDAR_FILE, ICLOUD_CALENDAR_KEY_FILE, ICloudCalendarStore } from "./store.ts";

const PASSWORD = "abcd-efgh-ijkl-mnop";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const dataDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "icloud-calendar-store-"));
  dirs.push(dir);
  return dir;
};

describe("ICloudCalendarStore", () => {
  it("keeps the sign-in sealed in owner-only files and reads it back after a restart", () => {
    const dir = dataDir();
    new ICloudCalendarStore(dir).put({ appleId: "someone@example.com", password: PASSWORD, connectedAt: 1 });
    expect(readFileSync(join(dir, ICLOUD_CALENDAR_FILE)).toString("latin1")).not.toContain(PASSWORD);
    if (process.platform !== "win32") {
      expect(statSync(join(dir, ICLOUD_CALENDAR_FILE)).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, ICLOUD_CALENDAR_KEY_FILE)).mode & 0o777).toBe(0o600);
    }
    const again = new ICloudCalendarStore(dir);
    expect(again.get()).toEqual({ appleId: "someone@example.com", password: PASSWORD, connectedAt: 1 });
    expect(again.secretValues()).toEqual([PASSWORD]);
  });

  it("marks a problem only while the failed password is still the saved one, and forgets it on remove", () => {
    const store = new ICloudCalendarStore(dataDir());
    store.put({ appleId: "someone@example.com", password: PASSWORD, connectedAt: 1 });
    store.markProblem("an-older-password", "Refused.");
    expect(store.get()?.problem).toBeUndefined();
    store.markProblem(PASSWORD, "Refused.");
    expect(store.get()?.problem).toBe("Refused.");
    store.markProblem(PASSWORD, undefined);
    expect(store.get()?.problem).toBeUndefined();
    expect(store.remove()).toBe(true);
    expect(store.get()).toBeNull();
    expect(store.remove()).toBe(false);
  });

  it("starts signed out when the saved file can't be opened", () => {
    const dir = dataDir();
    new ICloudCalendarStore(dir).put({ appleId: "someone@example.com", password: PASSWORD, connectedAt: 1 });
    rmSync(join(dir, ICLOUD_CALENDAR_KEY_FILE));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(new ICloudCalendarStore(dir).get()).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).not.toContain(PASSWORD);
    } finally {
      warn.mockRestore();
    }
  });
});
