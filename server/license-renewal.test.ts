// Core's side of automatic licence renewal (license-renewal.ts) with a stand-in layer: where it starts, what it writes, and
// the grace rule, in every combination. The real layer's asking is enterprise/server/renewal.test.ts.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { entitled, graceDaysInForce, licenseState, loadEnterpriseLayer, refreshLicense } from "./enterprise.ts";
import { graceDaysAllowed, renewalTurnedOff } from "./license-renewal.ts";

const DAY = 24 * 60 * 60_000;
const at = (iso: string) => Date.parse(iso);
const EXPIRES = "2027-02-04";
const E = at(`${EXPIRES}T00:00:00Z`);
const REFRESH = "https://cloud.example.test/api/cloud/licence/refresh";

/** What the stand-in layer's renewal reports, and what core handed it. */
interface Fake { started: number; stopped: number; status: unknown; options?: { licence(): string | null; accept(key: string, presented: string): Promise<boolean>; saveState(text: string): Promise<void>; loadState(): Promise<string | null> } }
const fake = (): Fake => (globalThis as unknown as { __renewal: Fake }).__renewal;

const dirs: string[] = [];
const temp = (prefix: string) => { const dir = mkdtempSync(join(tmpdir(), prefix)); dirs.push(dir); return dir; };

/** A key is `lic:` and the layer's answer as JSON (expiry checked with the grace core passes), and a renewal that reports `__renewal.status`. */
function fakeLayer(withRenewal = true): string {
  const dir = temp("omb-renewal-layer-");
  mkdirSync(join(dir, "server"));
  writeFileSync(join(dir, "server", "index.js"), `export function register({ licenseKey, graceDays, now = Date.now() }) {
    if (!licenseKey.startsWith("lic:")) throw new Error("OMB_LICENSE_KEY signature does not match any OpenMausBot signing key");
    const claims = JSON.parse(licenseKey.slice(4));
    if (claims.expiresAt && now >= Date.parse(claims.expiresAt) + graceDays * 86400000) throw new Error("OMB_LICENSE_KEY expired on " + claims.expiresAt);
    return claims;
  }
  ${withRenewal ? `export function startLicenseRenewal(options) {
    const state = globalThis.__renewal;
    state.started++;
    state.options = options;
    return { status: () => state.status, stop: () => { state.stopped++; } };
  }` : ""}`);
  return dir;
}

const licence = (extra: Record<string, unknown> = {}) =>
  `lic:${JSON.stringify({ customer: "Example Ltd", features: ["whitelabel"], expiresAt: EXPIRES, issued: "2027-01-01", plan: "sdk-company", sub: "sub_1", iat: 1, graceDays: 0, refresh: REFRESH, ...extra })}`;
const answered = (when: number, failingSince: number | null = null) => ({ answeredFor: createHash("sha256").update("renewal:").update(fake().options!.licence() ?? "").digest("hex"), clockAheadMs: 0, lastAttemptAt: failingSince ?? when, lastResult: failingSince ? "unreachable" : "current", lastAnsweredAt: when, failingSince, detail: null });

let data: string;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(at("2027-02-01T00:00:00Z"));
  (globalThis as unknown as { __renewal: Fake }).__renewal = { started: 0, stopped: 0, status: null };
  data = temp("omb-renewal-data-");
});
afterEach(async () => {
  vi.useRealTimers();
  await loadEnterpriseLayer({ dir: join(tmpdir(), "omb-enterprise-absent"), licenseKey: undefined });
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("where automatic renewal runs", () => {
  it("on a server that reads licence files, with the layer's renewal, unless OMB_LICENSE_REFRESH is off", async () => {
    writeFileSync(join(data, "license.key"), licence());
    await loadEnterpriseLayer({ dir: fakeLayer(), dataDir: data, env: {} });
    expect(fake().started).toBe(1);
    expect(fake().options!.licence()).toBe(licence());
    // Reloaded: the old one stops first.
    await loadEnterpriseLayer({ dir: fakeLayer(), dataDir: data, env: { OMB_LICENSE_REFRESH: "off" } });
    expect(fake()).toMatchObject({ started: 1, stopped: 1 });
    expect(licenseState()).toMatchObject({ refreshResult: "off", refreshedAt: null });
    for (const value of ["off", "OFF", "0", "false", " off "]) expect(renewalTurnedOff({ OMB_LICENSE_REFRESH: value }), value).toBe(true);
    for (const value of [undefined, "", "on", "1"]) expect(renewalTurnedOff({ OMB_LICENSE_REFRESH: value }), String(value)).toBe(false);
  });
  it("never on a desktop, a Cloud home or a hosted workspace (no data folder), nor without the enterprise layer, nor with a layer that lacks it", async () => {
    await loadEnterpriseLayer({ dir: fakeLayer(), licenseKey: licence(), env: {} });
    expect(fake().started).toBe(0);
    expect(licenseState()).toMatchObject({ valid: true, refreshResult: "off" });
    await loadEnterpriseLayer({ dir: join(tmpdir(), "omb-enterprise-absent"), dataDir: data, licenseKey: licence(), env: {} });
    expect(fake().started).toBe(0);
    writeFileSync(join(data, "license.key"), licence());
    await loadEnterpriseLayer({ dir: fakeLayer(false), dataDir: data, env: {} });
    expect(fake().started).toBe(0);
  });
  it("starts on a server install whose first licence arrives after it started", async () => {
    await loadEnterpriseLayer({ dir: fakeLayer(), dataDir: data, serverInstall: true, env: {} });
    expect(fake().started).toBe(0);
    writeFileSync(join(data, "license.key"), licence());
    await refreshLicense(() => {});
    expect(fake().started).toBe(1);
  });
});

describe("what renewal hands core", () => {
  it("persists the renewed licence without overwriting license.key, and it is in force at once; an earlier one is not", async () => {
    writeFileSync(join(data, "license.key"), licence());
    await loadEnterpriseLayer({ dir: fakeLayer(), dataDir: data, env: {} });
    const renewed = licence({ issued: "2027-02-01", expiresAt: "2027-03-07", iat: 2 });
    expect(await fake().options!.accept(renewed, licence())).toBe(true);
    expect(readFileSync(join(data, "license.key"), "utf8").trim()).toBe(licence());
    expect(licenseState()).toMatchObject({ valid: true, expiresAt: "2027-03-07", source: "last-good" });
    expect(fake().options!.licence()).toBe(renewed);
    await loadEnterpriseLayer({ dir: fakeLayer(), dataDir: data, env: {} });
    expect(fake().options!.licence()).toBe(renewed);
    // An earlier licence written the same way is never taken in place of the one in force.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await fake().options!.accept(licence(), renewed)).toBe(false);
    expect(licenseState()).toMatchObject({ expiresAt: "2027-03-07" });
    warn.mockRestore();
    // Its state file: written and read back in the data folder.
    await fake().options!.saveState('{"lastAttemptAt":1}');
    expect(readFileSync(join(data, "license.renewal"), "utf8").trim()).toBe('{"lastAttemptAt":1}');
    await fake().options!.saveState('{"lastAttemptAt":1}');
    expect(await fake().options!.loadState()).toBe('{"lastAttemptAt":1}');
  });
});

describe("a renewed licence whose save failed", () => {
  const renewed = licence({ issued: "2027-02-01", expiresAt: "2027-03-07", iat: 2 });
  const kept = () => readFileSync(join(data, "license.last-good"), "utf8").trim();
  /** A folder where the temporary file goes: the save fails on every system, and for root too. */
  const blocker = () => join(data, `license.last-good.${process.pid}.tmp`);
  const restart = async () => {
    await loadEnterpriseLayer({ dir: join(tmpdir(), "omb-enterprise-absent"), licenseKey: undefined });
    await loadEnterpriseLayer({ dir: fakeLayer(), dataDir: data, env: {} });
  };
  const log = vi.fn<(line: string) => void>();
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(async () => {
    log.mockReset();
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    writeFileSync(join(data, "license.key"), licence());
    await loadEnterpriseLayer({ dir: fakeLayer(), dataDir: data, env: {} });
    mkdirSync(blocker());
    // In force at once, but not taken: license.last-good still holds the old one.
    expect(await fake().options!.accept(renewed, licence())).toBe(false);
    expect(licenseState()).toMatchObject({ valid: true, expiresAt: "2027-03-07" });
    expect(kept()).toBe(licence());
  });
  afterEach(() => warn.mockRestore());

  it("is saved by a later re-read, so a restart after the old licence's grace still finds it", async () => {
    // Still failing: said once, not at every re-read.
    await refreshLicense(log);
    await refreshLicense(log);
    expect(log.mock.calls.filter(([line]) => line.startsWith("could not keep a copy")).length).toBeLessThanOrEqual(1);
    expect(kept()).toBe(licence());
    rmSync(blocker(), { recursive: true });
    await refreshLicense(log);
    vi.setSystemTime(E + 20 * DAY);
    await restart();
    expect(licenseState()).toMatchObject({ valid: true, expiresAt: "2027-03-07", source: "last-good" });
    expect(entitled("whitelabel")).toBe(true);
    expect(fake().options!.licence()).toBe(renewed);
    expect(kept()).toBe(renewed);
    expect(readFileSync(join(data, "license.key"), "utf8").trim()).toBe(licence());
  });
  it("gives way to a newer licence installed by hand before the retry", async () => {
    rmSync(blocker(), { recursive: true });
    const byHand = licence({ issued: "2027-02-02", expiresAt: "2027-06-01", iat: 3 });
    writeFileSync(join(data, "license.key"), byHand);
    await refreshLicense(log);
    await refreshLicense(log);
    expect(licenseState()).toMatchObject({ expiresAt: "2027-06-01", source: "file" });
    expect(kept()).toBe(byHand);
  });
  it("is not saved once it has stopped: the issuer answered after its expiry that there is nothing newer, or that it is blocked", async () => {
    rmSync(blocker(), { recursive: true });
    const expiry = at("2027-03-07T00:00:00Z");
    fake().status = answered(expiry + 60_000);
    vi.setSystemTime(expiry + 2 * 60_000);
    expect(entitled("whitelabel")).toBe(false);
    await refreshLicense(log);
    expect(entitled("whitelabel")).toBe(false);
    expect(kept()).toBe(licence());
    await restart();
    expect(licenseState()).toMatchObject({ valid: false });
  });
});

describe("what a server that renews itself says", () => {
  const renewed = licence({ issued: "2027-02-01", expiresAt: "2027-03-07", iat: 2 });
  const start = async (file: string | null, env: { licenseKey?: string } = {}) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    if (file === null) rmSync(join(data, "license.key"), { force: true });
    else writeFileSync(join(data, "license.key"), file);
    writeFileSync(join(data, "license.last-good"), renewed);
    try {
      await loadEnterpriseLayer({ dir: fakeLayer(), dataDir: data, env: {}, ...env });
      await refreshLicense((line) => console.warn(line));
      expect(licenseState()).toMatchObject({ valid: true, source: "last-good", expiresAt: "2027-03-07" });
      return warn.mock.calls.map(([line]) => String(line));
    } finally { warn.mockRestore(); }
  };

  it("nothing about license.key while it holds the licence first installed: valid, in its grace, or long expired", async () => {
    for (const now of ["2027-02-02T00:00:00Z", "2027-02-10T00:00:00Z", "2027-03-01T00:00:00Z"]) {
      vi.setSystemTime(at(now));
      expect(await start(licence()), now).toEqual([]);
      expect(licenseState().renewed, now).toBe(true);
    }
    // Installed in the environment instead: the same.
    expect(await start(null, { licenseKey: licence() })).toEqual([]);
    expect(licenseState().renewed).toBe(true);
  });
  it("still warns when the kept copy stands in for a broken file, another subscription's, or one that does not renew itself", async () => {
    vi.setSystemTime(at("2027-03-01T00:00:00Z"));
    for (const [file, why] of [["half a licence", "signature does not match"], [licence({ sub: "sub_2" }), "expired on"], [licence({ refresh: undefined }), "expired on"]] as const) {
      const lines = await start(file);
      expect(lines, file).toHaveLength(1);
      expect(lines[0]).toContain(why);
      expect(lines[0]).toMatch(/license\.key was refused: .*; using license\.last-good instead$/);
      expect(licenseState()).not.toHaveProperty("renewed");
    }
    // Missing: no line at start, as before, and still shown as the kept copy.
    await start(null);
    expect(licenseState()).not.toHaveProperty("renewed");
  });
  it("warns when license.last-good loses the renewed licence while the server runs", async () => {
    await start(licence());
    rmSync(join(data, "license.last-good"));
    const lines: string[] = [];
    await refreshLicense((line) => lines.push(line));
    await refreshLicense((line) => lines.push(line));
    expect(lines).toEqual([`${join(data, "license.last-good")} no longer holds the renewed licence; keeping the licence in force until it expires`]);
  });
});

describe("a licence removed by hand", () => {
  it("is not written back by a re-read before the restart", async () => {
    writeFileSync(join(data, "license.key"), licence());
    await loadEnterpriseLayer({ dir: fakeLayer(), dataDir: data, env: {} });
    expect(await fake().options!.accept(licence({ issued: "2027-02-01", expiresAt: "2027-03-07", iat: 2 }), licence())).toBe(true);
    for (const name of ["license.key", "license.last-good"]) rmSync(join(data, name));
    await refreshLicense(() => {});
    expect(licenseState()).toMatchObject({ valid: true });
    for (const name of ["license.key", "license.last-good"]) expect(existsSync(join(data, name)), name).toBe(false);
  });
});

describe("a file put in license.key during a request", () => {
  it("is not overwritten when it is now in force (a later licence installed by hand); an earlier or broken one loses to the renewal as any file would", async () => {
    writeFileSync(join(data, "license.key"), licence());
    await loadEnterpriseLayer({ dir: fakeLayer(), dataDir: data, env: {} });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // By hand, during the request: a later licence. The renewed one (issued before it) is not written over it.
    const byHand = licence({ issued: "2027-02-02", expiresAt: "2027-06-01", iat: 3, refresh: undefined });
    writeFileSync(join(data, "license.key"), byHand);
    expect(await fake().options!.accept(licence({ issued: "2027-02-01", expiresAt: "2027-03-07", iat: 2 }), licence())).toBe(false);
    expect(readFileSync(join(data, "license.key"), "utf8").trim()).toBe(byHand);
    expect(licenseState()).toMatchObject({ expiresAt: "2027-06-01" });
    expect(readFileSync(join(data, "license.last-good"), "utf8").trim()).toBe(byHand);
    // An earlier licence put back by hand: the renewal, issued later, wins, as a file issued later always does.
    await loadEnterpriseLayer({ dir: join(tmpdir(), "omb-enterprise-absent"), licenseKey: undefined });
    rmSync(join(data, "license.last-good"));
    writeFileSync(join(data, "license.key"), licence());
    await loadEnterpriseLayer({ dir: fakeLayer(), dataDir: data, env: {} });
    writeFileSync(join(data, "license.key"), licence({ issued: "2026-12-01", iat: 0 }));
    const renewed = licence({ issued: "2027-02-01", expiresAt: "2027-03-07", iat: 2 });
    expect(await fake().options!.accept(renewed, licence())).toBe(true);
    expect(readFileSync(join(data, "license.key"), "utf8").trim()).toBe(licence({ issued: "2026-12-01", iat: 0 }));
    expect(readFileSync(join(data, "license.last-good"), "utf8").trim()).toBe(renewed);
    warn.mockRestore();
  });
});

describe("the grace rule", () => {
  const load = async (extra: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = {}) => {
    writeFileSync(join(data, "license.key"), licence(extra));
    await loadEnterpriseLayer({ dir: fakeLayer(), dataDir: data, env });
  };
  const graceEnds = () => licenseState().graceEndsAt;

  it("a paid licence (graceDays 0) stops once the issuer, asked after its expiry, has nothing newer; a later failure does not bring the 14 days back", async () => {
    await load();
    // Heard back 2 hours before the expiry: still 14 days until it is asked again after the expiry.
    fake().status = answered(E - 2 * 60 * 60_000);
    vi.setSystemTime(E + 1);
    expect(graceDaysInForce()).toBe(14);
    expect(entitled("whitelabel")).toBe(true);
    // Asked after the expiry: nothing newer. The features stop (the expiry was the end of its grace).
    fake().status = answered(E + 4 * 60 * 60_000);
    vi.setSystemTime(E + 4 * 60 * 60_000 + 1);
    expect(graceDaysInForce()).toBe(0);
    expect(entitled("whitelabel")).toBe(false);
    expect(licenseState()).toMatchObject({ valid: false, graceEndsAt: EXPIRES, graceDaysLeft: 0, refreshResult: "current" });
    fake().status = answered(E + 4 * 60 * 60_000, E + 5 * 60 * 60_000);
    expect(entitled("whitelabel")).toBe(false);
  });
  it("a trial licence (graceDays 3) stops 3 days after its expiry", async () => {
    await load({ graceDays: 3 });
    fake().status = answered(E + 60_000);
    vi.setSystemTime(E + 3 * DAY - 1);
    expect(entitled("whitelabel")).toBe(true);
    vi.setSystemTime(E + 3 * DAY);
    expect(entitled("whitelabel")).toBe(false);
    expect(graceEnds()).toBe("2027-02-07");
  });
  it("keeps 14 days when the issuer has not answered since the expiry: never heard from, an outage since before it, or a server switched off over it", async () => {
    await load();
    for (const status of [null, { ...answered(E), lastAnsweredAt: null }, answered(E - 4 * DAY), answered(E - DAY, E - 60_000), { bad: true },
      // Heard back an hour before the expiry, switched off, back a week later, and its first request fails.
      answered(E - 60 * 60_000), answered(E - 60 * 60_000, E + 7 * DAY)]) {
      fake().status = status;
      vi.setSystemTime(E + 7 * DAY);
      expect(entitled("whitelabel"), JSON.stringify(status)).toBe(true);
      vi.setSystemTime(E + 13 * DAY);
      expect(entitled("whitelabel"), JSON.stringify(status)).toBe(true);
      expect(graceEnds()).toBe("2027-02-18");
      vi.setSystemTime(E + 14 * DAY);
      expect(entitled("whitelabel")).toBe(false);
    }
  });
  it("keeps 14 days with OMB_LICENSE_REFRESH off, without a `refresh` claim, without `graceDays`, and on a server without a data folder", async () => {
    vi.setSystemTime(E + 5 * DAY);
    await load({}, { OMB_LICENSE_REFRESH: "off" });
    expect(graceDaysInForce()).toBe(14);
    await load({ refresh: undefined });
    fake().status = answered(E);
    expect(graceDaysInForce()).toBe(14);
    expect(Object.keys(licenseState()).filter((key) => key.startsWith("refresh"))).toEqual([]);
    await load({ graceDays: undefined });
    expect(graceDaysInForce()).toBe(14);
    await loadEnterpriseLayer({ dir: fakeLayer(), licenseKey: licence(), env: {} });
    expect(graceDaysInForce()).toBe(14);
    expect(entitled("whitelabel")).toBe(true);
  });
  it("keeps 14 days when the answer time is ahead of this clock (set back since), or this clock was more than a day ahead of the issuer's", async () => {
    await load();
    vi.setSystemTime(E + 2 * DAY);
    fake().status = answered(E + 60_000);
    expect(graceDaysInForce()).toBe(0);
    // Answered "in the future": a clock set back since. Not relied on.
    for (const answer of [{ ...answered(E), answeredFor: "other" }, { ...answered(E), clockAheadMs: null }, answered(Date.now() + 1)]) {
      fake().status = answer;
      expect(graceDaysInForce()).toBe(14);
    }
    fake().status = answered(E + 5 * DAY);
    expect(graceDaysInForce()).toBe(14);
    expect(entitled("whitelabel")).toBe(true);
    // Answered after the expiry by this clock, but this clock was 5 days ahead of the issuer's: not relied on.
    fake().status = { ...answered(E + 60_000), clockAheadMs: 5 * DAY };
    expect(graceDaysInForce()).toBe(14);
    fake().status = { ...answered(E + 60_000), clockAheadMs: 60 * 60_000 };
    expect(graceDaysInForce()).toBe(0);
  });
  it("never more than 14 days, and a malformed graceDays reads as absent", async () => {
    await load({ graceDays: 30 });
    fake().status = answered(E);
    expect(graceDaysInForce()).toBe(14);
    await load({ graceDays: -1 });
    expect(graceDaysInForce()).toBe(14);
    expect(graceDaysAllowed(null)).toBe(false);
  });
});
