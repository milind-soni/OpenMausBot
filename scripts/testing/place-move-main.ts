// Main's wiring for moving one bot between the person's own places (electron/place-move-main.mjs over the real list of
// electron/own-places.mjs), as the app that is open now runs it, between the servers of cloud-send-fixture.ts: a fake
// ipcMain, and a fetch a test can cut to any place. `kill` stops it as an app that is killed stops; made again on the
// same fixture it goes on from the journal on disk.
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openOwnerSession } from "../../electron/cloud-send-main.mjs";
import { installationOf } from "../../electron/one-home-main.mjs";
import { createOwnPlaces } from "../../electron/own-places.mjs";
import { installPlaceMove } from "../../electron/place-move-main.mjs";
import type { AddedServer, CloudSendFixture } from "./cloud-send-fixture.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export type MoveView = { bot: { id: string }; to: { key: string; name: string }; from?: { key: string; name: string }; state: string; step: string; cancel: boolean; error?: string; code?: string };

export interface PlaceMoveMain {
  moves: ReturnType<typeof installPlaceMove>;
  own: ReturnType<typeof createOwnPlaces>;
  /** A call of this computer's page, or of the page `event` says asks. */
  page(channel: string, ...args: unknown[]): Promise<any>;
  /** A look at each write of the moves' journal before it lands: throwing there is the app killed. */
  beforeJournalWrite: ((value: any) => void) | null;
  view(botId: string): MoveView | null;
  /** Waits until every server given is listed as the person's own. */
  placesKnown(): Promise<void>;
  localRequest(route: string, init?: RequestInit): Promise<Response>;
  windowFetch: typeof fetch;
  logs(): string;
  close(): void;
}

export interface PlaceMoveMainOptions {
  servers: AddedServer[];
  /** This computer's own identity (`environmentId`). */
  environmentId: string;
  /** The bases this app can't reach now: every request to one fails as a network does. */
  down: Set<string>;
  /** The journal's name in the fixture's folder. */
  journal?: string;
}

export function placeMoveMain(fx: CloudSendFixture, { servers, environmentId, down, journal = "place-moves.json" }: PlaceMoveMainOptions): PlaceMoveMain {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const hooks: Pick<PlaceMoveMain, "beforeJournalWrite"> = { beforeJournalWrite: null };
  let logs = "";
  const file = (name: string) => ({
    read: () => { try { return JSON.parse(readFileSync(join(fx.root, name), "utf8")); } catch { return null; } },
    write: (value: unknown) => {
      if (name === journal) hooks.beforeJournalWrite?.(value);
      writeFileSync(join(fx.root, `${name}.tmp`), JSON.stringify(value ?? null));
      renameSync(join(fx.root, `${name}.tmp`), join(fx.root, name));
    },
    remove: () => { rmSync(join(fx.root, name), { force: true }); },
  });
  const through = (base: (url: string, init: RequestInit) => Promise<Response>) => async (url: string | URL | Request, init: RequestInit = {}) => {
    if ([...down].some((origin) => String(url).startsWith(`${origin}/`))) throw new TypeError("fetch failed");
    return base(String(url), init);
  };
  const localRequest = (route: string, init: RequestInit = {}) => through((url, more) => fetch(url, { ...more, headers: { ...more.headers as Record<string, string>, "x-openmausbot-desktop-owner": fx.ownerCapability } }))(`${fx.desktopBase}${route}`, init);
  const windowFetch = through((url, init) => {
    const server = servers.find((candidate) => url.startsWith(`${candidate.base}/`));
    const own = init.headers as Record<string, string> | undefined;
    return fetch(url, { ...init, headers: { ...own, ...(server && init.credentials !== "omit" && !own?.authorization ? { authorization: `Bearer ${server.token}` } : {}) } });
  }) as typeof fetch;
  const edgeFetch = through((url, init) => fetch(url, { ...init, headers: { ...init.headers as Record<string, string>, ...fx.edge } })) as typeof fetch;
  let held: ReturnType<typeof openOwnerSession> | null = null;
  const session = {
    open: () => (held ??= openOwnerSession({ origin: fx.cloudBase, grant: () => fx.grant("Move one bot") } as never, edgeFetch, { label: "Move one bot", background: false })
      .catch((error: unknown) => { held = null; throw error; })),
    end: async () => { const was = held; held = null; await (await was?.catch(() => null))?.close().catch(() => {}); },
  };
  const own = createOwnPlaces({
    environments: () => servers.map((server) => server.place), fetch: windowFetch, local: localRequest, seen: file("places-seen.json"),
    rows: () => ({ bots: [], sections: [], newBot: false }), account: () => "person", switchedOn: () => true, focused: () => true, changed: () => {},
  });
  const moves = installPlaceMove({
    ipcMain: { handle: (channel: string, handler: (...args: any[]) => unknown) => { handlers.set(channel, handler); } }, cloudPage: () => "local",
    localRequest, fetch: windowFetch, ownPlaces: () => own, installation: async () => installationOf(environmentId),
    cloud: () => ({ origin: fx.cloudBase, open: () => session.open(), done: () => { void session.end(); } }), cloudTakes: () => true,
    journal: file(journal), sendState: (name: string) => file(name), log: (line: string) => { logs += `[main] ${line}\n`; }, lookMs: 50, patience: { stallMs: 0, waits: [0], blips: [] },
    // A place out of reach is looked for again after a quarter of a second, not of a minute.
    timers: { set: (work: () => void, ms: number) => setTimeout(work, Math.min(ms, 250)), clear: clearTimeout },
  } as never);
  return {
    moves, own, localRequest, windowFetch,
    page: async (channel, ...args) => handlers.get(channel)!({}, ...args),
    get beforeJournalWrite() { return hooks.beforeJournalWrite; },
    set beforeJournalWrite(hook) { hooks.beforeJournalWrite = hook; },
    view: (botId) => (moves.views() as MoveView[]).find((entry) => entry.bot.id === botId) ?? null,
    async placesKnown() {
      const ready = () => (own.places() ?? []).filter((place: { state: string }) => place.state === "ready").length;
      for (let tries = 0; tries < 200 && ready() < servers.length; tries++) { own.look(); await own.settled(); await sleep(100); }
      if (ready() < servers.length) throw new Error(`places listed: ${JSON.stringify(own.places())}`);
    },
    logs: () => logs,
    close() { moves.close(); own.close(); void session.end(); },
  };
}
