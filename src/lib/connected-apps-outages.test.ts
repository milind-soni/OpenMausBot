import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ api: vi.fn(), disk: vi.fn(), write: vi.fn() }));
vi.mock("@/state/store", () => ({ api: fixture.api }));
vi.mock("@/lib/connected-apps-cache", () => ({ readCachedInventory: fixture.disk, writeCachedInventory: fixture.write }));

const old = { gmail: { connected: true, accounts: [{ id: "removed", status: "ACTIVE" }] } };
const current = { gmail: { connected: false, accounts: [] } };

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  fixture.disk.mockReturnValue({ at: 1, services: old });
});

describe("connected app refresh failures", () => {
  it("keeps the memory cache non-authoritative after a rejected forced refresh", async () => {
    const { rememberConnectorStatus, preloadConnectedApps, connectorStatusMemory } = await import("./connected-apps");
    rememberConnectorStatus(current, true);
    fixture.api.mockRejectedValue(new Error("offline"));
    expect(await preloadConnectedApps(true)).toEqual({ services: current, authoritative: false });
    expect(connectorStatusMemory()).toEqual({ services: current, authoritative: false });
    expect(await preloadConnectedApps()).toEqual({ services: current, authoritative: false });
  });

  it.each([{ credentialStore: "unavailable" }, { inventoryComplete: false }])("keeps newer panel state when the server returns %j", async (outage) => {
    const { rememberConnectorStatus, preloadConnectedApps } = await import("./connected-apps");
    rememberConnectorStatus(current, true);
    fixture.api.mockResolvedValue({ ...outage, services: {} });
    expect(await preloadConnectedApps(true)).toEqual({ services: current, authoritative: false });
    expect(fixture.write).not.toHaveBeenCalled();
  });

  it("uses saved inventory when the page has not read any live state", async () => {
    const { preloadConnectedApps } = await import("./connected-apps");
    fixture.api.mockRejectedValue(new Error("offline"));
    expect(await preloadConnectedApps()).toEqual({ services: old, authoritative: false });
  });

  it("restores an authoritative cache after a complete successful refresh", async () => {
    const { rememberConnectorStatus, preloadConnectedApps, connectorStatusMemory } = await import("./connected-apps");
    rememberConnectorStatus(current, true);
    fixture.api.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ services: old });
    await preloadConnectedApps(true);
    expect(await preloadConnectedApps(true)).toEqual({ services: old, authoritative: true });
    expect(connectorStatusMemory()).toEqual({ services: old, authoritative: true });
    expect(fixture.write).toHaveBeenCalledExactlyOnceWith(old, expect.any(Number));
  });

  it("asks the server to read anew only for a forced refresh", async () => {
    const { preloadConnectedApps } = await import("./connected-apps");
    fixture.api.mockResolvedValue({ services: current });
    await preloadConnectedApps();
    await preloadConnectedApps(true);
    await preloadConnectedApps(true, true);
    expect(fixture.api.mock.calls).toEqual([
      ["/api/connectors/connected", undefined],
      ["/api/connectors/connected", { headers: { "cache-control": "no-cache" } }],
      ["/api/connectors/connected", { headers: { "cache-control": "no-cache" }, background: true }],
    ]);
  });
});

describe("what the Apps panel gives back", () => {
  it("does not make an old list young again", async () => {
    vi.useFakeTimers();
    const { rememberConnectorStatus, preloadConnectedApps, connectorStatusMemory } = await import("./connected-apps");
    fixture.api.mockResolvedValueOnce({ services: old }).mockResolvedValueOnce({ services: current });
    await preloadConnectedApps();
    vi.advanceTimersByTime(31_000);
    rememberConnectorStatus(connectorStatusMemory()!.services, true);
    expect(await preloadConnectedApps()).toEqual({ services: current, authoritative: true });
    vi.useRealTimers();
  });
});

describe("who shows the connected apps", () => {
  it("hears of each full read, not of an answer from memory, until it stops", async () => {
    const { onConnectedAppsRead, preloadConnectedApps } = await import("./connected-apps");
    fixture.api.mockResolvedValue({ services: current });
    const reader = vi.fn();
    const stop = onConnectedAppsRead(reader);
    await preloadConnectedApps();
    await preloadConnectedApps();
    expect(reader).toHaveBeenCalledTimes(1);
    stop();
    await preloadConnectedApps(true);
    expect(reader).toHaveBeenCalledTimes(1);
  });
});
