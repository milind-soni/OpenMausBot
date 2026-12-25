// The expiry warning (the start log's line and the Settings banner) on a server whose licence renews itself: core and the real
// scheduler together, on a clock the test moves, against a stand-in issuer that dates licences and answers as the real one does.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A throwaway signing pair stands in for the baked-in public key.
const testKey = await vi.hoisted(async () => {
  const { generateKeyPairSync } = await import("node:crypto");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { x: String(publicKey.export({ format: "jwk" }).x), privateJwk: privateKey.export({ format: "jwk" }) };
});
vi.mock("./license.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("./license.ts")>();
  return { ...real, verifyLicenseKey: (key: string, options: { now?: Date } = {}) => real.verifyLicenseKey(key, { ...options, publicKeys: [testKey.x] }) };
});

import { editionForMembers, editionForSettings, editionStatus, licenseWarning, loadEnterpriseLayer, refreshLicense } from "../../server/enterprise.ts";
import { register } from "./index.ts";
import { issueLicenseKey } from "./license.ts";
import { startLicenseRenewal, type LicenseRenewal, type RenewalOptions } from "./renewal.ts";
import type { RenewalReply } from "./renewal-fetch.ts";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const at = (iso: string) => Date.parse(iso);
const midnightAfter = (time: number) => new Date(Math.ceil(time / DAY) * DAY).toISOString().slice(0, 10);
const REFRESH = "https://cloud.example.test/api/cloud/licence/refresh";

let iat = 0;
const sign = (claims: { issuedAt: number; expires: string; graceDays?: number; refresh?: string }) => issueLicenseKey({
  v: 1, customer: "Example Ltd", features: ["whitelabel"], issued: new Date(claims.issuedAt).toISOString().slice(0, 10), expires: claims.expires,
  plan: "sdk-company", sub: "sub_1", server: "srv_1", iat: claims.issuedAt + ++iat, graceDays: claims.graceDays, refresh: claims.refresh,
}, testKey.privateJwk);
/** A paid licence is dated 3 days past the paid period, a trial's at its own end with 3 days of grace. */
const paid = (issuedAt: number, periodEnd: number) => sign({ issuedAt, expires: midnightAfter(periodEnd + 3 * DAY), graceDays: 0, refresh: REFRESH });
const trial = (issuedAt: number, endsAt: number) => sign({ issuedAt, expires: midnightAfter(endsAt), graceDays: 3, refresh: REFRESH });

const answer = (status: "current" | "blocked"): RenewalReply =>
  ({ kind: "answered", answer: status === "current" ? { status } : { status: "refused", reason: status }, serverDate: Date.now() });
const newer = (licence: string): RenewalReply => ({ kind: "answered", answer: { status: "newer", licence }, serverDate: Date.now() });
const NO_ANSWER: RenewalReply = { kind: "unreachable", why: "the connection failed (ETIMEDOUT)" };

let data: string, layer: string;
let renewal: LicenseRenewal | null = null;
let issuer: (licence: string) => RenewalReply = () => NO_ANSWER;
let env: NodeJS.ProcessEnv = {};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  env = {};
  data = mkdtempSync(join(tmpdir(), "omb-warning-data-"));
  layer = mkdtempSync(join(tmpdir(), "omb-warning-layer-"));
  mkdirSync(join(layer, "server"));
  writeFileSync(join(layer, "server", "index.js"), "export const register = (options) => globalThis.__warning.register(options);\nexport const startLicenseRenewal = (options) => globalThis.__warning.start(options);\n");
  (globalThis as unknown as { __warning: unknown }).__warning = {
    register,
    start: (options: RenewalOptions) => (renewal = startLicenseRenewal({ ...options, random: () => 0.5, post: async (_url, licence) => issuer(licence) })),
  };
});
afterEach(async () => {
  vi.useRealTimers();
  await loadEnterpriseLayer({ dir: join(tmpdir(), "omb-enterprise-absent"), licenseKey: undefined });
  vi.restoreAllMocks();
  for (const dir of [data, layer]) rmSync(dir, { recursive: true, force: true });
});

const install = (key: string) => writeFileSync(join(data, "license.key"), key);
/** A start: the start line and the banner are read before the first request, as server/index.ts does. */
async function start(now: number): Promise<{ line: string | null; banner: unknown }> {
  vi.setSystemTime(now);
  renewal = null;
  await loadEnterpriseLayer({ dir: join(tmpdir(), "omb-enterprise-absent"), licenseKey: undefined });
  await loadEnterpriseLayer({ dir: layer, dataDir: data, env });
  return said();
}
const said = () => ({ line: licenseWarning(editionStatus()), banner: editionForSettings(editionStatus()).license });
const QUIET = { line: null, banner: undefined };
/** An hour of the server's life: the request if one is due, and the hourly re-read. */
async function hour(now: number) {
  vi.setSystemTime(now);
  await renewal?.tick();
  await refreshLicense(() => {});
}
/** Runs hour by hour from `from` to `to` (excluded), and returns the times at which something was shown. */
async function shownBetween(from: number, to: number): Promise<string[]> {
  const shown: string[] = [];
  for (let now = from; now < to; now += HOUR) {
    await hour(now);
    const { line, banner } = said();
    // The two always agree, and a member is never told.
    expect(Boolean(line), new Date(now).toISOString()).toBe(banner !== undefined);
    for (const field of ["expiresInDays", "graceEndsAt", "notice"]) expect(editionForMembers(editionStatus())).not.toHaveProperty(field);
    if (line) shown.push(new Date(now).toISOString());
  }
  return shown;
}

/** An issuer whose subscription is charged at each of `periods` and issues the next licence `delay` after. */
function charging(periods: number[], delay = HOUR) {
  return (presented: string): RenewalReply => {
    const now = Date.now();
    const claims = JSON.parse(Buffer.from(presented.split(".")[1]!, "base64url").toString("utf8")) as { expires: string };
    const due = periods.filter((end) => now >= end);
    const last = due.at(-1);
    if (last === undefined) return answer("current");
    const next = periods[due.length];
    if (now < last + delay) return NO_ANSWER; // the issuer's `pending`: a charge still being counted
    const expires = midnightAfter((next ?? last + 30 * DAY) + 3 * DAY);
    return claims.expires >= expires ? answer("current") : newer(issued.get(expires) ?? (issued.set(expires, paid(now, (next ?? last + 30 * DAY))), issued.get(expires)!));
  };
}
const issued = new Map<string, string>();
beforeEach(() => issued.clear());

describe("a paid monthly licence that renews itself on time", () => {
  // The paid period ends in the middle of a day, and at midnight: then the first 4-hourly request comes as the charge does.
  for (const hours of ["T15:20:00Z", "T00:00:00Z"]) {
    it(`is never warned about, hour by hour over two renewals (period ends at ${hours})`, async () => {
      const bought = at(`2027-01-01${hours}`), first = at(`2027-02-01${hours}`), second = at(`2027-03-01${hours}`);
      issuer = charging([first, second], 5 * HOUR);
      install(paid(bought, first));
      expect(await start(bought)).toEqual(QUIET);
      expect(await shownBetween(bought, second + 20 * DAY)).toEqual([]);
      expect(editionStatus()).toMatchObject({ edition: "enterprise", expiresAt: midnightAfter(second + 33 * DAY) });
    }, 60_000);
  }
  it("is not warned about at a restart on any day", async () => {
    const bought = at("2027-01-01T15:20:00Z"), first = at("2027-02-01T15:20:00Z"), second = at("2027-03-01T15:20:00Z");
    issuer = charging([first, second]);
    install(paid(bought, first));
    for (let day = bought; day < second + 5 * DAY; day += DAY) {
      expect(await start(day), new Date(day).toISOString()).toEqual(QUIET);
      expect(await shownBetween(day, day + DAY)).toEqual([]);
    }
  }, 60_000);
});

describe("a renewal that does not arrive", () => {
  const bought = at("2027-01-01T15:20:00Z"), periodEnd = at("2027-02-01T15:20:00Z");
  const EXPIRES = "2027-02-05", E = at(`${EXPIRES}T00:00:00Z`);

  it("the issuer can't be reached: quiet until 2 days before the expiry, then said until it can be, into the 14 days of grace and across restarts", async () => {
    issuer = () => NO_ANSWER;
    install(paid(bought, periodEnd));
    expect(await start(bought)).toEqual(QUIET);
    expect(await shownBetween(bought, E - 2 * DAY)).toEqual([]);
    expect(await start(E - 2 * DAY - HOUR)).toEqual(QUIET);
    expect((await shownBetween(E - 2 * DAY, E - DAY))).toHaveLength(24);
    // A restart says it at once, before its first request.
    expect(await start(E - DAY)).toEqual({ line: `license.key expires on ${EXPIRES} (in 1 day); renew it before then to keep enterprise features`, banner: { expiresAt: EXPIRES, expiresInDays: 1 } });
    expect(await shownBetween(E - DAY, E + 13 * DAY)).toHaveLength(14 * 24);
    expect((await start(E + 13 * DAY)).banner).toEqual({ expiresAt: EXPIRES, expiresInDays: -13, graceEndsAt: "2027-02-19" });
    // Reached again: the renewed licence arrives and nothing more is said.
    issuer = () => newer(paid(Date.now(), at("2027-03-01T15:20:00Z")));
    expect(await shownBetween(E + 13 * DAY + 4 * HOUR, E + 14 * DAY)).toEqual([]);
  }, 60_000);

  it("the payment failed: said from the first request after it was due", async () => {
    issuer = () => answer("current");
    install(paid(bought, periodEnd));
    await start(bought);
    expect(await shownBetween(bought, E - 3 * DAY)).toEqual([]);
    expect((await shownBetween(E - 3 * DAY, E - 2 * DAY))[0]).toBe(new Date(E - 3 * DAY).toISOString());
    expect((await start(E - 2 * DAY)).line).toContain("expires on 2027-02-05 (in 2 days)");
  }, 60_000);

  it("a licence it sends that never verifies counts as none", async () => {
    issuer = () => newer("omb1.e30.c2ln");
    install(paid(bought, periodEnd));
    await start(bought);
    expect(await shownBetween(bought, E - 2 * DAY)).toEqual([]);
    expect(await shownBetween(E - 2 * DAY, E)).toHaveLength(48);
  }, 60_000);

  it("a renewed licence that can't be saved: warned about like one installed by hand, until it is saved", async () => {
    issuer = charging([periodEnd, periodEnd + 28 * DAY]);
    install(paid(bought, periodEnd));
    await start(bought);
    const blocker = join(data, `license.last-good.${process.pid}.tmp`);
    mkdirSync(blocker);
    expect(await shownBetween(bought, periodEnd + 2 * HOUR)).toEqual([]);
    expect((await shownBetween(periodEnd + 2 * HOUR, periodEnd + 4 * DAY)).length).toBeGreaterThan(24);
    expect(said().banner).toMatchObject({ expiresAt: midnightAfter(periodEnd + 31 * DAY) });
    rmSync(blocker, { recursive: true });
    await hour(periodEnd + 4 * DAY);
    expect(said()).toEqual(QUIET);
  }, 60_000);

  it("a server switched off over the renewal says nothing until its first request since has finished", async () => {
    const licence = paid(bought, periodEnd);
    for (const back of [E - DAY, E + 5 * DAY]) {
      for (const reached of [true, false]) {
        rmSync(join(data, "license.last-good"), { force: true });
        rmSync(join(data, "license.renewal"), { force: true });
        install(licence);
        issuer = () => answer("current");
        await start(bought);
        await shownBetween(bought, bought + 2 * DAY);
        expect(await start(back), "before the first request").toEqual(QUIET);
        issuer = () => reached ? newer(paid(Date.now(), at("2027-03-01T15:20:00Z"))) : NO_ANSWER;
        await hour(back + 5_000);
        expect(said().line === null, `reached: ${reached}`).toBe(reached);
        // The next start knows.
        expect((await start(back + 60_000)).line === null, `reached: ${reached}`).toBe(reached);
      }
    }
  }, 60_000);

  it("a request that never finishes does not keep it quiet for good", async () => {
    install(paid(bought, periodEnd));
    expect(await start(E - DAY)).toEqual(QUIET);
    vi.setSystemTime(E - DAY + 2 * HOUR);
    expect(said().banner).toMatchObject({ expiresAt: EXPIRES });
  });
});

describe("a blocked licence", () => {
  it("is warned about from that answer on: through later failed requests and restarts, until a newer licence is installed", async () => {
    const bought = at("2027-01-01T15:20:00Z"), periodEnd = at("2027-02-01T15:20:00Z"), day10 = bought + 10 * DAY;
    issuer = () => Date.now() < day10 ? answer("current") : answer("blocked");
    install(paid(bought, periodEnd));
    expect(await start(bought)).toEqual(QUIET);
    expect(await shownBetween(bought, day10)).toEqual([]);
    expect((await shownBetween(day10, day10 + 2 * DAY)).length).toBeGreaterThanOrEqual(24);
    issuer = () => NO_ANSWER;
    expect(await shownBetween(day10 + 2 * DAY, day10 + 4 * DAY)).toHaveLength(48);
    // Before the first request: from the state kept.
    expect((await start(day10 + 4 * DAY)).line).toContain("expires on 2027-02-05 (in 21 days)");
    install(paid(day10 + 4 * DAY, day10 + 40 * DAY));
    await refreshLicense(() => {});
    expect(said()).toEqual(QUIET);
  }, 60_000);
});

describe("a 7-day trial", () => {
  const began = at("2027-01-01T15:20:00Z"), ends = began + 7 * DAY;
  const EXPIRES = "2027-01-09", E = at(`${EXPIRES}T00:00:00Z`);

  it("that becomes a paid licence is never warned about, also when the charge is counted hours after the trial licence expired", async () => {
    for (const delay of [HOUR, 20 * HOUR]) {
      rmSync(join(data, "license.last-good"), { force: true });
      rmSync(join(data, "license.renewal"), { force: true });
      issued.clear();
      issuer = charging([ends, ends + 31 * DAY], delay);
      install(trial(began, ends));
      expect(await start(began)).toEqual(QUIET);
      expect(await shownBetween(began, ends + 31 * DAY)).toEqual([]);
      expect(await start(ends + 31 * DAY)).toEqual(QUIET);
    }
  }, 60_000);
  it("whose first charge failed is warned about once it has expired, for the 3 days it still works", async () => {
    issuer = () => answer("current");
    install(trial(began, ends));
    await start(began);
    expect(await shownBetween(began, E)).toEqual([]);
    expect((await shownBetween(E, E + 3 * DAY)).length).toBeGreaterThanOrEqual(3 * 24 - 4);
    expect(said().banner).toEqual({ expiresAt: EXPIRES, expiresInDays: -2, graceEndsAt: "2027-01-12" });
  }, 60_000);
  it("whose issuer can't be reached is warned about from a day after it expired, across a restart", async () => {
    issuer = () => NO_ANSWER;
    install(trial(began, ends));
    await start(began);
    expect(await shownBetween(began, E + DAY)).toEqual([]);
    expect(await shownBetween(E + DAY, E + 2 * DAY)).toHaveLength(24);
    expect(await start(E + 2 * DAY)).toMatchObject({ line: expect.stringContaining("expired on 2027-01-09; enterprise features keep working until 2027-01-23"), banner: { expiresAt: EXPIRES } });
  }, 60_000);
});

describe("a licence that does not renew itself", () => {
  it("without `refresh`, or with OMB_LICENSE_REFRESH=off, is warned about from 30 days before, as before; the same one renewing itself is not", async () => {
    const issuedAt = at("2027-01-01T00:00:00Z"), E = at("2027-03-01T00:00:00Z");
    issuer = () => answer("current");
    for (const [refresh, off, warned] of [[undefined, false, true], [REFRESH, true, true], [REFRESH, false, false]] as const) {
      for (const name of ["license.last-good", "license.renewal"]) rmSync(join(data, name), { force: true });
      env = off ? { OMB_LICENSE_REFRESH: "off" } : {};
      install(sign({ issuedAt, expires: "2027-03-01", graceDays: 0, refresh }));
      expect(await start(E - 31 * DAY)).toEqual(QUIET);
      const soon = await start(E - 30 * DAY);
      expect(soon).toEqual(warned ? { line: "license.key expires on 2027-03-01 (in 30 days); renew it before then to keep enterprise features", banner: { expiresAt: "2027-03-01", expiresInDays: 30 } } : QUIET);
      expect((await shownBetween(E - 10 * DAY, E - 9 * DAY)).length, String(warned)).toBe(warned ? 24 : 0);
      if (warned) expect((await start(E + DAY)).banner).toEqual({ expiresAt: "2027-03-01", expiresInDays: -1, graceEndsAt: "2027-03-15" });
    }
  }, 60_000);
});
