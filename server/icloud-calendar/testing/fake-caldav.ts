// A CalDAV server on this computer that answers as iCloud does, for the connector's tests.
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { publicFetch } from "../../host/routine-script-fetch.ts";
import type { CalDavDeps } from "../caldav.ts";
import { encodeXml } from "../xml.ts";

export const LOGIN = { appleId: "someone@example.com", password: "abcd-efgh-ijkl-mnop" };
export const AUTH = `Basic ${Buffer.from(`${LOGIN.appleId}:${LOGIN.password}`).toString("base64")}`;

export interface Seen {
  method: string;
  path: string;
  depth?: string;
  authorization?: string;
  /** Every header, by its lower-case name. */
  headers: Record<string, string | undefined>;
  body: string;
}

export type Answer = { status: number; body: string; location?: string };

/** A CalDAV server on this computer: `answer` picks the reply to each request, and every request is kept in `seen`. */
export async function fakeServer(answer: (seen: Seen) => Answer): Promise<{ server: Server; origin: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer(async (request: IncomingMessage, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const headers = Object.fromEntries(Object.entries(request.headers).map(([name, value]) => [name, Array.isArray(value) ? value.join(", ") : value]));
    const one: Seen = { method: request.method ?? "", path: request.url ?? "", depth: request.headers.depth as string | undefined, authorization: request.headers.authorization, headers, body };
    seen.push(one);
    const reply = answer(one);
    response.writeHead(reply.status, { "content-type": "application/xml", ...(reply.location ? { location: reply.location } : {}) }).end(reply.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

export const close = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));

export const multistatus = (...responses: string[]) => ({ status: 207, body: `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">${responses.join("")}</d:multistatus>` });
export const found = (href: string, props: string) => `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat><d:propstat><d:prop><d:missing/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>`;

/** iCloud's answers: the principal at /, the calendar home on `homeOrigin`, two event calendars, a reminders list, the inbox. */
export function icloud(homeOrigin: () => string, events = ""): (seen: Seen) => Answer {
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

/** iCloud whose Home calendar keeps what is PUT to it, each event's text and version by its path, as iCloud does: a PUT
 * with `If-None-Match: *` only adds, one with `If-Match` only replaces that version, and a REPORT finds an event by UID. */
export function storing(homeOrigin: () => string, stored = new Map<string, { etag: string; text: string }>()) {
  const base = icloud(homeOrigin);
  let version = 0;
  const answer = (seen: Seen): Answer => {
    if (seen.authorization !== AUTH) return base(seen);
    if (seen.method === "PUT" && seen.path.startsWith("/1234/calendars/home/")) {
      const had = stored.get(seen.path);
      if ((seen.headers["if-none-match"] === "*" && had) || (seen.headers["if-match"] !== undefined && seen.headers["if-match"] !== had?.etag)) return { status: 412, body: "" };
      stored.set(seen.path, { etag: `"${++version}"`, text: seen.body });
      return { status: had ? 204 : 201, body: "" };
    }
    if (seen.method === "REPORT" && seen.path === "/1234/calendars/home/") {
      const uid = /<c:text-match[^>]*>([^<]*)<\/c:text-match>/u.exec(seen.body)?.[1];
      const matching = [...stored].filter(([, one]) => uid === undefined || one.text.includes(`\r\nUID:${uid}\r\n`));
      return multistatus(...matching.map(([path, one]) => found(path, `<d:getetag>${one.etag}</d:getetag><cal:calendar-data>${encodeXml(one.text)}</cal:calendar-data>`)));
    }
    return base(seen);
  };
  return { answer, stored };
}

/** The client as the server makes it, reaching this computer's test server over plain http. */
export const local = (origin: string): CalDavDeps => ({ origin, trusted: (url) => url.hostname === "127.0.0.1", send: (request, redirects) => publicFetch(request, { allowed: () => true, ...redirects }) });
