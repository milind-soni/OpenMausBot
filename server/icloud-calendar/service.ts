// The person's iCloud Calendar: connecting it (sign in and list the calendars before anything is saved, keep the password
// sealed), what the app shows of it, and the reads and writes its tools make.
import { ICLOUD_CALENDAR_SLUG, type ICloudCalendarAccountView, type ICloudCalendarConnectAnswer, type ICloudCalendarConnectRequest, type ICloudCalendarStatus } from "../../shared/icloud-calendar.ts";
import { HELD_SECRET_MASK } from "../redact.ts";
import { secretForms } from "../vault-store.ts";
import { CalDavError, createCalDavClient, type CalDavClient, type CalDavDeps } from "./caldav.ts";
import type { ICalChanges, ICalNewEvent } from "./ical.ts";
import { ICloudCalendarStore, type ICloudCalendarAccount } from "./store.ts";

/** An Apple ID is an email address or a phone number. */
const APPLE_ID = /^(?:[^\s@<>()",;:]{1,200}@[a-z0-9-]+(?:\.[a-z0-9-]+)+|\+?[0-9][0-9 ()-]{5,24})$/iu;
const SIGN_IN_HELP = "iCloud didn't accept this Apple ID and password. It needs an app-specific password, made at account.apple.com under Sign-In and Security, not your Apple ID's own password.";
const SIGN_IN_PROBLEM = "iCloud stopped accepting the app-specific password. Make a new one at account.apple.com and connect again.";

export interface ICloudCalendarServiceDeps {
  dataDir: string;
  /** Why iCloud Calendar can't be connected here; none where it can. */
  refusal?: string | null;
  /** Test seam: where the client goes and how it sends. */
  caldav?: CalDavDeps;
  now?(): number;
}

const view = (account: ICloudCalendarAccount): ICloudCalendarAccountView => ({
  appleId: account.appleId,
  connectedAt: new Date(account.connectedAt).toISOString(),
  ...(account.problem ? { problem: account.problem } : {}),
});

export function createICloudCalendarService(deps: ICloudCalendarServiceDeps) {
  const store = new ICloudCalendarStore(deps.dataDir);
  const now = deps.now ?? Date.now;
  /** Masks the saved password, in every form it might be written, in whatever a bot or a transcript can read. */
  const scrub = (text: string, held: readonly string[] = []) => [...new Set([...held, ...store.secretValues()])].flatMap(secretForms).reduce((safe, form) => (safe.includes(form) ? safe.split(form).join(HELD_SECRET_MASK) : safe), text);
  /** The saved sign-in's calendar home, found once. */
  let home: { account: ICloudCalendarAccount; url: URL } | null = null;
  /** Bumped by every connect and disconnect, so a connect that finishes after a later one saves nothing. */
  let generation = 0;

  const status = (): ICloudCalendarStatus => {
    if (deps.refusal) return { state: "unavailable", reason: deps.refusal };
    const account = store.get();
    return account ? { state: "connected", account: view(account) } : { state: "signed-out" };
  };

  /** Runs one call as the saved sign-in, noting on the account when iCloud refuses the password and clearing it once it works. */
  async function asAccount<T>(read: (client: CalDavClient, home: URL) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const account = store.get();
    if (deps.refusal) throw new CalDavError("unavailable", deps.refusal);
    if (!account) throw new CalDavError("unavailable", "iCloud Calendar isn't connected. Ask the person to connect it on its card first.");
    const client = createCalDavClient(account, deps.caldav);
    try {
      if (home?.account !== account) home = { account, url: await client.homeOf(signal) };
      const result = await read(client, home.url);
      store.markProblem(account.password, undefined);
      return result;
    } catch (error) {
      if (error instanceof CalDavError && error.code === "signin") {
        home = null;
        store.markProblem(account.password, SIGN_IN_PROBLEM);
        throw new CalDavError("signin", SIGN_IN_PROBLEM);
      }
      throw error;
    }
  }

  return {
    store,
    status,
    scrub,
    slug: ICLOUD_CALENDAR_SLUG,
    mounted: () => !deps.refusal && store.get() !== null,

    /** Connects an Apple ID, or says why not. Nothing is saved until iCloud took the password and listed the calendars. */
    async connect(request: ICloudCalendarConnectRequest): Promise<ICloudCalendarConnectAnswer> {
      if (deps.refusal) return { ok: false, error: deps.refusal };
      const appleId = request.appleId.trim();
      const password = request.password.trim();
      if (!APPLE_ID.test(appleId)) return { ok: false, error: "Enter your Apple ID: the email address or phone number you sign in to iCloud with." };
      if (!password) return { ok: false, error: "Enter an app-specific password for this Apple ID." };
      const mine = ++generation;
      const client = createCalDavClient({ appleId, password }, deps.caldav);
      let calendars: string[];
      let url: URL;
      try {
        url = await client.homeOf();
        calendars = (await client.listCalendars(url)).map((calendar) => calendar.name);
      } catch (error) {
        if (!(error instanceof CalDavError)) throw error;
        return { ok: false, error: error.code === "signin" ? SIGN_IN_HELP : error.message };
      }
      if (mine !== generation) return { ok: false, error: "iCloud Calendar was connected or disconnected elsewhere while this was checking. Look at its card and try again if needed." };
      store.put({ appleId, password, connectedAt: now() });
      home = { account: store.get()!, url };
      return { ok: true, account: view(store.get()!), calendars };
    },

    disconnect(): ICloudCalendarStatus {
      generation += 1;
      store.remove();
      home = null;
      return status();
    },

    calendars: (signal?: AbortSignal) => asAccount((client, url) => client.listCalendars(url, signal), signal),
    events: (calendarId: string, from: Date, to: Date, signal?: AbortSignal) => asAccount((client, url) => client.listEvents(url, calendarId, from, to, signal), signal),
    createEvent: (calendarId: string, event: ICalNewEvent, at: Date, signal?: AbortSignal) => asAccount((client, url) => client.createEvent(url, calendarId, event, at, signal), signal),
    updateEvent: (calendarId: string, uid: string, changes: ICalChanges, at: Date, signal?: AbortSignal) => asAccount((client, url) => client.updateEvent(url, calendarId, uid, changes, at, signal), signal),
  };
}

export type ICloudCalendarService = ReturnType<typeof createICloudCalendarService>;
