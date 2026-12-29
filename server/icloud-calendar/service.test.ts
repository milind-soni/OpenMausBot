import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createICloudCalendarService } from "./service.ts";
import { close, fakeServer, icloud, LOGIN, local } from "./testing/fake-caldav.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const dataDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "icloud-calendar-service-"));
  dirs.push(dir);
  return dir;
};

describe("iCloud Calendar service", () => {
  it("connects only after iCloud lists the calendars, then reads them without finding the home again", async () => {
    const { server, origin, seen } = await fakeServer(icloud(() => origin));
    try {
      const service = createICloudCalendarService({ dataDir: dataDir(), caldav: local(origin), now: () => Date.UTC(2026, 11, 14) });
      expect(service.status()).toEqual({ state: "signed-out" });
      const answer = await service.connect({ appleId: ` ${LOGIN.appleId} `, password: `${LOGIN.password}\n` });
      expect(answer).toEqual({ ok: true, account: { appleId: LOGIN.appleId, connectedAt: "2026-12-14T00:00:00.000Z" }, calendars: ["Home", "Work & side"] });
      expect(service.mounted()).toBe(true);
      const before = seen.length;
      expect((await service.calendars()).map((calendar) => calendar.id)).toEqual(["/1234/calendars/home/", "/1234/calendars/work/"]);
      expect(seen.slice(before).map((one) => one.method)).toEqual(["PROPFIND"]);
      expect(service.scrub(`token ${LOGIN.password} here`)).not.toContain(LOGIN.password);
    } finally {
      await close(server);
    }
  });

  it("saves nothing from a connect that was still checking when the calendar was disconnected", async () => {
    const { server, origin } = await fakeServer(icloud(() => origin));
    try {
      const service = createICloudCalendarService({ dataDir: dataDir(), caldav: local(origin) });
      const pending = service.connect(LOGIN);
      expect(service.disconnect()).toEqual({ state: "signed-out" });
      expect((await pending).ok).toBe(false);
      expect(service.status()).toEqual({ state: "signed-out" });
    } finally {
      await close(server);
    }
  });

  it("saves nothing when iCloud refuses the password, and says an app-specific password is needed", async () => {
    const { server, origin } = await fakeServer(icloud(() => origin));
    try {
      const service = createICloudCalendarService({ dataDir: dataDir(), caldav: local(origin) });
      const answer = await service.connect({ appleId: LOGIN.appleId, password: "my-real-apple-password" });
      expect(answer.ok).toBe(false);
      expect(answer.ok ? "" : answer.error).toContain("app-specific password");
      expect(service.status()).toEqual({ state: "signed-out" });
      expect(await service.connect({ appleId: "not an apple id", password: "x" })).toMatchObject({ ok: false });
    } finally {
      await close(server);
    }
  });

  it("marks the account when the saved password stops working, and clears it once it works again", async () => {
    let refuse = false;
    const answers = icloud(() => origin);
    const { server, origin } = await fakeServer((one) => (refuse ? { status: 401, body: "" } : answers(one)));
    try {
      const service = createICloudCalendarService({ dataDir: dataDir(), caldav: local(origin) });
      await service.connect(LOGIN);
      refuse = true;
      await expect(service.calendars()).rejects.toThrow("app-specific password");
      const marked = service.status();
      expect(marked.state === "connected" && marked.account?.problem).toContain("stopped accepting");
      refuse = false;
      await service.calendars();
      expect(service.status()).toMatchObject({ state: "connected", account: { appleId: LOGIN.appleId } });
      expect(service.status().account?.problem).toBeUndefined();
    } finally {
      await close(server);
    }
  });

  it("is unavailable where it can't be used, and reads nothing before it is connected", async () => {
    const off = createICloudCalendarService({ dataDir: dataDir(), refusal: "Not on a Team Cloud." });
    expect(off.status()).toEqual({ state: "unavailable", reason: "Not on a Team Cloud." });
    expect(await off.connect(LOGIN)).toEqual({ ok: false, error: "Not on a Team Cloud." });
    const signedOut = createICloudCalendarService({ dataDir: dataDir() });
    await expect(signedOut.calendars()).rejects.toThrow("isn't connected");
  });
});
