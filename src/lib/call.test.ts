import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { callOnElsewhere, currentCall, deferCallCleanup, endCall, startCall } from "./call";

describe("call ownership", () => {
  beforeEach(() => {
    vi.stubGlobal("window", { ogb: { speechStop: vi.fn(async () => {}) } });
    endCall();
  });

  it("does not let stale cleanup hang up a newer call", () => {
    startCall("bot-a");
    startCall("bot-b");

    expect(endCall("bot-a")).toBe(false);
    expect(currentCall()).toBe("bot-b");
    expect(endCall("bot-b")).toBe(true);
    expect(currentCall()).toBeNull();
  });

  it("does not let StrictMode's effect probe hang up a new call", async () => {
    startCall("bot-a");
    let mounted = false;
    deferCallCleanup("bot-a", () => mounted);
    mounted = true;

    await Promise.resolve();

    expect(currentCall()).toBe("bot-a");
  });

  it("hangs up after a genuine call-screen unmount", async () => {
    startCall("bot-a");
    deferCallCleanup("bot-a", () => false);

    await Promise.resolve();

    expect(currentCall()).toBeNull();
  });
});

describe("a call as the app's other windows know it", () => {
  const KEY = "openmausbot.voiceCall.v1";
  const stored = new Map<string, string>();
  const storage = () => ({ getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value), removeItem: (key: string) => void stored.delete(key) });

  beforeEach(() => {
    stored.clear();
    vi.stubGlobal("localStorage", storage());
    vi.useFakeTimers();
  });
  afterEach(() => {
    endCall();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("is on while its page keeps writing the time, and no longer once the call ends", async () => {
    expect(callOnElsewhere()).toBe(false);
    startCall("bot-a");
    const first = Number(stored.get(KEY)!.split(":")[0]);
    expect(Date.now() - first).toBe(0);
    // Not for its own page, whose call state says so already.
    expect(callOnElsewhere()).toBe(false);
    vi.resetModules();
    const otherWindow = await import("./call");
    expect(otherWindow.callOnElsewhere()).toBe(true);
    // Half a second on the time is written again, so a window that stopped finding it fresh finds it so again.
    vi.advanceTimersByTime(600);
    expect(Number(stored.get(KEY)!.split(":")[0])).toBeGreaterThan(first);
    expect(otherWindow.callOnElsewhere()).toBe(true);
    endCall("bot-a");
    expect(stored.has(KEY)).toBe(false);
    // At once, with no time to pass: a reply landing now is the other window's to read.
    expect(otherWindow.callOnElsewhere()).toBe(false);
  });

  it("is forgotten once its page's time is old, as after a window closed mid-call", async () => {
    stored.set(KEY, `${Date.now()}:a-page-that-was-closed`);
    const otherWindow = await import("./call");
    expect(otherWindow.callOnElsewhere()).toBe(true);
    vi.advanceTimersByTime(1600);
    expect(otherWindow.callOnElsewhere()).toBe(false);
  });

  it("leaves another window's call alone when this one's ends", async () => {
    startCall("bot-a");
    vi.resetModules();
    const otherWindow = await import("./call");
    otherWindow.startCall("bot-b");
    endCall("bot-a");
    expect(stored.has(KEY)).toBe(true);
    vi.advanceTimersByTime(300);
    expect(callOnElsewhere()).toBe(true);
    otherWindow.endCall("bot-b");
    expect(stored.has(KEY)).toBe(false);
  });
});
