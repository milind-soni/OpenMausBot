import { createServer, request as httpRequest } from "node:http";

import { describe, expect, it } from "vitest";

import { CalDavError, createCalDavClient, isICloudAddress } from "./caldav.ts";
import { type Answer, close, fakeServer, found, icloud, LOGIN, local, multistatus, storing } from "./testing/fake-caldav.ts";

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

describe("CalDAV proxy transport", () => {
  it.each(["discovery", "write"])("discards an unfinished proxy redirect during %s", async (operation) => {
    const target = await fakeServer(icloud(() => target.origin));
    const methods: string[] = [];
    const proxy = createServer((request, response) => {
      methods.push(request.method ?? "");
      if (methods.length === 1) {
        response.writeHead(307, { location: `${target.origin}/` });
        response.write("redirecting");
        return;
      }
      const forwarded = httpRequest(request.url ?? "", { method: request.method, headers: request.headers }, (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(response);
      });
      request.pipe(forwarded);
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    try {
      const client = createCalDavClient(LOGIN, {
        origin: target.origin,
        trusted: (url) => url.hostname === "127.0.0.1",
        proxy: `http://127.0.0.1:${(proxy.address() as import("node:net").AddressInfo).port}`,
      });
      const signal = AbortSignal.timeout(1_000);
      if (operation === "discovery") {
        await expect(client.homeOf(signal)).resolves.toMatchObject({ pathname: "/1234/calendars/" });
        expect(methods).toEqual(["PROPFIND", "PROPFIND", "PROPFIND"]);
      } else {
        const home = new URL("/1234/calendars/", target.origin);
        const event = { title: "Lunch", start: { date: "2026-12-15" }, end: { date: "2026-12-16" } };
        await expect(client.createEvent(home, "/1234/calendars/home/", event, new Date(0), signal)).rejects.toThrow("may or may not have been saved");
        expect(methods).toEqual(["PUT"]);
      }
      expect(signal.aborted).toBe(false);
    } finally {
      proxy.closeAllConnections();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
      await close(target.server);
    }
  });
  it("uses the configured proxy for discovery without changing the iCloud request", async () => {
    const target = await fakeServer(icloud(() => target.origin));
    let proxyRequests = 0;
    const proxy = createServer((request, response) => {
      proxyRequests += 1;
      const destination = new URL(request.url ?? "");
      const forwarded = httpRequest(destination, { method: request.method, headers: request.headers }, (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(response);
      });
      request.pipe(forwarded);
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    try {
      const client = createCalDavClient(LOGIN, {
        origin: target.origin,
        trusted: (url) => url.hostname === "127.0.0.1",
        proxy: `http://127.0.0.1:${(proxy.address() as import("node:net").AddressInfo).port}`,
      });
      const home = await client.homeOf();
      expect(home.pathname).toBe("/1234/calendars/");
      expect(proxyRequests).toBe(2);
      expect(target.seen.map((one) => one.method)).toEqual(["PROPFIND", "PROPFIND"]);
    } finally {
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
      await close(target.server);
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

describe("CalDAV writes", () => {
  const NOW = new Date("2026-12-14T03:00:00Z");

  it("adds an event only as new, under its own uid, as text/calendar", async () => {
    const fake = storing(() => origin);
    const { server, origin, seen } = await fakeServer(fake.answer);
    try {
      const client = createCalDavClient(LOGIN, local(origin));
      const home = await client.homeOf();
      const event = await client.createEvent(home, "/1234/calendars/home/", { title: "Lunch", start: { instant: new Date("2026-12-15T07:00:00Z") }, end: { instant: new Date("2026-12-15T08:00:00Z") } }, NOW);
      expect(event).toMatchObject({ title: "Lunch", start: { dateTime: "2026-12-15T07:00:00Z" } });
      const put = seen.at(-1)!;
      expect([put.method, put.path, put.headers["if-none-match"], put.headers["content-type"]]).toEqual(["PUT", `/1234/calendars/home/${event.uid}.ics`, "*", "text/calendar; charset=utf-8"]);
      expect(event.uid).toMatch(/^[0-9A-F-]{36}$/u);
      for (const id of ["/1234/calendars/", "/1234/calendars/home/x/"]) await expect(client.createEvent(home, id, { title: "x", start: { date: "2026-12-15" }, end: { date: "2026-12-16" } }, NOW)).rejects.toThrow("isn't one of this account's calendars");
      await expect(client.createEvent(home, "/elsewhere/", { title: "x", start: { date: "2026-12-15" }, end: { date: "2026-12-16" } }, NOW)).rejects.toThrow("isn't one of this account's calendars");
    } finally {
      await close(server);
    }
  });

  it("tells a calendar that can't be written from a refused password, and says a timed-out add may be saved", async () => {
    const fake = storing(() => origin);
    let put: (() => Answer) | undefined;
    const { server, origin } = await fakeServer((request) => (request.method === "PUT" && put ? put() : request.path === "/moved" ? { status: 200, body: "" } : fake.answer(request)));
    try {
      const client = createCalDavClient(LOGIN, local(origin));
      const home = await client.homeOf();
      const add = () => client.createEvent(home, "/1234/calendars/home/", { title: "x", start: { date: "2026-12-15" }, end: { date: "2026-12-16" } }, NOW);
      put = () => ({ status: 403, body: "" });
      await expect(add()).rejects.toMatchObject({ code: "server", message: expect.stringContaining("read-only") });
      put = () => ({ status: 412, body: "" });
      await expect(add()).rejects.toMatchObject({ code: "changed", message: expect.stringContaining("already in the calendar") });
      put = () => ({ status: 303, body: "", location: `${origin}/moved` });
      await expect(add()).rejects.toMatchObject({ code: "server", message: expect.stringContaining("may or may not have been saved") });
      const offline = createCalDavClient(LOGIN, { ...local(origin), send: async (request, redirects) => (request.method === "PUT" ? Promise.reject(new Error("socket hang up")) : local(origin).send!(request, redirects)) });
      const offlineHome = await offline.homeOf();
      await expect(offline.createEvent(offlineHome, "/1234/calendars/home/", { title: "x", start: { date: "2026-12-15" }, end: { date: "2026-12-16" } }, NOW)).rejects.toMatchObject({ code: "unreachable", message: expect.stringContaining("may have been saved") });
    } finally {
      await close(server);
    }
  });

  it("reads the complete series by resource when iCloud rejects the UID filter", async () => {
    const path = "/1234/calendars/home/series.ics";
    const exception = ["BEGIN:VEVENT", "UID:series", "RECURRENCE-ID;VALUE=DATE:20270201", "DTSTART;VALUE=DATE:20270202", "SUMMARY:Moved", "END:VEVENT"].join("\r\n");
    const text = ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:series", "DTSTART;VALUE=DATE:20270101", "RRULE:FREQ=MONTHLY", "SUMMARY:Old", "END:VEVENT", exception, "END:VCALENDAR", ""].join("\r\n");
    const fake = storing(() => origin);
    fake.stored.set(path, { etag: '"7"', text });
    const { server, origin, seen } = await fakeServer((request) => {
      if (request.method === "REPORT" && request.body.includes("calendar-query")) return { status: 412, body: "" };
      return fake.answer(request);
    });
    try {
      const client = createCalDavClient(LOGIN, local(origin));
      const home = await client.homeOf();
      const rename = (uid: string) => client.updateEvent(home, "/1234/calendars/home/", uid, { title: "New" }, NOW);
      await expect(rename("series")).resolves.toMatchObject({ title: "New" });
      const [read, save] = seen.slice(-2);
      expect(read!.body).toContain("<c:calendar-multiget");
      expect(read!.body).toContain("<d:href>/1234/calendars/home/series.ics</d:href>");
      expect([save!.method, save!.path, save!.headers["if-match"]]).toEqual(["PUT", path, '"7"']);
      expect(save!.body).toContain(exception);
      expect(save!.body).toContain("RRULE:FREQ=MONTHLY");

      fake.stored.set(path, { etag: "*", text });
      await expect(rename("series")).rejects.toMatchObject({ code: "server" });
      fake.stored.delete(path);
      fake.stored.set("/1234/calendars/home/other.ics", { etag: '"8"', text });
      await expect(rename("series")).rejects.toMatchObject({ code: "server" });
      fake.stored.set(path, { etag: '"8"', text: text.replaceAll("UID:series", "UID:other") });
      await expect(rename("series")).rejects.toMatchObject({ code: "server" });
      await expect(rename("../other")).rejects.toMatchObject({ code: "server" });
      expect(seen.at(-1)!.body).toContain("calendar-query");
      expect(seen.filter((request) => request.method === "PUT")).toHaveLength(1);
    } finally {
      await close(server);
    }
  });

  it("changes an event over the version it read, and says so when it changed in between", async () => {
    const fake = storing(() => origin);
    let beforePut: ((path: string) => void) | undefined;
    const { server, origin, seen } = await fakeServer((request) => {
      if (request.method === "PUT") beforePut?.(request.path);
      return fake.answer(request);
    });
    try {
      const client = createCalDavClient(LOGIN, local(origin));
      const home = await client.homeOf();
      const { uid } = await client.createEvent(home, "/1234/calendars/home/", { title: "Lunch", start: { date: "2026-12-15" }, end: { date: "2026-12-16" } }, NOW);
      const changed = await client.updateEvent(home, "/1234/calendars/home/", uid, { title: "Team lunch" }, NOW);
      expect(changed).toMatchObject({ uid, title: "Team lunch", start: { date: "2026-12-15" } });
      const [find, put] = seen.slice(-2);
      expect(find!.body).toContain(`<c:prop-filter name="UID"><c:text-match collation="i;octet">${uid}</c:text-match></c:prop-filter>`);
      expect([put!.method, put!.headers["if-match"]]).toEqual(["PUT", '"1"']);

      // Someone else saves the event between the read and the write.
      beforePut = (path) => fake.stored.set(path, { ...fake.stored.get(path)!, etag: '"99"' });
      await expect(client.updateEvent(home, "/1234/calendars/home/", uid, { title: "Again" }, NOW)).rejects.toMatchObject({ code: "changed" });
      beforePut = undefined;
      await expect(client.updateEvent(home, "/1234/calendars/home/", "NOPE", { title: "x" }, NOW)).rejects.toMatchObject({ code: "changed", message: expect.stringContaining("no event with uid NOPE") });
    } finally {
      await close(server);
    }
  });
});
