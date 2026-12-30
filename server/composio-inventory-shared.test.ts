import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { forgetInventories } from "./composio-inventory-cache.ts";
import { adoptComposioShare } from "./composio-share.ts";
import { authorizeService, connectionChanges, connectionsOwner, connectionStartedAt, connectedServicesInventory, connectionStatus, removeAccount, removeService, setManagedBrokerAccess, sharedConnectedInventory } from "./composio.ts";
import { startFakeCatalogService, waitedOnService, type FakeCatalogService } from "./testing/fake-catalog-service.ts";

let fake: FakeCatalogService;
let installation = 0;
let clock = 0;
const later = (ms: number) => { clock += ms; };
const reads = () => fake.requests.connected;

beforeAll(async () => {
  fake = await startFakeCatalogService();
});
afterAll(async () => {
  await fake.close();
});
beforeEach(() => {
  const start = Date.now();
  clock = 0;
  vi.spyOn(Date, "now").mockImplementation(() => start + clock);
  Object.assign(fake, { down: false, connected: { gmail: { connected: true, status: "ACTIVE" } }, inventoryComplete: undefined });
  installation += 1;
  setManagedBrokerAccess({ url: fake.url, token: installation.toString(16).padStart(64, "a") });
  fake.requests.connected = 0;
});
afterEach(() => {
  setManagedBrokerAccess(null);
  forgetInventories();
  vi.restoreAllMocks();
});

describe("the connected-apps inventory the Apps page reads", () => {
  it("is read once for readers one after another, and once for readers asking together", async () => {
    for (let read = 0; read < 5; read += 1) {
      expect(await sharedConnectedInventory({})).toMatchObject({ complete: true, services: { gmail: { connected: true } } });
    }
    expect(reads()).toBe(1);

    later(21_000);
    const together = await waitedOnService(fake, () => Promise.all(Array.from({ length: 5 }, () => sharedConnectedInventory({}))));
    expect(together.waited).toBe(true);
    expect(reads()).toBe(2);
  });

  it("reads again for Refresh, and leaves the plain read uncached for a bot's own checks", async () => {
    await sharedConnectedInventory({});
    await sharedConnectedInventory({}, { fresh: true });
    expect(reads()).toBe(2);
    await sharedConnectedInventory({});
    expect(reads()).toBe(2);
    await connectedServicesInventory({});
    await connectedServicesInventory({});
    expect(reads()).toBe(4);
  });

  it.each([
    ["a connection is started", () => authorizeService({}, "slack")],
    ["an app is removed", () => removeService({}, "gmail")],
    ["an account is removed", () => removeAccount({}, "gmail", "ca_fixture")],
    ["a Cloud took over the apps connected on the person's computer", () => adoptComposioShare({}, "code")],
  ])("reads again once %s, and counts it as a connection change", async (_name, change) => {
    await sharedConnectedInventory({});
    const before = connectionChanges();
    await change();
    expect(connectionChanges()).toBeGreaterThan(before);
    fake.connected = { gmail: { connected: true, status: "ACTIVE" }, slack: { connected: false, status: "INITIATED" } };
    expect((await sharedConnectedInventory({})).services).toHaveProperty("slack");
    expect(reads()).toBe(2);
  });

  it("belongs to someone else once another user's apps were taken over under the same token, not once a connection changes", async () => {
    const owner = connectionsOwner({});
    await authorizeService({}, "slack");
    await removeAccount({}, "gmail", "ca_fixture");
    expect(connectionsOwner({})).toBe(owner);
    await adoptComposioShare({}, "code");
    expect(connectionsOwner({})).not.toBe(owner);
  });

  it("marks when a connection was started, and not when one is removed", async () => {
    await removeService({}, "gmail");
    const before = connectionStartedAt();
    expect(before === null || before < Date.now()).toBe(true);
    later(1_000);
    await authorizeService({}, "slack");
    expect(connectionStartedAt()).toBe(Date.now());
    later(1_000);
    await removeAccount({}, "gmail", "ca_fixture");
    expect(connectionStartedAt()).toBe(Date.now() - 1_000);
  });

  it("reads again when a status check says other than it holds, and not when it says the same", async () => {
    await sharedConnectedInventory({});
    await connectionStatus({}, ["gmail", "slack"]);
    await sharedConnectedInventory({});
    expect(reads()).toBe(1);

    fake.connected = { gmail: { connected: true, status: "ACTIVE" }, slack: { connected: true, status: "ACTIVE" } };
    expect((await sharedConnectedInventory({})).services).not.toHaveProperty("slack");
    await connectionStatus({}, ["slack"]);
    expect((await sharedConnectedInventory({})).services).toMatchObject({ slack: { connected: true } });
    expect(reads()).toBe(2);

    fake.connected = { slack: { connected: true, status: "ACTIVE" } };
    await connectionStatus({}, ["gmail"]);
    expect((await sharedConnectedInventory({})).services).not.toHaveProperty("gmail");
    expect(reads()).toBe(3);
  });

  it("does not keep a read that was running when a connection changed", async () => {
    const open = fake.hold();
    const arrival = fake.arrival();
    const running = sharedConnectedInventory({});
    await arrival;
    open();
    await removeService({}, "gmail");
    await running;
    fake.connected = {};
    expect((await sharedConnectedInventory({})).services).toEqual({});
    expect(reads()).toBe(2);
  });

  it("keeps neither an incomplete inventory nor a failed read", async () => {
    fake.inventoryComplete = false;
    expect(await sharedConnectedInventory({})).toMatchObject({ complete: false });
    fake.inventoryComplete = true;
    expect(await sharedConnectedInventory({})).toMatchObject({ complete: true });
    expect(reads()).toBe(2);

    later(21_000);
    fake.down = true;
    await expect(sharedConnectedInventory({})).rejects.toThrow();
    expect(reads(), "a transient failure is retried a bounded number of times").toBe(5);
    fake.down = false;
    expect(await sharedConnectedInventory({})).toMatchObject({ complete: true });
    expect(reads()).toBe(6);
  });

  it("keeps one installation's inventory from another's", async () => {
    await sharedConnectedInventory({});
    setManagedBrokerAccess({ url: fake.url, token: "b".repeat(64) });
    await sharedConnectedInventory({});
    expect(reads()).toBe(2);
  });
});
