// This computer's MausBot MCP link follows its bots to My Cloud and back, so the agents it was added to keep working at
// the same address. Away (one-home.mjs `awayIn`), My Cloud takes the link's secret over (server/grok-link.ts `adopt`)
// while this computer's frozen copy stays quiet (server/move-freeze.ts `hold`); its bots home again while My Cloud goes
// on, My Cloud lets go of it (`release`) and this computer's copy, open again, holds it once more. The secret is read only
// from this computer's own copy's data folder and goes only to the Cloud this computer moved to, over a one-off owner
// session, never through the move's backup, which leaves secrets out. It stays kept here too: a Cloud rebuilt from a
// backup lost it, and is handed it again (once a day at most), and a Cloud that ended frozen never takes it back.
import { readFileSync, rmSync } from "node:fs";

import { awayIn } from "./one-home.mjs";

export const LINK_ROUTE = "/api/setup-import/grok/connector";
const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
/** A link My Cloud has is handed again at most this often, in case it lost it. */
export const RECHECK_MS = DAY;
/** A try that never reached My Cloud (no sign-in yet, no network, the Cloud asleep or waking) goes again after these. */
export const RETRY_MS = [MINUTE, 5 * MINUTE, 15 * MINUTE, 60 * MINUTE];
/** While My Cloud sleeps it is not woken for this: it looks again this often, asking nothing until it is awake. */
export const ASLEEP_MS = 5 * MINUTE;
const ASLEEP = Symbol("asleep");
const SECRET = /^[A-Za-z0-9_-]{43}$/u;

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * @param {{
 *   journal(): { phase: string, cloud: { origin: string }, kept?: boolean, thawed?: boolean } | null,
 *   ended(): boolean,
 *   keyFile(): string | null,
 *   handed: { read(): unknown, write(value: unknown): void },
 *   open(origin: string): Promise<{ call(method: string, route: string, body?: unknown): Promise<{ ok: boolean, status: number, body: any }>, close(): Promise<void> }>,
 *   local?(method: string, route: string, body?: unknown): Promise<{ ok: boolean, status: number, body: any }>,
 *   asleep?(): boolean,
 *   now?(): number,
 *   timers?: { set(run: () => void, ms: number): unknown, clear(timer: unknown): void },
 *   log?(line: string): void,
 * }} deps `journal`: the move's journal, read back. `ended`: the Cloud it names has ended. `keyFile`: the link's secret
 * in this computer's own copy's data folder, never a profile's. `handed`: which Cloud holds the link and at which
 * address. `open`: a one-off owner session on that Cloud. `local`: this computer's own copy, as its owner.
 */
export function createLinkHandover({ journal, ended, keyFile, handed, open, local = async () => ({ ok: false, status: 0, body: null }), asleep = () => false, now = Date.now, timers = { set: (run, ms) => setTimeout(run, ms).unref?.(), clear: clearTimeout }, log = () => {} }) {
  let running = null, again = false, retry = null, failures = 0, waitUntil = 0;
  /** When each Cloud last answered while this app ran: asked again only a day on, whatever it said. */
  const answered = new Map();
  const held = () => { try { const value = handed.read(); return record(value) && typeof value.origin === "string" ? value : null; } catch { return null; } };
  const secret = () => {
    try { const value = readFileSync(keyFile() ?? "", "utf8").trim(); return SECRET.test(value) ? value : null; } catch { return null; }
  };
  /** The link was turned off on My Cloud: this computer never brings it back. */
  const forgetKey = () => { const file = keyFile(); if (file) rmSync(file, { force: true }); };

  /** My Cloud's own word that the link was turned off there; a 410 from anything else in front of it is not. */
  const endedThere = (got) => got.status === 410 && got.body?.code === "ended";

  /** One request over a one-off session; a session that could not be opened or a 5xx is no answer, but for a Cloud
   * that has no service to hold a link at all, which is an answer. */
  async function ask(origin, body) {
    const session = await open(origin);
    try {
      const got = await session.call("POST", LINK_ROUTE, body);
      if (got.status >= 500 && got.body?.code !== "unavailable") throw new Error(`My Cloud answered ${got.status}`);
      return got;
    } finally { await session.close().catch(() => {}); }
  }

  /** Answers how long until it is asked again, a day after My Cloud last answered, even in an app that keeps running. */
  async function handOver(origin) {
    const kept = held(), last = Math.max(answered.get(origin) ?? -Infinity, kept?.origin === origin ? kept.at ?? -Infinity : -Infinity);
    if (now() - last < RECHECK_MS) return last + RECHECK_MS - now();
    const key = secret();
    if (!key) return;
    if (asleep()) return ASLEEP;
    const got = await ask(origin, { adopt: key });
    answered.set(origin, now());
    // Not taken: 409, My Cloud keeps a link of its own (or runs frozen); 403/404, a Cloud too old to take it; 503, no
    // service there. Asked again a day on.
    if (got.ok) handed.write({ v: 1, origin, url: got.body?.link?.url ?? null, at: now() });
    else if (endedThere(got)) {
      log("mcp link: it was turned off on My Cloud, so this computer forgets it");
      forgetKey();
      handed.write(null);
    } else log(`mcp link: My Cloud did not take it (${got.status}${got.body?.code ? ` ${got.body.code}` : ""})`);
    return RECHECK_MS;
  }

  /** My Cloud let go: this computer's copy holds the link again. Had My Cloud taken it back as it woke for this, this
   * copy was put aside (`elsewhere`) and is opened again; a copy with no link on is left alone, never given a new address. */
  async function holdHere() {
    const here = await local("GET", LINK_ROUTE).catch(() => null);
    if (here?.body?.link?.reach !== "elsewhere") return;
    const reopened = await local("POST", LINK_ROUTE, {}).catch(() => null);
    if (!reopened?.ok) log(`mcp link: this computer's copy did not take it back (${reopened?.status ?? "no answer"})`);
  }

  async function giveBack(kept, origin) {
    if (origin !== kept.origin || !kept.url) return handed.write(null);
    const got = await ask(origin, { release: kept.url });
    if (endedThere(got)) {
      // This computer's copy attached with it as it opened again: turned off here too, which ends the address at the
      // service as well. A copy that can't is at least never given it again.
      log("mcp link: it was turned off on My Cloud, so this computer turns it off too");
      const off = await local("DELETE", LINK_ROUTE).catch(() => null);
      if (!off?.ok) {
        log(`mcp link: this computer's copy did not turn it off (${off?.status ?? "no answer"})`);
        forgetKey();
      }
    } else if (!got.ok) log(`mcp link: My Cloud did not let go of it (${got.status})`);
    else await holdHere();
    handed.write(null);
  }

  async function step() {
    const moved = journal();
    if (moved && awayIn(moved) && ended()) return held() && handed.write(null);
    // On their way home, until this computer's copy opens again: My Cloud keeps the link, so the person switching back loses nothing.
    if (moved?.phase === "keeping" && !moved.thawed) return;
    if (moved && awayIn(moved) && moved.phase !== "keeping") return handOver(moved.cloud.origin);
    const kept = held();
    if (!kept) return;
    // Home here, and My Cloud goes on: it lets go, woken if asleep, since a Cloud that kept the link would take it back as
    // it starts. Home after My Cloud ended (it runs frozen), or with no move left: it holds nothing that runs.
    const goesOn = moved && !ended() && ((moved.phase === "keeping" && moved.thawed) || (moved.phase === "back" && moved.kept));
    return goesOn ? giveBack(kept, moved.cloud.origin) : handed.write(null);
  }

  /** Runs again after `ms`; `hold`: no change runs it sooner. */
  const later = (ms, hold = true) => {
    if (hold) waitUntil = now() + ms;
    timers.clear(retry);
    retry = timers.set(() => { retry = null; waitUntil = 0; return run(); }, ms);
  };

  async function settle() {
    do {
      again = false;
      try {
        const next = await step();
        failures = 0;
        if (next === ASLEEP) return later(ASLEEP_MS);
        if (typeof next === "number") later(next, false);
      } catch (error) {
        failures += 1;
        log(`mcp link: ${error?.message ?? error}`);
        // Waits even when a change asked meanwhile; past the last wait, only the next change or launch tries again.
        if (failures <= RETRY_MS.length) later(RETRY_MS[failures - 1]);
        else waitUntil = now() + RETRY_MS.at(-1);
        return;
      }
    } while (again);
  }

  /** Goes on with the link: at launch, at each sign-in change and each change of the move. Resolves once it settled. */
  function run() {
    if (running) {
      again = true;
      return running;
    }
    if (now() < waitUntil) return Promise.resolve();
    running = settle().finally(() => { running = null; });
    return running;
  }

  return {
    run,
    /** The Cloud that holds this computer's link now, if any: this computer's frozen copy keeps its secret only then. */
    handedTo: () => held()?.origin ?? null,
    close: () => { timers.clear(retry); retry = null; },
  };
}
