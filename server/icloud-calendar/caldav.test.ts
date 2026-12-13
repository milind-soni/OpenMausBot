import { describe, expect, it } from "vitest";

import { CalDavError, createCalDavClient, isICloudAddress } from "./caldav.ts";
import { close, fakeServer, found, icloud, LOGIN, local, multistatus } from "./testing/fake-caldav.ts";

describe("CalDAV client", () => {
  it("finds the account's event calendars through its principal and calendar home", async () => {
    const { server, origin, seen } = await fakeServer(icloud(() => origin));
    try {
      const client = createCalDavClient(LOGIN, local(origin));
      const home = await client.homeOf();
      const calendars = await client.listCalendars(home);
      expect(home.href).toBe(`${origin}/1234/calendars/`);
      expect(calendars).toEqual([
        { id: "/1234/calendars/home/", name: "Home", color: "#1BADF8FF" },
        { id: "/1234/calendars/work/", name: "Work & side" },
      ]);
      expect(seen.map((one) => [one.method, one.path, one.depth])).toEqual([
        ["PROPFIND", "/", "0"],
        ["PROPFIND", "/1234/principal/", "0"],
        ["PROPFIND", "/1234/calendars/", "1"],
      ]);
    } finally {
      await close(server);
    }
  });

  it("asks for the events in the range, in UTC, and reads each one", async () => {
    const event = ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:a", "SUMMARY:Dentist", "DTSTART:20261215T100000Z", "DTEND:20261215T103000Z", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
    const { server, origin, seen } = await fakeServer(icloud(() => origin, found("/1234/calendars/home/a.ics", `<d:getetag>"1"</d:getetag><cal:calendar-data>${event}</cal:calendar-data>`)));
    try {
      const client = createCalDavClient(LOGIN, local(origin));
      const home = await client.homeOf();
      const events = await client.listEvents(home, "/1234/calendars/home/", new Date("2026-12-14T00:00:00+05:30"), new Date("2026-12-21T00:00:00Z"));
      expect(events).toEqual([{ uid: "a", title: "Dentist", start: { dateTime: "2026-12-15T10:00:00Z" }, end: { dateTime: "2026-12-15T10:30:00Z" } }]);
      const report = seen.at(-1)!;
      expect([report.method, report.depth]).toEqual(["REPORT", "1"]);
      expect(report.body).toContain('<c:time-range start="20261213T183000Z" end="20261221T000000Z"/>');
      expect(report.body).toContain('<c:calendar-data><c:limit-recurrence-set start="20261213T183000Z" end="20261221T000000Z"/></c:calendar-data>');
    } finally {
      await close(server);
    }
  });

  it("says the sign-in was refused when iCloud answers 401", async () => {
    const { server, origin } = await fakeServer(icloud(() => origin));
    try {
      const refused = await createCalDavClient({ ...LOGIN, password: "wrong" }, local(origin)).homeOf().catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(CalDavError);
      expect((refused as CalDavError).code).toBe("signin");
    } finally {
      await close(server);
    }
  });

  it("never sends the Apple ID to a calendar home that isn't iCloud", async () => {
    const elsewhere = await fakeServer(() => multistatus());
    const { server, origin } = await fakeServer(icloud(() => elsewhere.origin.replace("127.0.0.1", "localhost")));
    try {
      const client = createCalDavClient(LOGIN, local(origin));
      const refused = await client.homeOf().then((home) => client.listCalendars(home)).catch((error: unknown) => error);
      expect((refused as CalDavError).code).toBe("server");
      expect((refused as Error).message).toContain("isn't iCloud");
      expect(elsewhere.seen).toEqual([]);
    } finally {
      await close(server);
      await close(elsewhere.server);
    }
  });

  it("doesn't follow a redirect away from iCloud", async () => {
    const elsewhere = await fakeServer(() => multistatus());
    const { server, origin } = await fakeServer(() => ({ status: 307, body: "", location: `${elsewhere.origin.replace("127.0.0.1", "localhost")}/` }));
    try {
      const refused = await createCalDavClient(LOGIN, local(origin)).homeOf().catch((error: unknown) => error);
      expect((refused as CalDavError).code).toBe("unreachable");
      expect((refused as Error).message).toContain("isn't iCloud");
      expect(elsewhere.seen).toEqual([]);
    } finally {
      await close(server);
      await close(elsewhere.server);
    }
  });

  it("treats an answer with no list of results as a failure, not as no calendars", async () => {
    const { server, origin } = await fakeServer(() => ({ status: 207, body: "<html>maintenance</html>" }));
    try {
      const failed = await createCalDavClient(LOGIN, local(origin)).homeOf().catch((error: unknown) => error);
      expect((failed as CalDavError).code).toBe("server");
    } finally {
      await close(server);
    }
  });

  it("refuses a calendar id outside the account's calendar home without asking the server", async () => {
    const { server, origin, seen } = await fakeServer(icloud(() => origin));
    try {
      const client = createCalDavClient(LOGIN, local(origin));
      const home = await client.homeOf();
      const asked = seen.length;
      for (const id of ["/9999/calendars/home/", "https://example.com/1234/calendars/home/", "../../9999/"]) {
        await expect(client.listEvents(home, id, new Date(0), new Date(1))).rejects.toThrow("isn't one of this account's calendars");
      }
      expect(seen.length).toBe(asked);
    } finally {
      await close(server);
    }
  });

  it("stops when the turn is cancelled", async () => {
    const { server, origin } = await fakeServer(icloud(() => origin));
    try {
      const stop = new AbortController();
      stop.abort();
      await expect(createCalDavClient(LOGIN, local(origin)).homeOf(stop.signal)).rejects.not.toBeInstanceOf(CalDavError);
    } finally {
      await close(server);
    }
  });
});

describe("isICloudAddress", () => {
  it("trusts https on icloud.com only", () => {
    expect(isICloudAddress(new URL("https://caldav.icloud.com/"))).toBe(true);
    expect(isICloudAddress(new URL("https://p68-caldav.icloud.com:443/1234/calendars/"))).toBe(true);
    expect(isICloudAddress(new URL("http://caldav.icloud.com/"))).toBe(false);
    expect(isICloudAddress(new URL("https://evil-icloud.com/"))).toBe(false);
    expect(isICloudAddress(new URL("https://caldav.icloud.com.example.net/"))).toBe(false);
  });
});
