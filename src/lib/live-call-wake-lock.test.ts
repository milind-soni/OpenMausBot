// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { holdLiveCallWakeLock, type WakeLockDeps } from "./live-call-wake-lock";

class FakeSentinel {
  released = false;
  releases = 0;
  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    this.releases += 1;
  }
}

interface Harness {
  deps: WakeLockDeps;
  sentinels: FakeSentinel[];
  handlers: Array<() => void>;
  visibility: string;
  fireVisible(): void;
}

function harness(noApi = false): Harness {
  const sentinels: FakeSentinel[] = [];
  const handlers: Array<() => void> = [];
  let visibility = "visible";
  const deps: WakeLockDeps = {
    request: noApi
      ? async () => null
      : async () => {
          const sentinel = new FakeSentinel();
          sentinels.push(sentinel);
          return sentinel;
        },
    listenVisible: (handler) => {
      handlers.push(handler);
      return () => {
        const at = handlers.indexOf(handler);
        if (at >= 0) handlers.splice(at, 1);
      };
    },
  };
  return {
    deps,
    sentinels,
    handlers,
    get visibility() {
      return visibility;
    },
    set visibility(next: string) {
      visibility = next;
    },
    fireVisible() {
      visibility = "visible";
      for (const handler of handlers) handler();
    },
  };
}

const flushed = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("holdLiveCallWakeLock", () => {
  it("acquires the wake lock while the call runs and releases it on stop", async () => {
    const h = harness();
    const stop = holdLiveCallWakeLock(h.deps);
    await flushed();
    expect(h.sentinels).toHaveLength(1);
    stop();
    await flushed();
    expect(h.sentinels[0].releases).toBe(1);
    expect(h.handlers).toHaveLength(0);
  });

  it("re-acquires after the page becomes visible again following a lock", async () => {
    const h = harness();
    const stop = holdLiveCallWakeLock(h.deps);
    await flushed();
    h.sentinels[0].released = true; // the browser released it when the screen locked
    h.fireVisible();
    await flushed();
    expect(h.sentinels).toHaveLength(2);
    stop();
    await flushed();
    expect(h.sentinels[0].releases).toBe(0); // already released by the browser
    expect(h.sentinels[1].releases).toBe(1);
  });

  it("keeps the existing lock when visibility fires while it is still held", async () => {
    const h = harness();
    const stop = holdLiveCallWakeLock(h.deps);
    await flushed();
    h.fireVisible();
    await flushed();
    expect(h.sentinels).toHaveLength(1);
    stop();
  });

  it("is a no-op without the Screen Wake Lock API", async () => {
    const h = harness(true);
    const stop = holdLiveCallWakeLock(h.deps);
    await flushed();
    expect(h.sentinels).toHaveLength(0);
    h.fireVisible();
    await flushed();
    expect(h.sentinels).toHaveLength(0);
    stop();
    expect(h.handlers).toHaveLength(0);
  });

  it("releases immediately when stopped before the request resolves", async () => {
    const h = harness();
    let resolveRequest!: (sentinel: FakeSentinel) => void;
    const request = vi.fn(() => new Promise<FakeSentinel | null>((resolve) => {
      resolveRequest = resolve;
    }));
    const stop = holdLiveCallWakeLock({ ...h.deps, request: () => request() as unknown as Promise<FakeSentinel | null> });
    stop();
    const sentinel = new FakeSentinel();
    resolveRequest(sentinel);
    await flushed();
    expect(sentinel.releases).toBe(1);
  });
});
