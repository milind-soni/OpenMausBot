// The daily check-in of a server no desktop app runs (Docker, a self-hosted install, a Cloud): one anonymous `app_active`
// event per local day, the first time a page opens the server that day, so MausBot can count active installs. A desktop
// app's own server sends none: the app sends it (electron/desktop-active.mjs). Security: it carries a random id of its
// own (never the environment id @devs reports carry), the app's version, the operating system and the kind of server,
// nothing else; with the check-in off its id is deleted and nothing is sent.
import { randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";

// The app's own PostHog project; the phc_ token is a write-only public key, the same one the app's pages send with.
const TOKEN = "phc_m2hP39w8y2gLPvHgDvSXAu6xcZ3agjf4ruL56rGcMZEe";
const ENDPOINT = "https://us.i.posthog.com/i/v0/e/";
const SEND_TIMEOUT_MS = 10_000;
export const DAILY_CHECKIN_FILE = "daily-checkin.json";

export type CheckinServerKind = "docker" | "self-hosted" | "my-cloud" | "team-cloud" | "hosted";
const OS: Partial<Record<NodeJS.Platform, string>> = { darwin: "Mac OS X", win32: "Windows", linux: "Linux" };
const fileSchema = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{22,64}$/), day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() });

export function localDay(date: Date): string {
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** A run that never checks in: a desktop app's own server, a source checkout, the tests, CI and the smoke runs. */
export function checkinSilenced(env: NodeJS.ProcessEnv, input: { desktopManaged: boolean; source: boolean }): boolean {
  return input.desktopManaged || input.source || Boolean(env.CI) || Boolean(env.VITEST) || env.NODE_ENV === "test" || env.OMB_SMOKE_TEST === "1";
}

export interface DailyCheckinDeps {
  dataDir: string;
  /** The "Daily check-in" switch in force (config.json `privacy.dailyCheckin`, OMB_DAILY_CHECKIN). */
  enabled(): boolean;
  kind: CheckinServerKind;
  version: string;
  platform?: NodeJS.Platform;
  fetch?: typeof fetch;
  now?: () => number;
}

export function createDailyCheckin(deps: DailyCheckinDeps) {
  const file = join(deps.dataDir, DAILY_CHECKIN_FILE);
  const now = deps.now ?? Date.now;
  const send = deps.fetch ?? fetch;
  let sending: string | null = null;
  const read = () => {
    try { return fileSchema.parse(JSON.parse(readFileSync(file, "utf8"))); } catch { return null; }
  };
  const write = (record: z.infer<typeof fileSchema>) => {
    try { writeFileAtomic(file, `${JSON.stringify(record)}\n`, { mode: 0o600 }); } catch { /* sent again next time */ }
  };
  return {
    /** A page opened this server: today's check-in goes, unless it already went or the switch is off. */
    async opened(): Promise<boolean> {
      if (!deps.enabled()) {
        rmSync(file, { force: true });
        return false;
      }
      const day = localDay(new Date(now()));
      const saved = read();
      if (saved?.day === day || sending === day) return false;
      const id = saved?.id ?? randomBytes(24).toString("base64url");
      if (!saved) write({ id });
      sending = day;
      try {
        const response = await send(ENDPOINT, {
          method: "POST", redirect: "error", cache: "no-store", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
          body: JSON.stringify({ api_key: TOKEN, event: "app_active", distinct_id: id, timestamp: new Date(now()).toISOString(), properties: {
            app_version: deps.version, platform: deps.kind, $os: OS[deps.platform ?? process.platform] ?? "other",
            $process_person_profile: false, $geoip_disable: true,
          } }),
        });
        await response.body?.cancel().catch(() => {});
        // Security: a switch turned off while the event was on its way keeps nothing.
        if (response.ok && deps.enabled()) write({ id, day });
        return response.ok;
      } catch {
        return false;
      } finally {
        if (sending === day) sending = null;
      }
    },
  };
}
