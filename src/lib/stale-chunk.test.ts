import { describe, expect, it } from "vitest";

import { guardStaleChunk, STALE_CHUNK_WINDOW_MS, type StaleChunkDeps } from "./stale-chunk";

function fixture(overrides: Partial<StaleChunkDeps> = {}) {
  const state = { clock: 1_800_000_000_000, stored: null as string | null, reloads: 0 };
  const deps: StaleChunkDeps = {
    now: () => state.clock,
    read: () => state.stored,
    write: (value) => { state.stored = value; },
    remove: () => { state.stored = null; },
    reload: () => { state.reloads += 1; },
    ...overrides,
  };
  return { state, deps };
}

const preloadError = () => new Event("vite:preloadError", { cancelable: true });

describe("guardStaleChunk", () => {
  it("reloads once on a failed preload, so the document picks up the current chunk map", () => {
    const { state, deps } = fixture();
    const event = preloadError();
    expect(guardStaleChunk(event, deps)).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(state.reloads).toBe(1);
    expect(state.stored).toBe(String(state.clock));
  });

  it("leaves a chunk that is still missing to the error page instead of reloading forever", () => {
    const { state, deps } = fixture();
    guardStaleChunk(preloadError(), deps);
    const second = preloadError();
    expect(guardStaleChunk(second, deps)).toBe(false);
    expect(second.defaultPrevented).toBe(false);
    expect(state.reloads).toBe(1);
  });

  it("tries again once the window has passed", () => {
    const { state, deps } = fixture();
    guardStaleChunk(preloadError(), deps);
    state.clock += STALE_CHUNK_WINDOW_MS;
    expect(guardStaleChunk(preloadError(), deps)).toBe(true);
    expect(state.reloads).toBe(2);
  });

  it("treats a mark from the future as expired, so a backward clock jump cannot block recovery", () => {
    const { state, deps } = fixture();
    state.stored = String(state.clock + STALE_CHUNK_WINDOW_MS);
    expect(guardStaleChunk(preloadError(), deps)).toBe(true);
    expect(state.reloads).toBe(1);
  });

  it("ignores a mark that is not a usable time", () => {
    const { state, deps } = fixture({ read: () => "not-a-time" });
    expect(guardStaleChunk(preloadError(), deps)).toBe(true);
    expect(state.reloads).toBe(1);
  });

  it("still reloads when session storage cannot be read or written, as in some private windows", () => {
    const { state, deps } = fixture({
      read: () => { throw new Error("denied"); },
      write: () => { throw new Error("denied"); },
    });
    expect(guardStaleChunk(preloadError(), deps)).toBe(true);
    expect(state.reloads).toBe(1);
  });
});
