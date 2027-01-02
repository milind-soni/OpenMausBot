// Talks CalDAV (RFC 4791) to iCloud: finds the account's calendars (its principal, then its calendar home, then the
// calendars there), reads the events in a time range, and adds or changes an event. The Apple ID and app-specific password go only to https
// addresses on icloud.com; every request reaches public addresses only (publicFetch).
import { randomUUID } from "node:crypto";
import { publicFetch } from "../host/routine-script-fetch.ts";
import { editEvent, type ICalChanges, type ICalEvent, type ICalNewEvent, parseEvents, utcStamp, writeEvent } from "./ical.ts";
import { childNamed, childrenNamed, encodeXml, parseXml, type XmlNode } from "./xml.ts";

export const ICLOUD_CALDAV_ORIGIN = "https://caldav.icloud.com";
const REQUEST_MS = 30_000;
const ANSWER_BYTES = 8 * 1024 * 1024;

/** `unavailable`: there is no sign-in to use, so nothing was asked of iCloud. `changed`: the event can't be written as
 * asked (it was changed or removed elsewhere, or it repeats), so nothing was written. */
export type CalDavErrorCode = "signin" | "unreachable" | "server" | "unavailable" | "changed";

export class CalDavError extends Error {
  readonly code: CalDavErrorCode;
  readonly status?: number;

  constructor(code: CalDavErrorCode, message: string, status?: number) {
    super(message);
    this.code = code;
    this.status = status;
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
  /** An opt-in HTTP(S) proxy for iCloud only. When omitted, HTTPS_PROXY is used for the real iCloud origin. */
  proxy?: string;
}

export interface ICloudCalendar {
  /** The calendar's path on the account's calendar server, which list_events takes. */
  id: string;
  name: string;
  color?: string;
  description?: string;
}

export const isICloudAddress = (url: URL) => url.protocol === "https:" && (url.hostname === "icloud.com" || url.hostname.endsWith(".icloud.com"));

const proxyHeaders = (headers: Record<string, string>, names: readonly string[]) =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => !names.includes(name.toLowerCase())));

/** Sends only this connector's request through an explicit proxy. `publicFetch` deliberately remains unchanged for
 * routine scripts: the proxy is an iCloud-specific escape hatch, not a way to bypass their address policy. */
async function throughProxy(input: CalDavRequest, proxyUrl: string, redirects: { redirectRefusal(next: URL): string | null }): Promise<{ status: number; body: string }> {
  const { ProxyAgent, request: proxyRequest } = await import("undici");
  const dispatcher = new ProxyAgent(proxyUrl);
  let url = new URL(input.url);
  let method = input.method;
  let body: string | undefined = input.body;
  let headers = input.headers;
  try {
    for (let hop = 0; ; hop++) {
      const response = await proxyRequest(url, { dispatcher, method, headers, body, signal: input.signal });
      const status = response.statusCode;
      const locationHeader = response.headers.location;
      const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader;
      if (status >= 300 && status < 400 && location) {
        response.body.once("error", () => {});
        response.body.destroy();
        if (hop >= 5) throw new Error("fetch followed 5 redirects and stopped.");
        const next = new URL(location, url);
        const refused = redirects.redirectRefusal(next);
        if (refused) throw new Error(refused);
        if (next.origin !== url.origin) headers = proxyHeaders(headers, ["authorization", "cookie", "proxy-authorization"]);
        if (status === 303 || ((status === 301 || status === 302) && method === "POST")) {
          method = "GET";
          body = undefined;
          headers = proxyHeaders(headers, ["content-type", "content-length"]);
        }
        url = next;
        continue;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        if (size > ANSWER_BYTES) {
          response.body.destroy();
          throw new Error("The response is over 8 MB.");
        }
        chunks.push(bytes);
      }
      return { status, body: Buffer.concat(chunks).toString("utf8") };
    }
  } finally {
    await dispatcher.close();
  }
}

const DAV = 'xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"';
const propfind = (props: string) => `<?xml version="1.0" encoding="utf-8"?><d:propfind ${DAV} xmlns:a="http://apple.com/ns/ical/"><d:prop>${props}</d:prop></d:propfind>`;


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
const within = (url: URL, base: URL) => url.origin === base.origin && url.pathname.startsWith(base.pathname);

export function createCalDavClient(login: CalDavLogin, deps: CalDavDeps = {}) {
  const trusted = deps.trusted ?? isICloudAddress;
  const notICloud = (url: URL) => `The iCloud calendar server pointed to ${url.origin}, which isn't iCloud, so the Apple ID wasn't sent there.`;
  const configuredProxy = deps.proxy ?? (deps.origin === undefined ? process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy : undefined);
  const send = deps.send ?? ((request: CalDavRequest, redirects: { redirectRefusal(next: URL): string | null }) => configuredProxy
    ? throughProxy(request, configuredProxy, redirects)
    : publicFetch(request, { maxBytes: ANSWER_BYTES, ...redirects }));
  const redirects = { redirectRefusal: (next: URL) => (trusted(next) ? null : notICloud(next)) };
  const authorization = `Basic ${Buffer.from(`${login.appleId}:${login.password}`).toString("base64")}`;

  async function exchange(url: URL, method: string, headers: Record<string, string>, body: string, signal: AbortSignal | undefined): Promise<{ status: number; body: string }> {
    if (!trusted(url)) throw new CalDavError("server", notICloud(url));
    const timeout = AbortSignal.timeout(REQUEST_MS);
    let answer: { status: number; body: string };
    // A save is never followed: a redirected PUT comes back as the answer to a GET, and would pass for a saved event.
    let movedTo: URL | undefined;
    const follow = method === "PUT" ? { redirectRefusal: (next: URL) => { movedTo = next; return "redirected"; } } : redirects;
    try {
      answer = await send({ url: url.href, method, headers: { authorization, ...headers }, body, signal: signal ? AbortSignal.any([signal, timeout]) : timeout }, follow);
    } catch (error) {
      if (signal?.aborted) throw error;
      if (movedTo) throw new CalDavError("server", "The iCloud calendar server answered with a redirect, so the event may or may not have been saved. List the events before trying again.");
      const reason = timeout.aborted ? "it didn't answer in 30 seconds" : error instanceof Error ? error.message : String(error);
      throw new CalDavError("unreachable", `Couldn't reach the iCloud calendar server: ${reason}`);
    }
    // A write iCloud refuses is about the calendar (shared read-only, a reminders list), not the password.
    if (answer.status === 401 || (answer.status === 403 && method !== "PUT")) throw new CalDavError("signin", "iCloud didn't accept the Apple ID and app-specific password. Make a new app-specific password and connect again.");
    return answer;
  }

  async function call(url: URL, method: string, depth: "0" | "1", body: string, signal: AbortSignal | undefined): Promise<{ href: string; props: XmlNode }[]> {
    const answer = await exchange(url, method, { depth, "content-type": 'application/xml; charset="utf-8"' }, body, signal);
    if (answer.status !== 207) throw new CalDavError("server", `The iCloud calendar server answered ${answer.status} to ${method}.`, answer.status);
    return multistatus(answer.body);
  }

  /** One of the account's calendars, by the id list_calendars gives: a collection just inside the calendar home. */
  function calendarUrl(home: URL, calendarId: string): URL {
    const calendar = new URL(calendarId, home);
    if (!within(calendar, home) || !/^[^/]+\/?$/u.test(calendar.pathname.slice(home.pathname.length))) throw new CalDavError("server", `${calendarId} isn't one of this account's calendars. Use the id list_calendars gives.`);
    return calendar;
  }

  /** Stores an event's whole calendar object: only as new (`If-None-Match: *`), or only over the version read (`If-Match`). */
  async function put(url: URL, text: string, condition: { "if-none-match": "*" } | { "if-match": string }, signal: AbortSignal | undefined): Promise<void> {
    let answer: { status: number; body: string };
    try {
      answer = await exchange(url, "PUT", { "content-type": "text/calendar; charset=utf-8", ...condition }, text, signal);
    } catch (error) {
      if (error instanceof CalDavError && error.code === "unreachable") throw new CalDavError("unreachable", `${error.message}. The event may have been saved anyway: list the events before trying again.`);
      throw error;
    }
    if (answer.status === 412) throw new CalDavError("changed", "if-none-match" in condition ? "An event with this id is already in the calendar, so nothing was written. List the events before adding it again." : "The event changed in the calendar while this was being saved, so nothing was written. List the events again and retry.");
    if (answer.status === 403) throw new CalDavError("server", "iCloud didn't let this calendar be changed: it may be shared with the person read-only, or hold reminders rather than events.");
    if (answer.status < 200 || answer.status > 299) throw new CalDavError("server", `The iCloud calendar server answered ${answer.status} to PUT.`);
  }

  function eventUrl(calendar: URL, uid: string): URL {
    return new URL(`${calendar.pathname.replace(/\/?$/u, "/")}${uid}.ics`, calendar);
  }

  /** The stored calendar object of event `uid`: where it is, its version and its text. */
  async function findEvent(calendar: URL, uid: string, signal: AbortSignal | undefined): Promise<{ url: URL; etag: string; text: string }> {
    const query = `<?xml version="1.0" encoding="utf-8"?><c:calendar-query ${DAV}><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:prop-filter name="UID"><c:text-match collation="i;octet">${encodeXml(uid)}</c:text-match></c:prop-filter></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
    let fallback: { resource: URL; error: CalDavError } | undefined;
    let results;
    try {
      results = await call(calendar, "REPORT", "1", query, signal);
    } catch (error) {
      if (!(error instanceof CalDavError) || error.status !== 412 || !/^[a-zA-Z0-9_@.-]+$/u.test(uid)) throw error;
      const resource = eventUrl(calendar, uid);
      fallback = { resource, error };
      const read = `<?xml version="1.0" encoding="utf-8"?><c:calendar-multiget ${DAV}><d:prop><d:getetag/><c:calendar-data/></d:prop><d:href>${encodeXml(resource.pathname)}</d:href></c:calendar-multiget>`;
      results = await call(calendar, "REPORT", "0", read, signal);
    }
    // text-match also matches a uid that only contains this one, so each answer is checked.
    for (const { href, props } of results) {
      const text = childNamed(props, "calendar-data")?.text ?? "";
      const url = new URL(href, calendar);
      if (fallback && url.href !== fallback.resource.href) continue;
      if (!within(url, calendar) || !parseEvents(text).some((event) => event.uid === uid)) continue;
      const etag = textIn(props, "getetag");
      if (fallback && (!etag || !/^"[^"]*"$/u.test(etag))) throw fallback.error;
      if (!etag) throw new CalDavError("server", "The iCloud calendar server didn't give the event's version, so it wasn't changed.");
      return { url, etag, text };
    }
    if (fallback) throw fallback.error;
    throw new CalDavError("changed", `There is no event with uid ${uid} in this calendar any more. List the events again.`);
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
    const calendar = calendarUrl(home, calendarId);
    const query = `<?xml version="1.0" encoding="utf-8"?><c:calendar-query ${DAV}><d:prop><d:getetag/><c:calendar-data><c:limit-recurrence-set start="${utcStamp(from)}" end="${utcStamp(to)}"/></c:calendar-data></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${utcStamp(from)}" end="${utcStamp(to)}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
    const found = await call(calendar, "REPORT", "1", query, signal);
    return found.flatMap(({ props }) => parseEvents(childNamed(props, "calendar-data")?.text ?? ""));
  }

  /** Adds an event to one calendar and gives it as stored. */
  async function createEvent(home: URL, calendarId: string, event: ICalNewEvent, now: Date, signal?: AbortSignal): Promise<ICalEvent> {
    const calendar = calendarUrl(home, calendarId);
    const uid = randomUUID().toUpperCase();
    const text = writeEvent(uid, event, now);
    await put(eventUrl(calendar, uid), text, { "if-none-match": "*" }, signal);
    return parseEvents(text)[0]!;
  }

  /** Changes an event (the whole series when it repeats), only if nobody changed it since it was read, and gives it as stored. */
  async function updateEvent(home: URL, calendarId: string, uid: string, changes: ICalChanges, now: Date, signal?: AbortSignal): Promise<ICalEvent | { uid: string }> {
    const stored = await findEvent(calendarUrl(home, calendarId), uid, signal);
    const edited = editEvent(stored.text, uid, changes, now);
    if ("problem" in edited) throw new CalDavError("changed", edited.problem);
    await put(stored.url, edited.text, { "if-match": stored.etag }, signal);
    return parseEvents(edited.text).find((event) => event.uid === uid && !event.replaces) ?? { uid };
  }

  return { homeOf, listCalendars, listEvents, createEvent, updateEvent };
}

export type CalDavClient = ReturnType<typeof createCalDavClient>;
