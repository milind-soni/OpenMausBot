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
 *   asleep?(): boolean,
 *   now?(): number,
 *   timers?: { set(run: () => void, ms: number): unknown, clear(timer: unknown): void },
 *   log?(line: string): void,
 * }} deps `journal`: the move's journal, read back. `ended`: the Cloud it names has ended. `keyFile`: the link's secret
 * in this computer's own copy's data folder, never a profile's. `handed`: which Cloud holds the link and at which
 * address. `open`: a one-off owner session on that Cloud.
 */
export function createLinkHandover({ journal, ended, keyFile, handed, open, asleep = () => false, now = Date.now, timers = { set: (run, ms) => setTimeout(run, ms).unref?.(), clear: clearTimeout }, log = () => {} }) {
  let running = null, again = false, retry = null, failures = 0, waitUntil = 0;
  /** The Clouds that answered this launch: each is asked once per launch, whatever it said. */
  const answered = new Set();
  const held = () => { try { const value = handed.read(); return record(value) && typeof value.origin === "string" ? value : null; } catch { return null; } };
  const secret = () => {
    try { const value = readFileSync(keyFile() ?? "", "utf8").trim(); return SECRET.test(value) ? value : null; } catch { return null; }
  };
  /** The link was turned off on My Cloud: this computer never brings it back. */
  const forgetKey = () => { const file = keyFile(); if (file) rmSync(file, { force: true }); };

  /** One request over a one-off session; a session that could not be opened or a 5xx is no answer. */
  async function ask(origin, body) {
    const session = await open(origin);
    try {
      const got = await session.call("POST", LINK_ROUTE, body);
      if (got.status >= 500) throw new Error(`My Cloud answered ${got.status}`);
      return got;
    } finally { await session.close().catch(() => {}); }
  }

  async function handOver(origin) {
    const kept = held();
    if (answered.has(origin) || (kept?.origin === origin && now() - (kept.at ?? 0) < RECHECK_MS)) return;
    const key = secret();
    if (!key) return;
    const got = await ask(origin, { adopt: key });
    answered.add(origin);
    if (got.ok) return handed.write({ v: 1, origin, url: got.body?.link?.url ?? null, at: now() });
    if (got.status === 410) {
      log("mcp link: it was turned off on My Cloud, so this computer forgets it");
      forgetKey();
      return handed.write(null);
    }
    // 409: My Cloud keeps a link of its own (or runs frozen); 403/404: a Cloud too old to take it. Asked again next launch.
    log(`mcp link: My Cloud did not take it (${got.status}${got.body?.code ? ` ${got.body.code}` : ""})`);
  }

  async function giveBack(kept, origin) {
    if (origin !== kept.origin || !kept.url) return handed.write(null);
    const got = await ask(origin, { release: kept.url });
    if (got.status === 410) {
      log("mcp link: it was turned off on My Cloud, so this computer forgets it");
      forgetKey();
    } else if (!got.ok) log(`mcp link: My Cloud did not let go of it (${got.status})`);
    handed.write(null);
  }

  async function step() {
    const moved = journal();
    if (moved && awayIn(moved) && ended()) return held() && handed.write(null);
    // On their way home, until this computer's copy opens again: My Cloud keeps the link, so the person switching back loses nothing.
    if (moved?.phase === "keeping" && !moved.thawed) return;
    if (moved && awayIn(moved) && moved.phase !== "keeping") return asleep() ? ASLEEP : handOver(moved.cloud.origin);
    const kept = held();
    if (!kept) return;
    // Home here, and My Cloud goes on: it lets go, woken if asleep, since a Cloud that kept the link would take it back as
    // it starts. Home after My Cloud ended (it runs frozen), or with no move left: it holds nothing that runs.
    const goesOn = moved && !ended() && ((moved.phase === "keeping" && moved.thawed) || (moved.phase === "back" && moved.kept));
    return goesOn ? giveBack(kept, moved.cloud.origin) : handed.write(null);
  }

  const later = (ms) => {
    waitUntil = now() + ms;
    timers.clear(retry);
    retry = timers.set(() => { retry = null; waitUntil = 0; return run(); }, ms);
  };

  async function settle() {
    do {
      again = false;
      try {
        if ((await step()) === ASLEEP) return later(ASLEEP_MS);
        failures = 0;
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

  return { run, close: () => { timers.clear(retry); retry = null; } };
}
