import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";

import { publicFetch } from "../host/routine-script-fetch.ts";
import { CalDavError, createCalDavClient, isICloudAddress, type CalDavDeps } from "./caldav.ts";

const LOGIN = { appleId: "someone@example.com", password: "abcd-efgh-ijkl-mnop" };
const AUTH = `Basic ${Buffer.from(`${LOGIN.appleId}:${LOGIN.password}`).toString("base64")}`;

interface Seen {
  method: string;
  path: string;
  depth?: string;
  authorization?: string;
  body: string;
}

type Answer = { status: number; body: string };

/** A CalDAV server on this computer: `answer` picks the reply to each request, and every request is kept in `seen`. */
async function fakeServer(answer: (seen: Seen) => Answer): Promise<{ server: Server; origin: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer(async (request: IncomingMessage, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const one: Seen = { method: request.method ?? "", path: request.url ?? "", depth: request.headers.depth as string | undefined, authorization: request.headers.authorization, body };
    seen.push(one);
    const reply = answer(one);
    response.writeHead(reply.status, { "content-type": "application/xml" }).end(reply.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

const close = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

const multistatus = (...responses: string[]) => ({ status: 207, body: `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">${responses.join("")}</d:multistatus>` });
const found = (href: string, props: string) => `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat><d:propstat><d:prop><d:missing/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>`;

/** iCloud's answers: the principal at /, the calendar home on `homeOrigin`, two event calendars, a reminders list, the inbox. */
function icloud(homeOrigin: () => string, events = ""): (seen: Seen) => Answer {
  return (seen) => {
    if (seen.authorization !== AUTH) return { status: 401, body: "" };
    if (seen.method === "PROPFIND" && seen.path === "/") return multistatus(found("/", "<d:current-user-principal><d:href>/1234/principal/</d:href></d:current-user-principal>"));
    if (seen.method === "PROPFIND" && seen.path === "/1234/principal/") return multistatus(found("/1234/principal/", `<cal:calendar-home-set><d:href>${homeOrigin()}/1234/calendars/</d:href></cal:calendar-home-set>`));
    if (seen.method === "PROPFIND" && seen.path === "/1234/calendars/")
      return multistatus(
        found("/1234/calendars/", "<d:resourcetype><d:collection/></d:resourcetype>"),
        found("/1234/calendars/home/", '<d:displayname>Home</d:displayname><d:resourcetype><d:collection/><cal:calendar/></d:resourcetype><cal:supported-calendar-component-set><cal:comp name="VEVENT"/></cal:supported-calendar-component-set><x:calendar-color xmlns:x="http://apple.com/ns/ical/">#1BADF8FF</x:calendar-color>'),
        found("/1234/calendars/work/", "<d:displayname>Work &amp; side</d:displayname><d:resourcetype><d:collection/><cal:calendar/></d:resourcetype>"),
        found("/1234/calendars/tasks/", '<d:displayname>Reminders</d:displayname><d:resourcetype><d:collection/><cal:calendar/></d:resourcetype><cal:supported-calendar-component-set><cal:comp name="VTODO"/></cal:supported-calendar-component-set>'),
        found("/1234/calendars/inbox/", "<d:resourcetype><d:collection/><cal:schedule-inbox/></d:resourcetype>"),
      );
    if (seen.method === "REPORT" && seen.path === "/1234/calendars/home/") return multistatus(events);
    return { status: 404, body: "" };
  };
}

/** The client as the server makes it, reaching this computer's test server over plain http. */
const local = (origin: string): CalDavDeps => ({ origin, trusted: (url) => url.hostname === "127.0.0.1", send: (request) => publicFetch(request, { allowed: () => true }) });

describe("CalDAV client", () => {
  it("finds the account's event calendars through its principal and calendar home", async () => {
    const { server, origin, seen } = await fakeServer(icloud(() => origin));
    try {
      const { home, calendars } = await createCalDavClient(LOGIN, local(origin)).listCalendars();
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
    } finally {
      await close(server);
    }
  });

  it("says the sign-in was refused when iCloud answers 401", async () => {
    const { server, origin } = await fakeServer(icloud(() => origin));
    try {
      const refused = await createCalDavClient({ ...LOGIN, password: "wrong" }, local(origin)).listCalendars().catch((error: unknown) => error);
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
      const refused = await createCalDavClient(LOGIN, local(origin)).listCalendars().catch((error: unknown) => error);
      expect((refused as CalDavError).code).toBe("server");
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
      const failed = await createCalDavClient(LOGIN, local(origin)).listCalendars().catch((error: unknown) => error);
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
      await expect(createCalDavClient(LOGIN, local(origin)).listCalendars(stop.signal)).rejects.not.toBeInstanceOf(CalDavError);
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
