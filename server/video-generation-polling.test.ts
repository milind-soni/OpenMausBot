import { afterEach, describe, expect, it, vi } from "vitest";

import { createVideoProviders } from "./video-generation.ts";

const NOW = Date.parse("2026-12-11T12:00:00Z");
const future = new Date(NOW + 45_000).toUTCString();
const signal = new AbortController().signal;

afterEach(() => vi.restoreAllMocks());

describe.each([
  ["openrouter", "https://openrouter.ai/api/v1/videos/job-1"],
  ["gemini", "clip-1"],
  ["xai", "req-1"],
  ["modelgo", "task-1"],
] as const)("%s video polling", (provider, job) => {
  it.each([
    [429, "45", 45_000],
    [503, "45", 45_000],
    [429, future, 45_000],
    [503, future, 45_000],
    [503, "3600", 120_000],
    [429, new Date(NOW + 3_600_000).toUTCString(), 120_000],
  ])("waits for HTTP %i Retry-After %s, within the polling cap", async (status, retryAfter, delay) => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const response = new Response("temporarily unavailable", { status, headers: { "retry-after": retryAfter } });
    const entry = createVideoProviders(async () => response)[provider];

    expect(await entry.poll("fixture-key", job, signal)).toEqual({ state: "running", retryAfterMs: delay });
    expect(response.bodyUsed).toBe(true);
  });

  it("keeps the normal polling interval for absent, unreadable, nonpositive or expired delays", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    for (const status of [429, 503]) {
      for (const retryAfter of [null, "later", "0", "-5", new Date(NOW - 1_000).toUTCString()]) {
        const response = new Response("unavailable", { status, headers: retryAfter === null ? {} : { "retry-after": retryAfter } });
        const entry = createVideoProviders(async () => response)[provider];
        expect(await entry.poll("fixture-key", job, signal)).toEqual({ state: "running" });
      }
    }
  });

  it("does not retry a lost job just because its response includes Retry-After", async () => {
    const entry = createVideoProviders(async () => new Response("not found", { status: 404, headers: { "retry-after": "45" } }))[provider];
    expect(await entry.poll("fixture-key", job, signal)).toMatchObject({ state: "lost" });
  });
});
