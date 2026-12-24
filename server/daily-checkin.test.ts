import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { checkinSilenced, createDailyCheckin, DAILY_CHECKIN_FILE } from "./daily-checkin.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function server(options: { enabled?: () => boolean; ok?: boolean } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-checkin-"));
  dirs.push(dataDir);
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  let clock = new Date(2026, 11, 4, 12).getTime();
  const checkin = createDailyCheckin({ dataDir, enabled: options.enabled ?? (() => true), kind: "docker", version: "0.1.200", platform: "linux", now: () => clock,
    fetch: (async (url: string, init: RequestInit) => { sent.push({ url, body: JSON.parse(String(init.body)) }); return new Response(null, { status: options.ok === false ? 503 : 200 }); }) as typeof fetch });
  return { checkin, sent, file: join(dataDir, DAILY_CHECKIN_FILE), nextDay: () => { clock += 24 * 3_600_000; } };
}

describe("a server's daily check-in", () => {
  it("sends one app_active a day under its own random id, with the version, the operating system and the kind of server only", async () => {
    const one = server();
    expect(await one.checkin.opened()).toBe(true);
    expect(await one.checkin.opened()).toBe(false);
    expect(one.sent).toHaveLength(1);
    const [{ url, body }] = one.sent as [{ url: string; body: Record<string, unknown> }];
    expect(url).toBe("https://us.i.posthog.com/i/v0/e/");
    expect(body.event).toBe("app_active");
    expect(body.distinct_id).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(body.properties).toEqual({ app_version: "0.1.200", platform: "docker", $os: "Linux", $process_person_profile: false, $geoip_disable: true });
    one.nextDay();
    await one.checkin.opened();
    expect(one.sent.map((sent) => sent.body.distinct_id)).toEqual([body.distinct_id, body.distinct_id]);
  });

  it("tries again on the next page after a send that failed", async () => {
    const one = server({ ok: false });
    expect(await one.checkin.opened()).toBe(false);
    expect(await one.checkin.opened()).toBe(false);
    expect(one.sent).toHaveLength(2);
    expect(JSON.parse(readFileSync(one.file, "utf8")).day).toBeUndefined();
  });

  it("with the switch off sends nothing and deletes its id", async () => {
    let on = true;
    const one = server({ enabled: () => on });
    await one.checkin.opened();
    expect(existsSync(one.file)).toBe(true);
    on = false;
    one.nextDay();
    expect(await one.checkin.opened()).toBe(false);
    expect(one.sent).toHaveLength(1);
    expect(existsSync(one.file)).toBe(false);
  });

  it("is never sent by a desktop app's own server, a source checkout, the tests or CI", () => {
    expect(checkinSilenced({}, { desktopManaged: false, source: false })).toBe(false);
    expect(checkinSilenced({}, { desktopManaged: true, source: false })).toBe(true);
    expect(checkinSilenced({}, { desktopManaged: false, source: true })).toBe(true);
    expect(checkinSilenced({ CI: "true" }, { desktopManaged: false, source: false })).toBe(true);
    expect(checkinSilenced({ VITEST: "true" }, { desktopManaged: false, source: false })).toBe(true);
  });
});
