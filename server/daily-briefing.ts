// Deterministic, headless-safe daily briefing sources. Weather and jobs use direct HTTP only, validate every payload
// before it can count as a completed step, retry transient failures a bounded number of times, and report PARTIAL or
// FAILED results from code rather than from model prose.

export const ELYRIA_LOCATION: BriefingLocation = Object.freeze({
  label: "Elyria, Ohio 44035",
  latitude: 41.3684,
  longitude: -82.1077,
  zip: "44035",
});

export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_RETRIES = 2;
export const DEFAULT_RETRY_DELAY_MS = 500;
export const MAX_RETRY_DELAY_MS = 10_000;
export const MAX_ERROR_CHARS = 300;

export interface BriefingLocation {
  label: string;
  latitude: number;
  longitude: number;
  zip?: string;
}

export interface WeatherReport {
  location: string;
  temperatureF: number;
  conditions: string;
  sourceUrl: string;
  checkedAt: string;
  highF?: number;
  lowF?: number;
  precipitationChance?: string;
  wind?: string;
}

export interface JobListing {
  title: string;
  company: string;
  link: string;
  location?: string;
  pay?: string;
  posted?: string;
  source?: string;
}

export interface JobSearchResult {
  listings: JobListing[];
  zeroResults?: boolean;
  sourcesChecked?: string[];
}

export type BriefingStepName = "weather" | "jobs";
export type BriefingStatus = "SUCCESS" | "PARTIAL" | "FAILED";

export interface BriefingStepStatus {
  step: BriefingStepName;
  tool: string;
  status: "ok" | "failed";
  attempts: number;
  retries: number;
  durationMs: number;
  error?: string;
}

export interface DailyBriefingRun {
  status: BriefingStatus;
  generatedAt: string;
  location: string;
  steps: Record<BriefingStepName, BriefingStepStatus>;
  weather?: WeatherReport;
  jobs?: JobSearchResult;
  output: string;
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

export interface BriefingSource<T> {
  tool: string;
  fetch: () => Promise<unknown>;
  validate: (value: unknown) => ValidationResult<T>;
}

export interface BriefingLogEntry {
  event: "briefing.step";
  step: BriefingStepName;
  tool: string;
  status: "ok" | "failed" | "retry";
  attempt: number;
  retries: number;
  maxRetries: number;
  error?: string;
  durationMs: number;
}

export interface DailyBriefingOptions {
  location?: BriefingLocation;
  weatherSource?: BriefingSource<WeatherReport>;
  jobsSource?: BriefingSource<JobSearchResult>;
  retries?: number;
  retryDelayMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  jobFeeds?: string[];
  log?: (entry: BriefingLogEntry) => void;
  narrator?: (input: { status: Exclude<BriefingStatus, "FAILED">; weather?: WeatherReport; jobs?: JobSearchResult; failed?: "weather" | "jobs"; reason?: string }) => Promise<string> | string;
}

export class BriefingSourceError extends Error {
  readonly transient: boolean;
  readonly status?: number;
  readonly retryAfterMs?: number;

  constructor(message: string, options: { transient: boolean; status?: number; retryAfterMs?: number }) {
    super(message);
    this.name = "BriefingSourceError";
    this.transient = options.transient;
    if (options.status !== undefined) this.status = options.status;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function optionalString(value: unknown): string | undefined {
  return nonEmpty(value) ? value.trim() : undefined;
}

export function isHttpUrl(value: unknown): value is string {
  if (!nonEmpty(value)) return false;
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function validateWeatherReport(value: unknown): ValidationResult<WeatherReport> {
  if (!isRecord(value)) return { ok: false, error: "weather payload is missing or not an object" };
  if (!nonEmpty(value.location)) return { ok: false, error: "weather payload is missing location" };
  if (!finiteNumber(value.temperatureF) || value.temperatureF <= -150 || value.temperatureF >= 200) {
    return { ok: false, error: "weather payload is missing a valid temperatureF" };
  }
  if (!nonEmpty(value.conditions)) return { ok: false, error: "weather payload is missing conditions" };
  if (!isHttpUrl(value.sourceUrl)) return { ok: false, error: "weather payload is missing a valid http(s) sourceUrl" };
  if (!nonEmpty(value.checkedAt)) return { ok: false, error: "weather payload is missing checkedAt" };
  if (value.highF !== undefined && !finiteNumber(value.highF)) return { ok: false, error: "weather payload has an invalid highF" };
  if (value.lowF !== undefined && !finiteNumber(value.lowF)) return { ok: false, error: "weather payload has an invalid lowF" };
  const report: WeatherReport = {
    location: value.location.trim(),
    temperatureF: value.temperatureF,
    conditions: value.conditions.trim(),
    sourceUrl: value.sourceUrl.trim(),
    checkedAt: value.checkedAt.trim(),
  };
  if (finiteNumber(value.highF)) report.highF = value.highF;
  if (finiteNumber(value.lowF)) report.lowF = value.lowF;
  if (nonEmpty(value.precipitationChance)) report.precipitationChance = value.precipitationChance.trim();
  if (nonEmpty(value.wind)) report.wind = value.wind.trim();
  return { ok: true, value: report };
}

function normalizeListing(value: unknown, index: number): ValidationResult<JobListing> {
  if (!isRecord(value)) return { ok: false, error: `job listing at index ${index} is not an object` };
  if (!nonEmpty(value.title)) return { ok: false, error: `job listing at index ${index} is missing title` };
  if (!nonEmpty(value.company)) return { ok: false, error: `job listing at index ${index} is missing company` };
  if (!isHttpUrl(value.link)) return { ok: false, error: `job listing at index ${index} is missing a valid http(s) link` };
  const listing: JobListing = {
    title: value.title.trim(),
    company: value.company.trim(),
    link: value.link.trim(),
  };
  if (nonEmpty(value.location)) listing.location = value.location.trim();
  if (nonEmpty(value.pay)) listing.pay = value.pay.trim();
  if (nonEmpty(value.posted)) listing.posted = value.posted.trim();
  if (nonEmpty(value.source)) listing.source = value.source.trim();
  return { ok: true, value: listing };
}

export function validateJobSearchResult(value: unknown): ValidationResult<JobSearchResult> {
  let entries: unknown[];
  let explicitZero = false;
  let sourcesChecked: string[] | undefined;
  if (Array.isArray(value)) {
    entries = value;
  } else if (isRecord(value)) {
    explicitZero = value.zeroResults === true || value.zero_results === true;
    if (Array.isArray(value.listings)) entries = value.listings;
    else if (explicitZero) entries = [];
    else return { ok: false, error: "job search payload is missing a listings array" };
    if (Array.isArray(value.sourcesChecked)) {
      const names = value.sourcesChecked.filter(nonEmpty).map((name) => name.trim());
      if (names.length) sourcesChecked = names;
    }
  } else {
    return { ok: false, error: "job search payload is missing or not an array or object" };
  }
  if (entries.length === 0) {
    if (!explicitZero) return { ok: false, error: "job search returned an empty list without an explicit zero-results response" };
    return { ok: true, value: { listings: [], zeroResults: true, ...(sourcesChecked ? { sourcesChecked } : {}) } };
  }
  const listings: JobListing[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const checked = normalizeListing(entries[index], index);
    if (!checked.ok) return { ok: false, error: checked.error };
    listings.push(checked.value);
  }
  return { ok: true, value: { listings, zeroResults: false, ...(sourcesChecked ? { sourcesChecked } : {}) } };
}

function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const text = raw.replace(/\s+/g, " ").trim() || "unknown error";
  return text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS - 1)}…` : text;
}

function isTransient(error: unknown): boolean {
  if (error instanceof BriefingSourceError) return error.transient;
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return true;
    const code = (error as { code?: unknown; cause?: { code?: unknown } }).code ?? (error as { cause?: { code?: unknown } }).cause?.code;
    if (typeof code === "string" && /^(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_)/u.test(code)) return true;
  }
  return false;
}

function retryAfterMs(headers: Headers): number | undefined {
  const raw = headers.get("retry-after");
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1_000, MAX_RETRY_DELAY_MS);
  const date = Date.parse(raw);
  if (Number.isFinite(date)) return Math.min(Math.max(0, date - Date.now()), MAX_RETRY_DELAY_MS);
  return undefined;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "unknown host";
  }
}

export interface RequestJsonOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export async function requestJson(url: string, options: RequestJsonOptions = {}): Promise<unknown> {
  const fetchImpl = options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const host = hostOf(url);
  let response: Response;
  try {
    response = await fetchImpl(url, { headers: options.headers, signal, redirect: "follow" });
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      throw new BriefingSourceError(`request to ${host} timed out after ${timeoutMs} ms`, { transient: true });
    }
    throw new BriefingSourceError(`request to ${host} failed: ${errorText(error)}`, { transient: true });
  }
  if (!response.ok) {
    const transient = response.status === 408 || response.status === 429 || response.status >= 500;
    throw new BriefingSourceError(`HTTP ${response.status} from ${host}`, {
      transient,
      status: response.status,
      retryAfterMs: retryAfterMs(response.headers),
    });
  }
  try {
    return await response.json();
  } catch {
    throw new BriefingSourceError(`invalid JSON from ${host}`, { transient: false, status: response.status });
  }
}

function recordOf(value: unknown, key: string): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const next = value[key];
  return isRecord(next) ? next : undefined;
}

function weatherSourceFrom(options: DailyBriefingOptions): BriefingSource<WeatherReport> {
  const location = options.location ?? ELYRIA_LOCATION;
  const fetchImpl = options.fetchImpl;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const headers = { "User-Agent": "OpenMausBot-daily-briefing/1.0 (NWS API client)", Accept: "application/geo+json, application/json" };
  return {
    tool: "nws-api",
    async fetch() {
      const pointsUrl = `https://api.weather.gov/points/${location.latitude.toFixed(4)},${location.longitude.toFixed(4)}`;
      const points = await requestJson(pointsUrl, { fetchImpl, timeoutMs, headers });
      const properties = recordOf(points, "properties");
      const forecastUrl = properties?.forecast;
      if (!isHttpUrl(forecastUrl)) throw new BriefingSourceError("NWS points response is missing a forecast URL", { transient: false });
      const relative = recordOf(properties?.relativeLocation, "properties");
      const city = optionalString(relative?.city);
      const state = optionalString(relative?.state);
      const locationText = city && state ? `${city}, ${state}` : location.label;
      const forecast = await requestJson(forecastUrl, { fetchImpl, timeoutMs, headers });
      const periods = recordOf(forecast, "properties")?.periods;
      if (!Array.isArray(periods) || periods.length === 0) {
        throw new BriefingSourceError("NWS forecast response has no forecast periods", { transient: false });
      }
      const period = periods[0];
      if (!isRecord(period)) throw new BriefingSourceError("NWS forecast period is not an object", { transient: false });
      const temperature = period.temperature;
      if (!finiteNumber(temperature)) throw new BriefingSourceError("NWS forecast period is missing temperature", { transient: false });
      const temperatureF = period.temperatureUnit === "C" ? temperature * 9 / 5 + 32 : temperature;
      const conditions = period.shortForecast;
      if (!nonEmpty(conditions)) throw new BriefingSourceError("NWS forecast period is missing conditions", { transient: false });
      const firstOf = (daytime: boolean) => {
        const match = periods.find((candidate) => isRecord(candidate) && candidate.isDaytime === daytime && finiteNumber(candidate.temperature));
        return match && isRecord(match) ? (match.temperatureUnit === "C" ? (match.temperature as number) * 9 / 5 + 32 : match.temperature as number) : undefined;
      };
      const probability = isRecord(period.probabilityOfPrecipitation) ? period.probabilityOfPrecipitation.value : undefined;
      const precipValue = finiteNumber(probability) ? probability : undefined;
      const windDirection = optionalString(period.windDirection);
      const windSpeed = optionalString(period.windSpeed);
      const report: WeatherReport = {
        location: locationText,
        temperatureF: Math.round(temperatureF * 10) / 10,
        conditions: conditions.trim(),
        sourceUrl: forecastUrl,
        checkedAt: new Date(now()).toISOString(),
      };
      const highF = firstOf(true);
      const lowF = firstOf(false);
      if (finiteNumber(highF)) report.highF = Math.round(highF * 10) / 10;
      if (finiteNumber(lowF)) report.lowF = Math.round(lowF * 10) / 10;
      if (finiteNumber(precipValue)) report.precipitationChance = `${precipValue}%`;
      if (windSpeed || windDirection) report.wind = [windSpeed, windDirection].filter(Boolean).join(" ");
      return report;
    },
    validate: validateWeatherReport,
  };
}

function pickString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (nonEmpty(value)) return value.trim();
  }
  return undefined;
}

function normalizeFeedListing(raw: unknown, fallbackSource: string): unknown {
  if (!isRecord(raw)) return raw;
  const title = pickString(raw, ["title", "job_title", "jobTitle", "name", "position"]);
  const company = pickString(raw, ["company", "employer", "company_name", "companyName", "organization"]);
  const link = pickString(raw, ["link", "url", "apply_url", "applyUrl", "html_url", "redirect_url", "application_url"]);
  const listing: Record<string, unknown> = {
    title,
    company,
    link,
  };
  const location = pickString(raw, ["location", "location_text", "where", "city"]);
  const pay = pickString(raw, ["pay", "salary", "pay_text", "salary_text", "compensation"]);
  const posted = pickString(raw, ["posted", "posted_at", "postedAt", "date", "created", "publication_date", "published"]);
  const source = pickString(raw, ["source", "source_name", "board"]) ?? fallbackSource;
  if (location) listing.location = location;
  if (pay) listing.pay = pay;
  if (posted) listing.posted = posted;
  if (source) listing.source = source;
  return listing;
}

function normalizeFeedPayload(raw: unknown, feedUrl: string): JobSearchResult {
  const source = hostOf(feedUrl);
  if (Array.isArray(raw)) {
    return { listings: raw.map((item) => normalizeFeedListing(item, source)) as JobListing[] };
  }
  if (isRecord(raw)) {
    const zero = raw.zeroResults === true || raw.zero_results === true;
    const entries = Array.isArray(raw.listings) ? raw.listings
      : Array.isArray(raw.jobs) ? raw.jobs
      : Array.isArray(raw.results) ? raw.results
      : Array.isArray(raw.data) ? raw.data
      : zero ? [] : undefined;
    if (entries === undefined) throw new BriefingSourceError(`job feed ${source} is missing a listings array`, { transient: false });
    return {
      listings: entries.map((item) => normalizeFeedListing(item, source)) as JobListing[],
      ...(zero ? { zeroResults: true } : {}),
      sourcesChecked: [source],
    };
  }
  throw new BriefingSourceError(`job feed ${source} returned an invalid payload`, { transient: false });
}

function splitList(value: string | undefined): string[] {
  return (value ?? "").split(",").map((part) => part.trim()).filter(Boolean);
}

const DEFAULT_JOB_KEYWORDS = ["warehouse", "manufacturing", "customer service", "healthcare", "maintenance", "driver"];

async function careerOneStopListings(env: NodeJS.ProcessEnv, location: BriefingLocation, options: DailyBriefingOptions): Promise<JobSearchResult> {
  const userId = env.CAREERONESTOP_USER_ID?.trim();
  const token = env.CAREERONESTOP_TOKEN?.trim();
  if (!userId || !token) throw new BriefingSourceError("CareerOneStop is not configured", { transient: false });
  const keywords = splitList(env.OMB_DAILY_BRIEFING_JOB_KEYWORDS).slice(0, 10);
  const list = keywords.length ? keywords : DEFAULT_JOB_KEYWORDS;
  const zip = location.zip ?? ELYRIA_LOCATION.zip!;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  const listings: JobListing[] = [];
  for (const keyword of list) {
    const url = `https://api.careeronestop.org/v2/jobsearch/${encodeURIComponent(userId)}/${encodeURIComponent(keyword)}/${encodeURIComponent(zip)}/20/acquisitiondate/DESC/0/50/7?enableJobDescriptionSnippet=false&enableMetaData=true&showFilters=false`;
    const payload = await requestJson(url, { fetchImpl: options.fetchImpl, timeoutMs, headers });
    const jobs = isRecord(payload) ? payload.Jobs : undefined;
    if (jobs !== undefined && !Array.isArray(jobs)) throw new BriefingSourceError("CareerOneStop returned an invalid Jobs list", { transient: false });
    for (const job of Array.isArray(jobs) ? jobs : []) {
      if (!isRecord(job)) continue;
      const listing: JobListing = {
        title: String(job.JobTitle ?? "").trim(),
        company: String(job.Company ?? "").trim(),
        link: String(job.URL ?? "").trim(),
        source: "CareerOneStop / OhioMeansJobs",
      };
      if (nonEmpty(job.Location)) listing.location = job.Location.trim();
      if (nonEmpty(job.AcquisitionDate)) listing.posted = job.AcquisitionDate.trim();
      listings.push(listing);
    }
  }
  return { listings, zeroResults: listings.length === 0, sourcesChecked: ["CareerOneStop / OhioMeansJobs"] };
}

async function usaJobsListings(env: NodeJS.ProcessEnv, location: BriefingLocation, options: DailyBriefingOptions): Promise<JobSearchResult> {
  const key = env.USAJOBS_API_KEY?.trim();
  const email = env.USAJOBS_EMAIL?.trim();
  if (!key || !email) throw new BriefingSourceError("USAJOBS is not configured", { transient: false });
  const zip = location.zip ?? ELYRIA_LOCATION.zip!;
  const url = `https://data.usajobs.gov/api/search?${new URLSearchParams({ LocationName: zip, Radius: "20", ResultsPerPage: "100", DatePosted: "1" }).toString()}`;
  const payload = await requestJson(url, {
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    headers: { Host: "data.usajobs.gov", "User-Agent": email, "Authorization-Key": key, Accept: "application/json" },
  });
  const resultItems = isRecord(payload) && isRecord(payload.SearchResult) && Array.isArray(payload.SearchResult.SearchResultItems)
    ? payload.SearchResult.SearchResultItems
    : undefined;
  if (!resultItems) throw new BriefingSourceError("USAJOBS returned an invalid payload", { transient: false });
  const listings: JobListing[] = [];
  for (const item of resultItems) {
    if (!isRecord(item)) continue;
    const descriptor = recordOf(item, "MatchedObjectDescriptor");
    if (!descriptor) continue;
    const stations = Array.isArray(descriptor.PositionLocation) ? descriptor.PositionLocation : [];
    const station = stations.find(isRecord);
    const listing: JobListing = {
      title: String(descriptor.PositionTitle ?? "").trim(),
      company: String(descriptor.OrganizationName ?? "").trim(),
      link: String(descriptor.PositionURI ?? "").trim(),
      source: "USAJOBS",
    };
    if (station && nonEmpty(station.LocationName)) listing.location = station.LocationName.trim();
    if (nonEmpty(descriptor.PublicationStartDate)) listing.posted = descriptor.PublicationStartDate.trim();
    const remuneration = Array.isArray(descriptor.PositionRemuneration) && isRecord(descriptor.PositionRemuneration[0]) ? descriptor.PositionRemuneration[0] : undefined;
    if (remuneration) {
      const min = optionalString(remuneration.MinimumRange);
      const max = optionalString(remuneration.MaximumRange);
      const interval = optionalString(remuneration.RateIntervalCode);
      if (min || max) listing.pay = [min, max].filter(Boolean).join(" – ") + (interval ? ` (${interval})` : "");
    }
    listings.push(listing);
  }
  return { listings, zeroResults: listings.length === 0, sourcesChecked: ["USAJOBS"] };
}

async function adzunaListings(env: NodeJS.ProcessEnv, location: BriefingLocation, options: DailyBriefingOptions): Promise<JobSearchResult> {
  const appId = env.ADZUNA_APP_ID?.trim();
  const appKey = env.ADZUNA_APP_KEY?.trim();
  if (!appId || !appKey) throw new BriefingSourceError("Adzuna is not configured", { transient: false });
  const params = new URLSearchParams({
    app_id: appId,
    app_key: appKey,
    results_per_page: "50",
    max_days_old: "1",
    sort_by: "date",
    where: location.label,
  });
  const url = `https://api.adzuna.com/v1/api/jobs/us/search/1?${params.toString()}`;
  const payload = await requestJson(url, { fetchImpl: options.fetchImpl, timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS, headers: { Accept: "application/json" } });
  if (!isRecord(payload) || !Array.isArray(payload.results)) throw new BriefingSourceError("Adzuna returned an invalid payload", { transient: false });
  const listings: JobListing[] = [];
  for (const raw of payload.results) {
    if (!isRecord(raw)) continue;
    const company = recordOf(raw, "company");
    const locationRaw = recordOf(raw, "location");
    const listing: JobListing = {
      title: String(raw.title ?? "").trim(),
      company: String(company?.display_name ?? "").trim(),
      link: String(raw.redirect_url ?? "").trim(),
      source: "Adzuna",
    };
    if (nonEmpty(locationRaw?.display_name)) listing.location = (locationRaw!.display_name as string).trim();
    if (nonEmpty(raw.created)) listing.posted = raw.created.trim();
    const min = typeof raw.salary_min === "number" ? raw.salary_min : undefined;
    const max = typeof raw.salary_max === "number" ? raw.salary_max : undefined;
    if (min !== undefined || max !== undefined) listing.pay = [min, max].filter((n) => n !== undefined).join(" – ");
    listings.push(listing);
  }
  return { listings, zeroResults: listings.length === 0, sourcesChecked: ["Adzuna"] };
}

function jobsSourceFrom(options: DailyBriefingOptions): BriefingSource<JobSearchResult> {
  const env = options.env ?? process.env;
  const location = options.location ?? ELYRIA_LOCATION;
  return {
    tool: "direct-http-job-search",
    async fetch() {
      const feeds = options.jobFeeds ?? splitList(env.OMB_DAILY_BRIEFING_JOB_FEEDS);
      const runners: Array<{ name: string; run: () => Promise<JobSearchResult> }> = feeds.map((feed) => ({
        name: hostOf(feed),
        run: async () => normalizeFeedPayload(await requestJson(feed, { fetchImpl: options.fetchImpl, timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS, headers: { Accept: "application/json" } }), feed),
      }));
      if (env.CAREERONESTOP_USER_ID && env.CAREERONESTOP_TOKEN) runners.push({ name: "CareerOneStop", run: () => careerOneStopListings(env, location, options) });
      if (env.USAJOBS_API_KEY && env.USAJOBS_EMAIL) runners.push({ name: "USAJOBS", run: () => usaJobsListings(env, location, options) });
      if (env.ADZUNA_APP_ID && env.ADZUNA_APP_KEY) runners.push({ name: "Adzuna", run: () => adzunaListings(env, location, options) });
      if (runners.length === 0) {
        throw new BriefingSourceError("no headless job source configured (set OMB_DAILY_BRIEFING_JOB_FEEDS or CareerOneStop, USAJOBS or Adzuna credentials)", { transient: false });
      }
      const settled = await Promise.allSettled(runners.map((runner) => runner.run()));
      const failures: string[] = [];
      const listings: JobListing[] = [];
      const sourcesChecked: string[] = [];
      let allZero = true;
      for (let index = 0; index < settled.length; index += 1) {
        const result = settled[index]!;
        if (result.status === "rejected") {
          const error = result.reason;
          const message = error instanceof BriefingSourceError ? error.message : errorText(error);
          failures.push(`${runners[index]!.name}: ${message}`);
          continue;
        }
        listings.push(...result.value.listings);
        if (result.value.listings.length > 0 || result.value.zeroResults !== true) allZero = false;
        for (const source of result.value.sourcesChecked ?? [runners[index]!.name]) if (!sourcesChecked.includes(source)) sourcesChecked.push(source);
      }
      if (failures.length) {
        const transient = settled.some((result) => result.status === "rejected" && isTransient(result.reason));
        throw new BriefingSourceError(failures.join("; "), { transient });
      }
      return { listings, zeroResults: allZero, sourcesChecked };
    },
    validate: validateJobSearchResult,
  };
}

export function defaultWeatherSource(options: DailyBriefingOptions = {}): BriefingSource<WeatherReport> {
  return weatherSourceFrom(options);
}

export function defaultJobsSource(options: DailyBriefingOptions = {}): BriefingSource<JobSearchResult> {
  return jobsSourceFrom(options);
}

interface StepOutcome<T> {
  status: BriefingStepStatus;
  value?: T;
}

async function runStep<T>(
  step: BriefingStepName,
  source: BriefingSource<T>,
  options: DailyBriefingOptions,
): Promise<StepOutcome<T>> {
  const maxRetries = Math.max(0, Math.floor(options.retries ?? DEFAULT_RETRIES));
  const baseDelay = Math.max(0, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const startedAt = now();
  let attempts = 0;
  let lastError = "";
  for (;;) {
    attempts += 1;
    try {
      const raw = await source.fetch();
      const checked = source.validate(raw);
      if (!checked.ok) {
        lastError = `invalid payload: ${checked.error}`;
        const durationMs = Math.max(0, now() - startedAt);
        log({ event: "briefing.step", step, tool: source.tool, status: "failed", attempt: attempts, retries: attempts - 1, maxRetries, error: lastError, durationMs });
        return { status: { step, tool: source.tool, status: "failed", attempts, retries: attempts - 1, durationMs, error: lastError } };
      }
      const durationMs = Math.max(0, now() - startedAt);
      log({ event: "briefing.step", step, tool: source.tool, status: "ok", attempt: attempts, retries: attempts - 1, maxRetries, durationMs });
      return { status: { step, tool: source.tool, status: "ok", attempts, retries: attempts - 1, durationMs }, value: checked.value };
    } catch (error) {
      lastError = errorText(error);
      const durationMs = Math.max(0, now() - startedAt);
      log({ event: "briefing.step", step, tool: source.tool, status: "failed", attempt: attempts, retries: attempts - 1, maxRetries, error: lastError, durationMs });
      if (!isTransient(error) || attempts > maxRetries) {
        return { status: { step, tool: source.tool, status: "failed", attempts, retries: attempts - 1, durationMs, error: lastError } };
      }
      const retryAfter = error instanceof BriefingSourceError ? error.retryAfterMs : undefined;
      const delayMs = Math.min(MAX_RETRY_DELAY_MS, Math.max(baseDelay * 2 ** (attempts - 1), retryAfter ?? 0));
      log({ event: "briefing.step", step, tool: source.tool, status: "retry", attempt: attempts, retries: attempts - 1, maxRetries, error: lastError, durationMs });
      if (delayMs > 0) await sleep(delayMs);
    }
  }
}

function formatWeatherSection(report: WeatherReport): string {
  const lines = [
    "## Elyria weather",
    `- Location: ${report.location}`,
    `- Conditions: ${report.temperatureF}°F, ${report.conditions}`,
  ];
  if (report.highF !== undefined || report.lowF !== undefined) {
    lines.push(`- High / low: ${report.highF !== undefined ? `${report.highF}°F` : "not provided"} / ${report.lowF !== undefined ? `${report.lowF}°F` : "not provided"}`);
  }
  if (report.precipitationChance) lines.push(`- Precipitation: ${report.precipitationChance}`);
  if (report.wind) lines.push(`- Wind: ${report.wind}`);
  lines.push(`- Checked: ${report.checkedAt}`);
  lines.push(`- Source: ${report.sourceUrl}`);
  return lines.join("\n");
}

function formatJobsSection(result: JobSearchResult): string {
  const lines = ["## Local job openings"];
  if (result.listings.length === 0) {
    lines.push("No jobs met the criteria in this window.");
    if (result.sourcesChecked?.length) lines.push(`Sources checked: ${result.sourcesChecked.join(", ")}`);
    return lines.join("\n");
  }
  for (const listing of result.listings) {
    lines.push(`- **${listing.title}** — ${listing.company}`);
    if (listing.location) lines.push(`  - Location: ${listing.location}`);
    if (listing.pay) lines.push(`  - Pay: ${listing.pay}`);
    if (listing.posted) lines.push(`  - Posted: ${listing.posted}`);
    lines.push(`  - Link: ${listing.link}`);
    if (listing.source) lines.push(`  - Source: ${listing.source}`);
  }
  if (result.sourcesChecked?.length) lines.push(`Sources checked: ${result.sourcesChecked.join(", ")}`);
  return lines.join("\n");
}

function stepLabel(step: BriefingStepName): string {
  return step === "weather" ? "Weather report" : "Job search";
}

function failureReason(status: BriefingStepStatus): string {
  return `${status.error ?? "step failed"} (tool: ${status.tool}, retries: ${status.retries})`;
}

function formatFailed(run: Omit<DailyBriefingRun, "output">): string {
  const lines = [
    `FAILED — Daily briefing for ${run.location}`,
    "No briefing was generated because no source passed validation.",
    `Generated: ${run.generatedAt}`,
    "",
    "Diagnostics:",
  ];
  for (const step of ["weather", "jobs"] as const) {
    const status = run.steps[step];
    lines.push(`- step: ${step} | tool: ${status.tool} | status: ${status.status} | retries: ${status.retries} | attempts: ${status.attempts} | error: ${status.error ?? "unknown"}`);
  }
  lines.push("", "Structured diagnostics:", JSON.stringify({ status: run.status, generatedAt: run.generatedAt, location: run.location, steps: run.steps }, null, 2));
  return lines.join("\n");
}

function deterministicBody(weather: WeatherReport | undefined, jobs: JobSearchResult | undefined): string {
  const sections: string[] = [];
  if (weather) sections.push(formatWeatherSection(weather));
  if (jobs) sections.push(formatJobsSection(jobs));
  return sections.join("\n\n");
}

export async function runDailyBriefing(options: DailyBriefingOptions = {}): Promise<DailyBriefingRun> {
  const location = options.location ?? ELYRIA_LOCATION;
  const weather = options.weatherSource ?? defaultWeatherSource(options);
  const jobs = options.jobsSource ?? defaultJobsSource(options);
  const now = options.now ?? Date.now;
  const generatedAt = new Date(now()).toISOString();
  const [weatherOutcome, jobsOutcome] = await Promise.all([runStep("weather", weather, options), runStep("jobs", jobs, options)]);
  const steps = { weather: weatherOutcome.status, jobs: jobsOutcome.status };
  const weatherOk = weatherOutcome.status.status === "ok";
  const jobsOk = jobsOutcome.status.status === "ok";
  const status: BriefingStatus = weatherOk && jobsOk ? "SUCCESS" : weatherOk || jobsOk ? "PARTIAL" : "FAILED";
  const base: Omit<DailyBriefingRun, "output"> = {
    status,
    generatedAt,
    location: location.label,
    steps,
    ...(weatherOk && weatherOutcome.value ? { weather: weatherOutcome.value } : {}),
    ...(jobsOk && jobsOutcome.value ? { jobs: jobsOutcome.value } : {}),
  };
  if (status === "FAILED") return { ...base, output: formatFailed(base) };

  const failed = weatherOk ? "jobs" : "weather";
  const failedStatus = weatherOk ? steps.jobs : steps.weather;
  const banner = status === "PARTIAL" ? `[PARTIAL: ${stepLabel(failed)} failed — ${failureReason(failedStatus)}]` : "";
  let body = deterministicBody(base.weather, base.jobs);
  if (options.narrator) {
    try {
      const narrated = (await options.narrator({
        status: status as Exclude<BriefingStatus, "FAILED">,
        ...(base.weather ? { weather: base.weather } : {}),
        ...(base.jobs ? { jobs: base.jobs } : {}),
        ...(status === "PARTIAL" ? { failed, reason: failureReason(failedStatus) } : {}),
      })).trim();
      if (narrated) body = narrated;
    } catch {
      body = deterministicBody(base.weather, base.jobs);
    }
  }
  const header = `Daily briefing for ${location.label} — ${generatedAt} — Status: ${status}`;
  const output = [banner, header, body].filter(Boolean).join("\n\n");
  return { ...base, output };
}
