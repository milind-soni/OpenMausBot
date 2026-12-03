// Account reads for a Grok Build key, on the same HTTP routes `@cursor/sdk` 1.5.3 uses, so no engine has to start:
// the model list and identity (`Cursor.models.list()`, `Cursor.me()`), and the billing period's usage, which the SDK
// reads by trading the key for a short-lived access token. The key and token only ever ride in request headers, and
// no redirect is followed with them.
import type { ModelCatalog } from "../../contracts.ts";

export const GROK_BUILD_API_URL = "https://api.cursor.com";
export const GROK_BUILD_BACKEND_URL = "https://api2.cursor.sh";

export type AccountFetch = (url: string, init: { method?: "GET" | "POST"; headers: Record<string, string>; body?: string; signal: AbortSignal; redirect: "error" }) =>
  Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

const TIMEOUT_MS = 10_000;

export class GrokBuildAccountError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
  /** The key was refused: signed out, revoked or expired. */
  get signedOut(): boolean {
    return this.status === 401;
  }
}

const defaultFetch: AccountFetch = (url, init) => globalThis.fetch(url, init);

async function json(fetchImpl: AccountFetch, url: string, init: { method?: "GET" | "POST"; headers: Record<string, string>; body?: string }): Promise<unknown> {
  let response: Awaited<ReturnType<AccountFetch>>;
  try {
    response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "error" });
  } catch {
    throw new GrokBuildAccountError(0, "Grok Build could not be reached.");
  }
  const text = await response.text().catch(() => "");
  if (!response.ok) throw new GrokBuildAccountError(response.status, response.status === 401 ? "Grok Build refused the saved sign-in." : `Grok Build answered ${response.status}.`);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new GrokBuildAccountError(response.status, "Grok Build sent an answer that could not be read.");
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export interface GrokBuildModel {
  id: string;
  label: string;
}

/** The account's models, in the order the account lists them. */
export async function readGrokBuildModels(apiKey: string, fetchImpl: AccountFetch = defaultFetch): Promise<GrokBuildModel[]> {
  const body = record(await json(fetchImpl, `${GROK_BUILD_API_URL}/v1/models`, { headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" } }));
  const items = Array.isArray(body?.items) ? body.items : [];
  const models: GrokBuildModel[] = [];
  for (const item of items) {
    const entry = record(item);
    const id = typeof entry?.id === "string" ? entry.id.trim() : "";
    if (!id || id.length > 160 || !/^[a-z0-9][a-z0-9._:+-]*$/i.test(id) || models.some((model) => model.id === id)) continue;
    const label = typeof entry?.displayName === "string" && entry.displayName.trim() ? entry.displayName.trim().slice(0, 120) : id;
    models.push({ id, label });
  }
  return models;
}

/** The account's list as the engine's catalog; its default is the bundled default when the account offers it. */
export function catalogFromModels(models: readonly GrokBuildModel[], fallback: ModelCatalog): ModelCatalog {
  if (!models.length) return fallback;
  const known = new Map(fallback.options.map((option) => [option.id, option]));
  return {
    default: models.some((model) => model.id === fallback.default) ? fallback.default : models[0]!.id,
    options: models.map((model) => ({ ...known.get(model.id), id: model.id, label: model.label })),
  };
}

/** The signed-in account's email, when the key belongs to a person. */
export async function readGrokBuildEmail(apiKey: string, fetchImpl: AccountFetch = defaultFetch): Promise<string | undefined> {
  const body = record(await json(fetchImpl, `${GROK_BUILD_API_URL}/v1/me`, { headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" } }));
  return typeof body?.userEmail === "string" && body.userEmail ? body.userEmail : undefined;
}

/** This billing period's usage, as the account's dashboard reports it. */
export async function readGrokBuildUsage(apiKey: string, fetchImpl: AccountFetch = defaultFetch): Promise<unknown> {
  const exchanged = record(await json(fetchImpl, `${GROK_BUILD_BACKEND_URL}/auth/exchange_user_api_key`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: "{}",
  }));
  const token = typeof exchanged?.accessToken === "string" ? exchanged.accessToken : "";
  if (!token) throw new GrokBuildAccountError(0, "Grok Build did not accept the saved sign-in.");
  return json(fetchImpl, `${GROK_BUILD_BACKEND_URL}/aiserver.v1.DashboardService/GetCurrentPeriodUsage`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "connect-protocol-version": "1" },
    body: "{}",
  });
}
