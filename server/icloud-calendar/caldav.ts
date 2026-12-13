// Talks CalDAV (RFC 4791) to iCloud: finds the account's calendars (its principal, then its calendar home, then the
// calendars there) and reads the events in a time range. The Apple ID and app-specific password go only to https
// addresses on icloud.com; every request reaches public addresses only (publicFetch).
import { publicFetch } from "../host/routine-script-fetch.ts";
import { type ICalEvent, parseEvents } from "./ical.ts";
import { childNamed, childrenNamed, parseXml, type XmlNode } from "./xml.ts";

export const ICLOUD_CALDAV_ORIGIN = "https://caldav.icloud.com";
const REQUEST_MS = 30_000;
const ANSWER_BYTES = 8 * 1024 * 1024;

/** `unavailable`: there is no sign-in to use, so nothing was asked of iCloud. */
export type CalDavErrorCode = "signin" | "unreachable" | "server" | "unavailable";

export class CalDavError extends Error {
  readonly code: CalDavErrorCode;

  constructor(code: CalDavErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface CalDavLogin {
  appleId: string;
  password: string;
}

export interface CalDavRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
}

export interface CalDavDeps {
  /** Where discovery starts. */
  origin?: string;
  /** Which addresses may get the Apple ID and password. */
  trusted?: (url: URL) => boolean;
  send?: (request: CalDavRequest, redirects: { redirectRefusal(next: URL): string | null }) => Promise<{ status: number; body: string }>;
}

export interface ICloudCalendar {
  /** The calendar's path on the account's calendar server, which list_events takes. */
  id: string;
  name: string;
  color?: string;
  description?: string;
}

export const isICloudAddress = (url: URL) => url.protocol === "https:" && (url.hostname === "icloud.com" || url.hostname.endsWith(".icloud.com"));

const DAV = 'xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"';
const propfind = (props: string) => `<?xml version="1.0" encoding="utf-8"?><d:propfind ${DAV} xmlns:a="http://apple.com/ns/ical/"><d:prop>${props}</d:prop></d:propfind>`;

/** A time as CalDAV's time-range takes it: UTC, to the second. */
const utc = (time: Date) => time.toISOString().replace(/[-:]/gu, "").replace(/\.\d{3}/u, "");

/** Each `response` in a 207 multistatus: its href and the properties it found (a 200 propstat). */
function multistatus(body: string): { href: string; props: XmlNode }[] {
  let root: XmlNode;
  try {
    root = parseXml(body);
  } catch {
    throw new CalDavError("server", "The iCloud calendar server sent an answer that isn't readable XML.");
  }
  const status = childNamed(root, "multistatus");
  if (!status) throw new CalDavError("server", "The iCloud calendar server's answer has no list of results.");
  return childrenNamed(status, "response").flatMap((response) => {
    const href = childNamed(response, "href")?.text.trim();
    const found = childrenNamed(response, "propstat").find((propstat) => / 200 /u.test(`${childNamed(propstat, "status")?.text ?? ""} `));
    const props = childNamed(found, "prop");
    return href && props ? [{ href, props }] : [];
  });
}

const hrefIn = (props: XmlNode, name: string) => childNamed(childNamed(props, name), "href")?.text.trim();
const textIn = (props: XmlNode, name: string) => childNamed(props, name)?.text.trim() || undefined;

export function createCalDavClient(login: CalDavLogin, deps: CalDavDeps = {}) {
  const trusted = deps.trusted ?? isICloudAddress;
  const notICloud = (url: URL) => `The iCloud calendar server pointed to ${url.origin}, which isn't iCloud, so the Apple ID wasn't sent there.`;
  const send = deps.send ?? ((request: CalDavRequest, redirects: { redirectRefusal(next: URL): string | null }) => publicFetch(request, { maxBytes: ANSWER_BYTES, ...redirects }));
  const redirects = { redirectRefusal: (next: URL) => (trusted(next) ? null : notICloud(next)) };
  const authorization = `Basic ${Buffer.from(`${login.appleId}:${login.password}`).toString("base64")}`;

  async function call(url: URL, method: string, depth: "0" | "1", body: string, signal: AbortSignal | undefined): Promise<{ href: string; props: XmlNode }[]> {
    if (!trusted(url)) throw new CalDavError("server", notICloud(url));
    const timeout = AbortSignal.timeout(REQUEST_MS);
    let answer: { status: number; body: string };
    try {
      answer = await send({
        url: url.href,
        method,
        headers: { authorization, depth, "content-type": 'application/xml; charset="utf-8"' },
        body,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      }, redirects);
    } catch (error) {
      if (signal?.aborted) throw error;
      const reason = timeout.aborted ? "it didn't answer in 30 seconds" : error instanceof Error ? error.message : String(error);
      throw new CalDavError("unreachable", `Couldn't reach the iCloud calendar server: ${reason}`);
    }
    if (answer.status === 401 || answer.status === 403) throw new CalDavError("signin", "iCloud didn't accept the Apple ID and app-specific password. Make a new app-specific password and connect again.");
    if (answer.status !== 207) throw new CalDavError("server", `The iCloud calendar server answered ${answer.status} to ${method}.`);
    return multistatus(answer.body);
  }

  async function homeOf(signal?: AbortSignal): Promise<URL> {
    const start = new URL("/", deps.origin ?? ICLOUD_CALDAV_ORIGIN);
    const [me] = await call(start, "PROPFIND", "0", propfind("<d:current-user-principal/>"), signal);
    const principal = me && hrefIn(me.props, "current-user-principal");
    if (!principal) throw new CalDavError("server", "The iCloud calendar server didn't say which account this is.");
    const principalUrl = new URL(principal, start);
    const [home] = await call(principalUrl, "PROPFIND", "0", propfind("<c:calendar-home-set/>"), signal);
    const homeHref = home && hrefIn(home.props, "calendar-home-set");
    if (!homeHref) throw new CalDavError("server", "The iCloud calendar server didn't say where this account's calendars are.");
    return new URL(homeHref, principalUrl);
  }

  /** The event calendars in the account's calendar home. */
  async function listCalendars(home: URL, signal?: AbortSignal): Promise<ICloudCalendar[]> {
    const props = "<d:displayname/><d:resourcetype/><c:supported-calendar-component-set/><c:calendar-description/><a:calendar-color/>";
    const found = await call(home, "PROPFIND", "1", propfind(props), signal);
    return found.flatMap(({ href, props: found }): ICloudCalendar[] => {
      if (!childNamed(childNamed(found, "resourcetype"), "calendar")) return [];
      const kinds = childrenNamed(childNamed(found, "supported-calendar-component-set"), "comp").map((comp) => comp.attributes.name?.toUpperCase());
      if (kinds.length && !kinds.includes("VEVENT")) return [];
      const path = new URL(href, home).pathname;
      const calendar: ICloudCalendar = { id: path, name: textIn(found, "displayname") ?? path };
      const color = textIn(found, "calendar-color");
      const description = textIn(found, "calendar-description");
      if (color) calendar.color = color;
      if (description) calendar.description = description;
      return [calendar];
    });
  }

  /** The events in one calendar that happen at least partly between `from` and `to`. A repeating event comes once, with its
   * rule, when any of its repeats falls in the range. */
  async function listEvents(home: URL, calendarId: string, from: Date, to: Date, signal?: AbortSignal): Promise<ICalEvent[]> {
    const calendar = new URL(calendarId, home);
    if (calendar.origin !== home.origin || !calendar.pathname.startsWith(home.pathname)) throw new CalDavError("server", `${calendarId} isn't one of this account's calendars. Use the id list_calendars gives.`);
    const query = `<?xml version="1.0" encoding="utf-8"?><c:calendar-query ${DAV}><d:prop><d:getetag/><c:calendar-data><c:limit-recurrence-set start="${utc(from)}" end="${utc(to)}"/></c:calendar-data></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${utc(from)}" end="${utc(to)}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
    const found = await call(calendar, "REPORT", "1", query, signal);
    return found.flatMap(({ props }) => parseEvents(childNamed(props, "calendar-data")?.text ?? ""));
  }

  return { homeOf, listCalendars, listEvents };
}

export type CalDavClient = ReturnType<typeof createCalDavClient>;
