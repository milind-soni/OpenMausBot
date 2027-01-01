import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppConfig } from "./config.ts";
import { forgetInventories, onInventoryRead } from "./composio-inventory-cache.ts";
import { adoptComposioShare } from "./composio-share.ts";
import type { AccountsRead } from "./connected-accounts.ts";
import { authorizeService, connectionChanges, connectionsOwner, connectionsSaving, ownerChanges, connectionStartedAt, connectedServices, connectedServicesInventory, connectionStatus, removeAccount, removeService, setManagedBrokerAccess, sharedConnectedInventory, verifiedConnectedServices } from "./composio.ts";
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
  Object.assign(fake, { down: false, connected: { gmail: { connected: true, status: "ACTIVE" } }, inventoryComplete: undefined, adoption: "shared" });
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

  it.each(["lost", "garbled", "failed"] as const)("may belong to someone else after a takeover whose answer was %s", async (adoption) => {
    const owner = connectionsOwner({});
    fake.adoption = adoption;
    await expect(adoptComposioShare({}, "code")).rejects.toThrow();
    expect(connectionsOwner({})).not.toBe(owner);
  });

  it("still belongs to the same person after a refused takeover, and one that was never sent", async () => {
    const owner = connectionsOwner({});
    fake.adoption = "has_connections";
    expect(await adoptComposioShare({}, "code")).toEqual({ kept: true });
    fake.adoption = "refused";
    await expect(adoptComposioShare({}, "code")).rejects.toThrow("not shared");
    expect(connectionsOwner({})).toBe(owner);
    const changes = ownerChanges();
    setManagedBrokerAccess(null);
    await expect(adoptComposioShare({}, "code")).rejects.toThrow("unavailable");
    expect(ownerChanges()).toBe(changes);
  });

  it("counts a save that brings another key, user or organization, back again too, and not the same settings saved again", () => {
    const cfg: AppConfig = {};
    const save = (composio: AppConfig["composio"]) => { const saved = connectionsSaving(cfg); cfg.composio = composio; saved(); return connectionsOwner(cfg); };
    const ada = { apiKey: "ak_ada", userId: "ada", sessionId: "trs_1" };
    const first = save(ada);
    expect(save({ ...ada })).toBe(first);
    expect(save({ ...ada, sessionId: "trs_2" })).toBe(first);
    const owners = [first, save({ ...ada, userId: "grace" }), save(ada), save({ ...ada, apiKey: "ak_other" }), save({ ...ada, personal: { orgId: "org_1", projectId: "pr_1" } }),
      save({ ...ada, personal: { orgId: "org_2", projectId: "pr_2" } }), save(undefined), save(ada)];
    expect(new Set(owners).size).toBe(owners.length);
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

  it("is not read again because a status check came up short", async () => {
    await sharedConnectedInventory({});
    fake.inventoryComplete = false;
    fake.connected = { gmail: { connected: false, status: "not_connected" } };
    await connectionStatus({}, ["gmail"]);
    expect((await sharedConnectedInventory({})).services).toHaveProperty("gmail.connected", true);
    expect(reads()).toBe(1);
  });

  it("is refused to who acts on a missing account, when the read came up short", async () => {
    await expect(verifiedConnectedServices({})).resolves.toHaveProperty("gmail.connected", true);
    fake.inventoryComplete = false;
    await expect(verifiedConnectedServices({})).rejects.toThrow(/incomplete/);
  });

  it("keeps one installation's inventory from another's", async () => {
    await sharedConnectedInventory({});
    setManagedBrokerAccess({ url: fake.url, token: "b".repeat(64) });
    await sharedConnectedInventory({});
    expect(reads()).toBe(2);
  });
});

describe("who keeps track of this installation's accounts", () => {
  const gmail = { connected: true, status: "ACTIVE", accounts: [{ id: "ca_1", alias: "Work", status: "ACTIVE" }] };
  const heard = async (read: () => Promise<unknown>): Promise<AccountsRead[]> => {
    const all: AccountsRead[] = [], stop = onInventoryRead((one) => { all.push(one); });
    await read().catch(() => undefined);
    stop();
    return all;
  };

  it("hears of every full read, and whether it came up short", async () => {
    fake.connected = { gmail };
    expect(await heard(() => sharedConnectedInventory({}))).toEqual([{ owner: connectionsOwner({}), all: true, complete: true, services: { gmail: { ...gmail, pending: false } } }]);
    fake.inventoryComplete = false;
    expect(await heard(() => connectedServices({}))).toEqual([expect.objectContaining({ all: true, complete: false })]);
  });

  it("hears of a status check as one of these apps only, under the names the accounts have", async () => {
    fake.connected = { twitter: gmail };
    expect(await heard(() => connectionStatus({}, ["x", "slack"]))).toEqual([
      { owner: connectionsOwner({}), all: false, complete: true, services: { twitter: gmail, slack: { connected: false, status: "not_connected" } } },
    ]);
    fake.inventoryComplete = false;
    expect(await heard(() => connectionStatus({}, ["twitter"]))).toEqual([expect.objectContaining({ all: false, complete: false })]);
  });

  it("hears nothing of a failed read or of another person's accounts", async () => {
    expect(await heard(() => connectedServicesInventory({}, { url: fake.url, token: "b".repeat(64) }))).toEqual([]);
    fake.down = true;
    expect(await heard(() => connectedServicesInventory({}))).toEqual([]);
  });
});
