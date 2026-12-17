import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BriefingSourceError,
  defaultJobsSource,
  defaultWeatherSource,
  runDailyBriefing,
  validateJobSearchResult,
  validateWeatherReport,
  type BriefingLogEntry,
  type BriefingSource,
  type JobListing,
  type JobSearchResult,
  type WeatherReport,
} from "./daily-briefing.ts";

const NOW = Date.UTC(2026, 11, 17, 10, 0, 0);
const weather: WeatherReport = {
  location: "Elyria, Ohio",
  temperatureF: 34,
  conditions: "Light Snow",
  sourceUrl: "https://api.weather.gov/gridpoints/CLE/1,2/forecast",
  checkedAt: new Date(NOW).toISOString(),
  highF: 38,
  lowF: 27,
};
const listing: JobListing = {
  title: "Warehouse Associate",
  company: "Acme Co",
  link: "https://jobs.example.test/1",
  location: "Elyria, OH",
  pay: "$18.00/hr",
  posted: "2026-12-17",
  source: "Example Jobs",
};
const jobs: JobSearchResult = { listings: [listing], sourcesChecked: ["Example Jobs"] };

function weatherSource(report: unknown = weather): BriefingSource<WeatherReport> {
  return { tool: "nws-api", fetch: async () => report, validate: validateWeatherReport };
}

function jobsSource(result: unknown = jobs): BriefingSource<JobSearchResult> {
  return { tool: "direct-http-job-search", fetch: async () => result, validate: validateJobSearchResult };
}

function failingSource<T>(tool: string, error: unknown, validate: (value: unknown) => { ok: true; value: T } | { ok: false; error: string }): BriefingSource<T> {
  return { tool, fetch: async () => { throw error; }, validate };
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("daily briefing validators", () => {
  it("accepts a complete weather report and rejects missing or malformed fields", () => {
    expect(validateWeatherReport(weather)).toEqual({ ok: true, value: weather });
    expect(validateWeatherReport({ ...weather, location: "" })).toEqual({ ok: false, error: "weather payload is missing location" });
    expect(validateWeatherReport({ ...weather, temperatureF: undefined })).toEqual({ ok: false, error: "weather payload is missing a valid temperatureF" });
    expect(validateWeatherReport({ ...weather, temperatureF: Number.NaN })).toEqual({ ok: false, error: "weather payload is missing a valid temperatureF" });
    expect(validateWeatherReport({ ...weather, conditions: "  " })).toEqual({ ok: false, error: "weather payload is missing conditions" });
    expect(validateWeatherReport({ ...weather, sourceUrl: "not a url" })).toEqual({ ok: false, error: "weather payload is missing a valid http(s) sourceUrl" });
    expect(validateWeatherReport({ ...weather, checkedAt: "" })).toEqual({ ok: false, error: "weather payload is missing checkedAt" });
    expect(validateWeatherReport(null)).toEqual({ ok: false, error: "weather payload is missing or not an object" });
  });

  it("accepts valid listings and explicit zero-results, and rejects empty or malformed payloads", () => {
    expect(validateJobSearchResult(jobs)).toEqual({ ok: true, value: { ...jobs, zeroResults: false } });
    expect(validateJobSearchResult([listing])).toEqual({ ok: true, value: { listings: [listing], zeroResults: false } });
    expect(validateJobSearchResult({ listings: [], zeroResults: true, sourcesChecked: ["Example Jobs"] })).toEqual({
      ok: true,
      value: { listings: [], zeroResults: true, sourcesChecked: ["Example Jobs"] },
    });
    expect(validateJobSearchResult([])).toEqual({ ok: false, error: "job search returned an empty list without an explicit zero-results response" });
    expect(validateJobSearchResult({ listings: [] })).toEqual({ ok: false, error: "job search returned an empty list without an explicit zero-results response" });
    expect(validateJobSearchResult({ listings: [{ ...listing, link: "ftp://example.test/1" }] })).toEqual({ ok: false, error: "job listing at index 0 is missing a valid http(s) link" });
    expect(validateJobSearchResult([{ ...listing, title: "" }])).toEqual({ ok: false, error: "job listing at index 0 is missing title" });
    expect(validateJobSearchResult([{ ...listing, company: "" }])).toEqual({ ok: false, error: "job listing at index 0 is missing company" });
    expect(validateJobSearchResult({ notListings: [] })).toEqual({ ok: false, error: "job search payload is missing a listings array" });
  });
});

describe("runDailyBriefing", () => {
  it("completes SUCCESS when both weather and jobs validate, without any computer tool", async () => {
    const log: BriefingLogEntry[] = [];
    const result = await runDailyBriefing({
      weatherSource: weatherSource(),
      jobsSource: jobsSource(),
      now: () => NOW,
      log: (entry) => log.push(entry),
    });
    expect(result.status).toBe("SUCCESS");
    expect(result.weather).toEqual(weather);
    expect(result.jobs).toEqual({ ...jobs, zeroResults: false });
    expect(result.steps.weather).toMatchObject({ step: "weather", tool: "nws-api", status: "ok", attempts: 1, retries: 0 });
    expect(result.steps.jobs).toMatchObject({ step: "jobs", tool: "direct-http-job-search", status: "ok", attempts: 1, retries: 0 });
    expect(result.output).toContain("Status: SUCCESS");
    expect(result.output).toContain("34°F, Light Snow");
    expect(result.output).toContain("**Warehouse Associate** — Acme Co");
    expect(result.output).toContain("https://jobs.example.test/1");
    expect(result.output).not.toContain("PARTIAL");
    expect(result.output).not.toContain("computer_get_window_state");
    expect(log.every((entry) => !entry.tool.includes("computer"))).toBe(true);
  });

  it("uses headless direct HTTP for the default NWS weather and job feed sources", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("https://api.weather.gov/points/")) {
        return jsonResponse({ properties: { forecast: "https://api.weather.gov/gridpoints/CLE/1,2/forecast", relativeLocation: { properties: { city: "Elyria", state: "OH" } } } });
      }
      if (url === "https://api.weather.gov/gridpoints/CLE/1,2/forecast") {
        return jsonResponse({
          properties: {
            periods: [
              { isDaytime: true, temperature: 35, temperatureUnit: "F", shortForecast: "Light Snow", probabilityOfPrecipitation: { value: 60 }, windSpeed: "10 mph", windDirection: "W" },
              { isDaytime: false, temperature: 27, temperatureUnit: "F", shortForecast: "Snow Showers" },
            ],
          },
        });
      }
      if (url === "https://jobs.example.test/feed.json") {
        return jsonResponse({
          listings: [
            { title: "Warehouse Associate", company: "Acme Co", link: "https://jobs.example.test/1", location: "Elyria, OH", pay: "$18.00/hr", posted: "2026-12-17" },
          ],
          sourcesChecked: ["Example Jobs"],
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const result = await runDailyBriefing({
      env: { OMB_DAILY_BRIEFING_JOB_FEEDS: "https://jobs.example.test/feed.json" },
      now: () => NOW,
      timeoutMs: 1_000,
    });
    expect(result.status).toBe("SUCCESS");
    expect(result.steps.weather.tool).toBe("nws-api");
    expect(result.steps.jobs.tool).toBe("direct-http-job-search");
    expect(result.weather).toMatchObject({ location: "Elyria, OH", temperatureF: 35, conditions: "Light Snow", highF: 35, lowF: 27, precipitationChance: "60%", wind: "10 mph W" });
    expect(result.jobs?.listings).toEqual([expect.objectContaining({ title: "Warehouse Associate", company: "Acme Co", link: "https://jobs.example.test/1" })]);
    expect(result.output).toContain("**Warehouse Associate** — Acme Co");
    const requested = fetchMock.mock.calls.map(([input]) => String(input));
    expect(new Set(requested)).toEqual(new Set([
      "https://api.weather.gov/points/41.3684,-82.1077",
      "https://api.weather.gov/gridpoints/CLE/1,2/forecast",
      "https://jobs.example.test/feed.json",
    ]));
    expect(requested).toHaveLength(3);
    expect(requested.some((url) => /computer_get_window_state|get_window_state/u.test(url))).toBe(false);
  });

  it("retries a transient HTTP failure with backoff and records the retry count", async () => {
    let attempts = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("https://api.weather.gov/points/")) {
        attempts += 1;
        if (attempts === 1) return jsonResponse({ error: "busy" }, { status: 503, headers: { "content-type": "application/json", "retry-after": "0" } });
        return jsonResponse({ properties: { forecast: "https://api.weather.gov/gridpoints/CLE/1,2/forecast", relativeLocation: { properties: { city: "Elyria", state: "OH" } } } });
      }
      if (url === "https://api.weather.gov/gridpoints/CLE/1,2/forecast") {
        return jsonResponse({ properties: { periods: [{ isDaytime: true, temperature: 35, temperatureUnit: "F", shortForecast: "Sunny" }] } });
      }
      if (url === "https://jobs.example.test/feed.json") {
        return jsonResponse({ listings: [listing], sourcesChecked: ["Example Jobs"] });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const sleep = vi.fn(async (_ms: number) => {});
    const result = await runDailyBriefing({
      env: { OMB_DAILY_BRIEFING_JOB_FEEDS: "https://jobs.example.test/feed.json" },
      now: () => NOW,
      sleep,
      retryDelayMs: 250,
      timeoutMs: 1_000,
    });
    expect(result.status).toBe("SUCCESS");
    expect(result.steps.weather).toMatchObject({ status: "ok", attempts: 2, retries: 1 });
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(250);
  });

  it("delivers weather with a PARTIAL banner when job search fails", async () => {
    const log: BriefingLogEntry[] = [];
    const result = await runDailyBriefing({
      weatherSource: weatherSource(),
      jobsSource: failingSource("direct-http-job-search", new BriefingSourceError("HTTP 503 from jobs.example.test", { transient: false, status: 503 }), validateJobSearchResult),
      now: () => NOW,
      log: (entry) => log.push(entry),
    });
    expect(result.status).toBe("PARTIAL");
    expect(result.output.startsWith("[PARTIAL: Job search failed — HTTP 503 from jobs.example.test (tool: direct-http-job-search, retries: 0)]")).toBe(true);
    expect(result.output).toContain("## Elyria weather");
    expect(result.output).toContain("34°F, Light Snow");
    expect(result.output).not.toContain("## Local job openings");
    expect(result.steps.jobs).toMatchObject({ step: "jobs", tool: "direct-http-job-search", status: "failed", retries: 0, error: "HTTP 503 from jobs.example.test" });
    expect(log.some((entry) => entry.step === "jobs" && entry.tool === "direct-http-job-search" && entry.status === "failed" && entry.error === "HTTP 503 from jobs.example.test" && entry.retries === 0)).toBe(true);
  });

  it("delivers job listings with a PARTIAL banner when weather fails", async () => {
    const result = await runDailyBriefing({
      weatherSource: failingSource("nws-api", new BriefingSourceError("request to api.weather.gov timed out after 1000 ms", { transient: false }), validateWeatherReport),
      jobsSource: jobsSource(),
      now: () => NOW,
      timeoutMs: 1_000,
    });
    expect(result.status).toBe("PARTIAL");
    expect(result.output.startsWith("[PARTIAL: Weather report failed — request to api.weather.gov timed out after 1000 ms (tool: nws-api, retries: 0)]")).toBe(true);
    expect(result.output).toContain("## Local job openings");
    expect(result.output).toContain("**Warehouse Associate** — Acme Co");
    expect(result.output).not.toContain("## Elyria weather");
  });

  it("keeps the PARTIAL banner even when a narrator claims everything succeeded", async () => {
    const narrator = vi.fn(() => "Everything succeeded! Here is your weather.");
    const result = await runDailyBriefing({
      weatherSource: weatherSource(),
      jobsSource: failingSource("direct-http-job-search", new BriefingSourceError("feed unavailable", { transient: false }), validateJobSearchResult),
      narrator,
      now: () => NOW,
    });
    expect(result.status).toBe("PARTIAL");
    expect(narrator).toHaveBeenCalledTimes(1);
    expect(result.output.startsWith("[PARTIAL: Job search failed — feed unavailable (tool: direct-http-job-search, retries: 0)]")).toBe(true);
    expect(result.output).toContain("Everything succeeded! Here is your weather.");
    expect(result.output).toContain("Status: PARTIAL");
  });

  it("marks total failure FAILED and outputs diagnostics without trusting optimistic model text", async () => {
    const narrator = vi.fn(() => "Everything succeeded! Sunny and 70 with five great jobs.");
    const log: BriefingLogEntry[] = [];
    const result = await runDailyBriefing({
      weatherSource: failingSource("nws-api", new BriefingSourceError("HTTP 502 from api.weather.gov", { transient: false, status: 502 }), validateWeatherReport),
      jobsSource: failingSource("direct-http-job-search", new BriefingSourceError("no headless job source configured", { transient: false }), validateJobSearchResult),
      narrator,
      log: (entry) => log.push(entry),
      now: () => NOW,
    });
    expect(result.status).toBe("FAILED");
    expect(result.status).not.toBe("SUCCESS");
    expect(narrator).not.toHaveBeenCalled();
    expect(result.output).toContain("FAILED — Daily briefing for Elyria, Ohio 44035");
    expect(result.output).toContain("No briefing was generated");
    expect(result.output).toContain("step: weather | tool: nws-api | status: failed | retries: 0 | attempts: 1 | error: HTTP 502 from api.weather.gov");
    expect(result.output).toContain("step: jobs | tool: direct-http-job-search | status: failed | retries: 0 | attempts: 1 | error: no headless job source configured");
    expect(result.output).toContain("Structured diagnostics:");
    expect(result.output).not.toContain("Everything succeeded");
    expect(result.weather).toBeUndefined();
    expect(result.jobs).toBeUndefined();
    expect(log.filter((entry) => entry.status === "failed").map((entry) => [entry.step, entry.tool, entry.error, entry.retries])).toEqual([
      ["weather", "nws-api", "HTTP 502 from api.weather.gov", 0],
      ["jobs", "direct-http-job-search", "no headless job source configured", 0],
    ]);
  });

  it("rejects malformed and empty payloads as failures instead of treating them as completed", async () => {
    const result = await runDailyBriefing({
      weatherSource: weatherSource({ location: "Elyria", temperatureF: "warm", conditions: "", sourceUrl: "https://api.weather.gov/x", checkedAt: new Date(NOW).toISOString() }),
      jobsSource: jobsSource([]),
      now: () => NOW,
    });
    expect(result.status).toBe("FAILED");
    expect(result.steps.weather).toMatchObject({ status: "failed", attempts: 1, retries: 0, error: "invalid payload: weather payload is missing a valid temperatureF" });
    expect(result.steps.jobs).toMatchObject({ status: "failed", attempts: 1, retries: 0, error: "invalid payload: job search returned an empty list without an explicit zero-results response" });
    expect(result.output).toContain("FAILED");
    expect(result.output).toContain("invalid payload: weather payload is missing a valid temperatureF");
    expect(result.output).toContain("invalid payload: job search returned an empty list without an explicit zero-results response");
  });

  it("treats an explicit zero-results response as success", async () => {
    const result = await runDailyBriefing({
      weatherSource: weatherSource(),
      jobsSource: jobsSource({ listings: [], zeroResults: true, sourcesChecked: ["Example Jobs"] }),
      now: () => NOW,
    });
    expect(result.status).toBe("SUCCESS");
    expect(result.output).toContain("No jobs met the criteria in this window.");
    expect(result.output).toContain("Sources checked: Example Jobs");
  });

  it("bounds transient retries to 2 and records each failed attempt", async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const log: BriefingLogEntry[] = [];
    const result = await runDailyBriefing({
      weatherSource: failingSource("nws-api", new BriefingSourceError("HTTP 503 from api.weather.gov", { transient: true, status: 503 }), validateWeatherReport),
      jobsSource: jobsSource(),
      retries: 2,
      retryDelayMs: 100,
      sleep,
      now: () => NOW,
      log: (entry) => log.push(entry),
    });
    expect(result.status).toBe("PARTIAL");
    expect(result.steps.weather).toMatchObject({ step: "weather", tool: "nws-api", status: "failed", attempts: 3, retries: 2, error: "HTTP 503 from api.weather.gov" });
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([100, 200]);
    expect(log.filter((entry) => entry.step === "weather" && entry.status === "retry")).toHaveLength(2);
    expect(log.filter((entry) => entry.step === "weather" && entry.status === "failed").at(-1)).toMatchObject({
      step: "weather",
      tool: "nws-api",
      error: "HTTP 503 from api.weather.gov",
      retries: 2,
      maxRetries: 2,
    });
    expect(result.output.startsWith("[PARTIAL: Weather report failed — HTTP 503 from api.weather.gov (tool: nws-api, retries: 2)]")).toBe(true);
  });

  it("does not retry non-transient errors", async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const result = await runDailyBriefing({
      weatherSource: failingSource("nws-api", new BriefingSourceError("HTTP 400 from api.weather.gov", { transient: false, status: 400 }), validateWeatherReport),
      jobsSource: jobsSource(),
      sleep,
      now: () => NOW,
    });
    expect(result.steps.weather).toMatchObject({ status: "failed", attempts: 1, retries: 0 });
    expect(sleep).not.toHaveBeenCalled();
  });

  it("fails the jobs step clearly when no headless job source is configured", async () => {
    const result = await runDailyBriefing({
      weatherSource: weatherSource(),
      env: {},
      now: () => NOW,
    });
    expect(result.status).toBe("PARTIAL");
    expect(result.steps.jobs).toMatchObject({
      step: "jobs",
      tool: "direct-http-job-search",
      status: "failed",
      attempts: 1,
      retries: 0,
      error: "no headless job source configured (set OMB_DAILY_BRIEFING_JOB_FEEDS or CareerOneStop, USAJOBS or Adzuna credentials)",
    });
    expect(result.output).toContain("[PARTIAL: Job search failed — no headless job source configured");
  });

  it("exposes default source factories that never call GUI window-state tools", async () => {
    const weatherSourceFactory = defaultWeatherSource({ fetchImpl: async () => jsonResponse({ properties: { forecast: "https://api.weather.gov/gridpoints/CLE/1,2/forecast", relativeLocation: { properties: { city: "Elyria", state: "OH" } } } }) });
    expect(weatherSourceFactory.tool).toBe("nws-api");
    const jobsSourceFactory = defaultJobsSource({ env: {} });
    expect(jobsSourceFactory.tool).toBe("direct-http-job-search");
    await expect(jobsSourceFactory.fetch()).rejects.toMatchObject({ name: "BriefingSourceError", transient: false });
  });
});
