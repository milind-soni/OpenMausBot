import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BriefingSourceError,
  validateJobSearchResult,
  validateWeatherReport,
  type JobSearchResult,
  type WeatherReport,
} from "../daily-briefing.ts";
import { availableTools, catalogProfileFromEnv, fullInputSchema } from "./agents-catalog.ts";
import { callTool, type ToolCallContext } from "./agents-call.ts";
import { callDailyBriefingTool, DAILY_BRIEFING_TOOL, DAILY_BRIEFING_TOOL_DEFINITION } from "./agents-daily-briefing-tool.ts";

const weather: WeatherReport = {
  location: "Elyria, Ohio",
  temperatureF: 34,
  conditions: "Light Snow",
  sourceUrl: "https://api.weather.gov/gridpoints/CLE/1,2/forecast",
  checkedAt: "2026-12-17T10:00:00.000Z",
};
const jobs: JobSearchResult = {
  listings: [{ title: "Warehouse Associate", company: "Acme Co", link: "https://jobs.example.test/1", location: "Elyria, OH" }],
  sourcesChecked: ["Example Jobs"],
};

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("daily_briefing agents tool", () => {
  it("is in the agents catalog and its instructions forbid GUI window-state calls", () => {
    const tools = availableTools(catalogProfileFromEnv({ OMB_BOT_ID: "bot-test" } as NodeJS.ProcessEnv));
    const definition = tools.find((tool) => tool.name === DAILY_BRIEFING_TOOL);
    expect(definition).toBeDefined();
    expect(fullInputSchema(DAILY_BRIEFING_TOOL)).toMatchObject({ type: "object", additionalProperties: false });
    expect(DAILY_BRIEFING_TOOL_DEFINITION.description).toContain("Never call computer_get_window_state");
    expect(DAILY_BRIEFING_TOOL_DEFINITION.description).toContain("PARTIAL/FAILED");
    expect(DAILY_BRIEFING_TOOL_DEFINITION.description).toContain("do not claim success");
  });

  it("returns the validated briefing text for a successful run", async () => {
    const result = await callDailyBriefingTool({}, {} as ToolCallContext, {
      weatherSource: { tool: "nws-api", fetch: async () => weather, validate: validateWeatherReport },
      jobsSource: { tool: "direct-http-job-search", fetch: async () => jobs, validate: validateJobSearchResult },
      now: () => Date.parse(weather.checkedAt),
      log: () => {},
    });
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain("Status: SUCCESS");
    expect(result.text).toContain("**Warehouse Associate** — Acme Co");
    expect(result.text).not.toContain("computer_get_window_state");
  });

  it("keeps the PARTIAL banner when one source fails", async () => {
    const result = await callDailyBriefingTool({}, {} as ToolCallContext, {
      weatherSource: { tool: "nws-api", fetch: async () => weather, validate: validateWeatherReport },
      jobsSource: { tool: "direct-http-job-search", fetch: async () => { throw new BriefingSourceError("feed unavailable", { transient: false }); }, validate: validateJobSearchResult },
      now: () => Date.parse(weather.checkedAt),
      log: () => {},
    });
    expect(result.text.startsWith("[PARTIAL: Job search failed — feed unavailable")).toBe(true);
    expect(result.text).toContain("Status: PARTIAL");
  });

  it("returns FAILED diagnostics when both sources fail and never claims success", async () => {
    const narrator = vi.fn(() => "Everything succeeded!");
    const result = await callDailyBriefingTool({}, {} as ToolCallContext, {
      weatherSource: { tool: "nws-api", fetch: async () => { throw new BriefingSourceError("HTTP 503 from api.weather.gov", { transient: false }); }, validate: validateWeatherReport },
      jobsSource: { tool: "direct-http-job-search", fetch: async () => { throw new BriefingSourceError("HTTP 503 from jobs.example.test", { transient: false }); }, validate: validateJobSearchResult },
      narrator,
      now: () => Date.parse(weather.checkedAt),
      log: () => {},
    });
    expect(narrator).not.toHaveBeenCalled();
    expect(result.text).toContain("FAILED — Daily briefing");
    expect(result.text).not.toContain("Everything succeeded");
    expect(result.text).toContain("step: weather | tool: nws-api");
    expect(result.text).toContain("step: jobs | tool: direct-http-job-search");
  });

  it("routes through callTool using direct HTTP without calling any computer tool", async () => {
    vi.stubEnv("OMB_DAILY_BRIEFING_JOB_FEEDS", "https://jobs.example.test/feed.json");
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith("https://api.weather.gov/points/")) {
        return jsonResponse({ properties: { forecast: "https://api.weather.gov/gridpoints/CLE/1,2/forecast", relativeLocation: { properties: { city: "Elyria", state: "OH" } } } });
      }
      if (url === "https://api.weather.gov/gridpoints/CLE/1,2/forecast") {
        return jsonResponse({ properties: { periods: [{ isDaytime: true, temperature: 35, temperatureUnit: "F", shortForecast: "Sunny" }] } });
      }
      if (url === "https://jobs.example.test/feed.json") {
        return jsonResponse({ listings: [{ title: "Warehouse Associate", company: "Acme Co", link: "https://jobs.example.test/1" }], sourcesChecked: ["Example Jobs"] });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const context = { client: { api: vi.fn(), apiResponse: vi.fn() } } as unknown as ToolCallContext;
    const result = await callTool(DAILY_BRIEFING_TOOL, {}, context);
    expect(result.isError).toBeUndefined();
    expect(result.text).toContain("Status: SUCCESS");
    expect(result.text).toContain("**Warehouse Associate** — Acme Co");
    expect(fetchMock.mock.calls.map(([input]) => String(input)).every((url) => !/computer_get_window_state|get_window_state/u.test(url))).toBe(true);
  });
});
