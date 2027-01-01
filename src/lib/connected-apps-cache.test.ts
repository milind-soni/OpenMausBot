import { describe, expect, it, vi } from "vitest";

import { CONNECTED_APPS_CACHE_KEY, forgetCachedInventory, readCachedInventory, writeCachedInventory } from "./connected-apps-cache";

const fakeStorage = (seed: Record<string, string> = {}): Storage => {
  const map = new Map(Object.entries(seed));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
    clear: () => map.clear(),
    key: (i: number) => [...map.keys()][i] ?? null,
    get length() {
      return map.size;
    },
  } as Storage;
};

const gmail = { connected: true, pending: false, status: "ACTIVE", accounts: [{ id: "ca_1", name: "ada@example.com", status: "ACTIVE" }] };

describe("connected apps cache", () => {
  it("round-trips an inventory", () => {
    const storage = fakeStorage();
    writeCachedInventory({ gmail }, 1_700_000_000_000, storage);
    expect(readCachedInventory(storage)).toEqual({ at: 1_700_000_000_000, services: { gmail } });
  });

  it("returns nothing when the user has no cache yet", () => {
    expect(readCachedInventory(fakeStorage())).toBeNull();
  });

  it("ignores a cache it cannot make sense of, rather than throwing at paint time", () => {
    expect(readCachedInventory(fakeStorage({ [CONNECTED_APPS_CACHE_KEY]: "{{{" }))).toBeNull();
    expect(readCachedInventory(fakeStorage({ [CONNECTED_APPS_CACHE_KEY]: '{"services":"nope"}' }))).toBeNull();
    expect(readCachedInventory(fakeStorage({ [CONNECTED_APPS_CACHE_KEY]: '"a string"' }))).toBeNull();
  });

  it("rejects malformed service and account records before the panel paints them", () => {
    const cached = (services: unknown) => fakeStorage({
      [CONNECTED_APPS_CACHE_KEY]: JSON.stringify({ at: 1, services }),
    });
    expect(readCachedInventory(cached({ gmail: { connected: "yes" } }))).toBeNull();
    expect(readCachedInventory(cached({ gmail: { connected: true, accounts: "invalid" } }))).toBeNull();
    expect(readCachedInventory(cached({
      gmail: { connected: true, accounts: [{ id: "ca_1", status: 42 }] },
    }))).toBeNull();
    expect(readCachedInventory(cached({
      gmail: { connected: true, accounts: [{ id: "ca_1", status: "ACTIVE", alias: 7 }] },
    }))).toBeNull();
    expect(readCachedInventory(cached({
      gmail: { connected: true, accounts: [{ id: "ca_1", status: "ACTIVE", name: 7 }] },
    }))).toBeNull();
  });

  it("survives storage that throws, which a private window does", () => {
    const throwing = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    } as unknown as Storage;
    expect(readCachedInventory(throwing)).toBeNull();
    expect(() => writeCachedInventory({ gmail }, 1, throwing)).not.toThrow();
    expect(() => forgetCachedInventory(throwing)).not.toThrow();
  });

  it("leaves nothing behind once nobody is signed in: it says whose accounts these are", () => {
    const storage = fakeStorage({ "omb-theme": "dark" });
    writeCachedInventory({ gmail }, 1, storage);
    forgetCachedInventory(storage);
    expect([storage.getItem(CONNECTED_APPS_CACHE_KEY), storage.length]).toEqual([null, 1]);
  });

  it("keeps only what the panel paints, never a credential", () => {
    const storage = fakeStorage();
    writeCachedInventory({ gmail }, 1, storage);
    const raw = storage.getItem(CONNECTED_APPS_CACHE_KEY) ?? "";
    expect(raw).toContain("gmail");
    expect(raw).toContain("ca_1");
    expect(raw).not.toMatch(/ak_|token|secret|key"\s*:/i);
  });

  it("does not blow up when storage is missing entirely", () => {
    const spy = vi.fn();
    expect(readCachedInventory(undefined)).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });
});
