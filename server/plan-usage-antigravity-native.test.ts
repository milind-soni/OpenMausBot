import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { antigravityCliTokenPath } from "./drivers/antigravity-acp.ts";
import { antigravityRuntimesRoot } from "./engine-roots.ts";
import { installFakeManagedCli } from "./testing/antigravity-native-fixture.ts";

const NOW = Date.parse("2026-10-19T10:00:00Z");
const HOUR = 3_600_000;
const storedStale = () => JSON.stringify({
  token: { access_token: "stale-access", token_type: "Bearer", refresh_token: "native-refresh", expiry: "2026-10-19T08:00:00Z", expires_in: 3599 },
  auth_method: "consumer",
  id_token_email: "person@example.com",
});

vi.mock("./drivers/antigravity-usage-limits.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("./drivers/antigravity-usage-limits.ts")>();
  const iso = (at: number) => new Date(at).toISOString();
  const windows = (remaining: number) => real.antigravityPlanWindows(real.antigravitySummaryWindows({ groups: [
    { displayName: "Gemini Models", buckets: [
      { bucketId: "gemini-5h", window: "5h", remainingFraction: remaining, resetTime: iso(NOW + 2 * HOUR), description: "used" },
      { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.75, resetTime: iso(NOW + 60 * HOUR), description: "used" },
    ] },
  ] }, NOW));
  return {
    ...real,
    antigravityPlanUsage: vi.fn(async () => windows(0.5)),
    antigravityNativePlanUsage: vi.fn(async () => windows(0.2)),
  };
});

const { antigravityNativePlanUsage, antigravityPlanUsage, antigravityRunsNativeCli } = await import("./drivers/antigravity-usage-limits.ts");
const { clearPlanUsageCache, loadPlanUsage, planAccountsFromInstances } = await import("./plan-usage.ts");

const accountOf = (cli?: string) => planAccountsFromInstances({ antigravity: { driver: "antigravityAgent", environment: { HOME: "/Users/person" }, ...(cli === undefined ? {} : { config: { cli } }) } });
const fiveHourUsed = (report: Awaited<ReturnType<typeof loadPlanUsage>>) => report.providers.map((provider) => [provider.id, provider.fiveHour.usedPercent]);

afterEach(() => {
  rmSync(join(antigravityRuntimesRoot(DATA_DIR), `${process.platform}-${process.arch}`), { recursive: true, force: true });
  clearPlanUsageCache();
  vi.mocked(antigravityPlanUsage).mockClear();
  vi.mocked(antigravityNativePlanUsage).mockClear();
});

describe("an Antigravity account's limits when it runs the native CLI", () => {
  it.each([
    ["antigravity", true],
    ["Antigravity.exe", true],
    ["/opt/tools/antigravity", true],
    ["agy", true],
    ["/usr/local/bin/agy", true],
    ["/opt/tools/agy_acp_server.par", false],
    ["agy_acp_server", false],
    [undefined, true],
  ])("is told from the CLI path %s while nothing is installed, a new install taking the native CLI", async (cli, native) => {
    await expect(antigravityRunsNativeCli(cli, { PATH: "" })).resolves.toBe(native);
    expect(accountOf(cli)[0]!.antigravityCli).toBe(cli);
    expect(accountOf(cli)[0]!.noUsage).toBeUndefined();
  });

  it("is told from the CLI it runs: no path or agy on a computer with only the native CLI", async () => {
    installFakeManagedCli(DATA_DIR);
    for (const cli of [undefined, "agy"]) await expect(antigravityRunsNativeCli(cli, { PATH: "" })).resolves.toBe(true);
    await expect(antigravityRunsNativeCli("agy_acp_server", { PATH: "" })).resolves.toBe(false);
    await expect(antigravityRunsNativeCli("/usr/local/bin/agy", { PATH: "" })).resolves.toBe(true);
  });

  it.skipIf(process.platform === "win32")("is told from files alone, starting no program: an antigravity beside a pinned harness is pinned", async () => {
    const folder = mkdtempSync(join(tmpdir(), "omb-usage-native-"));
    try {
      const ran = join(folder, "ran");
      const program = `#!/bin/sh\n/usr/bin/touch ${JSON.stringify(ran)}\necho 1.5.14\n`;
      writeFileSync(join(folder, "antigravity"), program, { mode: 0o755 });
      await expect(antigravityRunsNativeCli(join(folder, "antigravity"), { PATH: "" })).resolves.toBe(true);
      writeFileSync(join(folder, "localharness_external"), program, { mode: 0o755 });
      await expect(antigravityRunsNativeCli(join(folder, "antigravity"), { PATH: "" })).resolves.toBe(false);
      expect(existsSync(ran)).toBe(false);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("are read from the native CLI's own sign-in, not the pinned token file a switch from a pinned account leaves", async () => {
    const pinned = await loadPlanUsage({ accounts: accountOf("agy_acp_server"), now: NOW });
    expect(fiveHourUsed(pinned)).toEqual([["antigravity", 50]]);

    // The same instance, now on the native CLI, read straight away: the report cached for 45 s is not its answer.
    const native = await loadPlanUsage({ accounts: accountOf("antigravity"), now: NOW + 1_000 });
    expect(fiveHourUsed(native)).toEqual([["antigravity", 80]]);
    expect(antigravityPlanUsage).toHaveBeenCalledTimes(1);
    expect(antigravityNativePlanUsage).toHaveBeenCalledWith("antigravity", { HOME: "/Users/person" }, expect.anything(), expect.any(Function));

    const back = await loadPlanUsage({ accounts: accountOf("agy_acp_server"), now: NOW + 2_000 });
    expect(fiveHourUsed(back)).toEqual([["antigravity", 50]]);
    expect(antigravityNativePlanUsage).toHaveBeenCalledTimes(1);
  });

  it("keeps an account whose stored sign-in has no live token, with an error, instead of dropping it", async () => {
    vi.mocked(antigravityNativePlanUsage).mockResolvedValueOnce("stale");
    const report = await loadPlanUsage({ accounts: accountOf("antigravity"), now: NOW });
    expect(report.providers).toEqual([expect.objectContaining({ id: "antigravity", ok: false, error: "Sign in again in Antigravity" })]);
    expect(antigravityNativePlanUsage).toHaveBeenCalledTimes(1);
  });

  it("skips reading Antigravity's stored login and quota endpoints when config sets usageMeter to false", async () => {
    const load = (config: Record<string, unknown>) => loadPlanUsage({
      accounts: planAccountsFromInstances({ antigravity: { driver: "antigravityAgent", environment: { HOME: "/Users/person" }, config } }),
      now: NOW,
    });
    const optedOut = planAccountsFromInstances({ antigravity: { driver: "antigravityAgent", config: { cli: "antigravity", usageMeter: false } } });
    expect(optedOut).toEqual([{ id: "antigravity", name: "Antigravity", driver: "antigravity", environment: {}, noUsage: true }]);

    expect((await load({ cli: "antigravity", usageMeter: false })).providers).toEqual([]);
    expect(antigravityNativePlanUsage).not.toHaveBeenCalled();
    expect(antigravityPlanUsage).not.toHaveBeenCalled();

    // Toggling usageMeter back on is not masked by the 45 s cache.
    expect(fiveHourUsed(await load({ cli: "antigravity" }))).toEqual([["antigravity", 80]]);
    expect(antigravityNativePlanUsage).toHaveBeenCalledTimes(1);
    expect((await load({ cli: "antigravity", usageMeter: false })).providers).toEqual([]);
    expect(antigravityNativePlanUsage).toHaveBeenCalledTimes(1);
  });

  it("keeps a native-CLI account in the report when its token file is still on disk but usage could not be read", async () => {
    vi.mocked(antigravityNativePlanUsage).mockResolvedValueOnce(null);
    const path = antigravityCliTokenPath("antigravity");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, storedStale(), { mode: 0o600 });
    try {
      const report = await loadPlanUsage({ accounts: accountOf("antigravity"), now: NOW });
      expect(report.providers).toEqual([expect.objectContaining({
        id: "antigravity",
        name: "Antigravity",
        driver: "antigravity",
        ok: false,
        error: "Could not reach Antigravity",
      })]);
    } finally {
      rmSync(path, { force: true });
    }
  });

  it("still omits a native-CLI account whose sign-in file is gone", async () => {
    vi.mocked(antigravityNativePlanUsage).mockResolvedValueOnce(null);
    expect((await loadPlanUsage({ accounts: accountOf("antigravity"), now: NOW })).providers).toEqual([]);
  });
});
