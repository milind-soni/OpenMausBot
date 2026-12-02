import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const values = new Map<string, string>();
let failWrites = false;

beforeEach(() => {
  values.clear();
  failWrites = false;
  vi.resetModules();
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (failWrites) throw new Error("quota");
      values.set(key, value);
    },
    removeItem: (key: string) => { values.delete(key); },
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function storageEvent(key: string | null): Event {
  return Object.assign(new Event("storage"), { key, storageArea: globalThis.localStorage });
}

describe("focus composer key", () => {
  it("drops a session-only key when another window saves one, even with nothing subscribed", async () => {
    const { readFocusComposerKey, setFocusComposerKey } = await import("./focus-composer-key");
    failWrites = true;
    setFocusComposerKey("shift-i");
    expect(readFocusComposerKey()).toBe("shift-i");

    values.set("omb-focus-composer-key", "off");
    window.dispatchEvent(storageEvent("omb-focus-composer-key"));
    expect(readFocusComposerKey()).toBe("off");
  });

  it("keeps the session-only key for an unrelated storage key", async () => {
    const { readFocusComposerKey, setFocusComposerKey } = await import("./focus-composer-key");
    failWrites = true;
    setFocusComposerKey("off");
    window.dispatchEvent(storageEvent("omb-send-key"));
    expect(readFocusComposerKey()).toBe("off");
  });
});
