// Account reads for a Grok Build key, on the same HTTP routes `@cursor/sdk` 1.5.3 uses, so no engine has to start:
// the model list and identity (`Cursor.models.list()`, `Cursor.me()`). The key only ever rides in request headers,
// and no redirect is followed with it. MausBot does not read the account's usage: Cursor's dashboard shows it.
import type { ModelCatalog } from "../../contracts.ts";
import { bundledEngineCatalog } from "../../model-manifest/bundled.ts";

export const GROK_BUILD_API_URL = "https://api.cursor.com";

export type AccountFetch = (url: string, init: { method?: "GET" | "POST"; headers: Record<string, string>; body?: string; signal: AbortSignal; redirect: "error" }) =>
  Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

const TIMEOUT_MS = 10_000;

/** The codes Grok Build's servers give an account whose plan cannot run apps like MausBot, as `@cursor/sdk` 1.5.3 names
 * them: `plan_required` from api.cursor.com (403 "[plan_required] Cloud Agent is not available for free users. Please
 * upgrade to Pro."), and the run errors `PRO_USER_ONLY` and `FREE_TIER_UPGRADE_REQUIRED`. */
const PLAN_REFUSALS: ReadonlySet<string> = new Set(["plan_required", "PRO_USER_ONLY", "FREE_TIER_UPGRADE_REQUIRED"]);

/** Whether an error code, or the words of an error that carries none, says the account's plan cannot run this. */
export function refusesPlan(code: unknown, message?: unknown): boolean {
  if (typeof code === "string" && PLAN_REFUSALS.has(code)) return true;
  return typeof message === "string" && /\[plan_required\]|not available for free users/i.test(message);
}

export class GrokBuildAccountError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
  /** The key was refused: signed out, revoked or expired. */
  get signedOut(): boolean {
    return this.status === 401;
  }
  /** The key works, but its account's plan cannot run apps like MausBot. */
  get planRequired(): boolean {
    return refusesPlan(this.code, this.message);
  }
}

/** The code of an error answer: `{ error: { code } }` or `{ code }`. */
function errorCode(text: string): string | undefined {
  try {
    const body = JSON.parse(text) as { code?: unknown; error?: { code?: unknown } } | null;
    const code = body?.error?.code ?? body?.code;
    return typeof code === "string" && code.length <= 80 ? code : undefined;
  } catch {
    return undefined;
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
  if (!response.ok) throw new GrokBuildAccountError(response.status, response.status === 401 ? "Grok Build refused the saved sign-in." : `Grok Build answered ${response.status}.`, errorCode(text));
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

export interface ModelParam {
  id: string;
  value: string;
}

function modelParams(variant: unknown): ModelParam[] | null {
  const list = record(variant)?.params;
  if (!Array.isArray(list)) return null;
  const params: ModelParam[] = [];
  for (const item of list) {
    const param = record(item);
    if (typeof param?.id !== "string" || typeof param.value !== "string") return null;
    params.push({ id: param.id, value: param.value });
  }
  return params;
}

/** A model the account offers both at standard speed and Fast (Composer 2.5): the settings of each. Cursor runs the
 * model id alone at its default speed, so each speed is listed as its own model, the Fast one under `<id>-fast`. */
export function speedVariants(variants: unknown): { standard: ModelParam[]; fast: ModelParam[] } | null {
  if (!Array.isArray(variants)) return null;
  let standard: ModelParam[] | undefined;
  let fast: ModelParam[] | undefined;
  for (const variant of variants) {
    const params = modelParams(variant);
    const speed = params?.find((param) => param.id === "fast")?.value;
    if (speed === "false") standard ??= params!;
    if (speed === "true") fast ??= params!;
  }
  return standard && fast ? { standard, fast } : null;
}

/** The bundled catalog's name for this model's Fast choice, when it has one. The live list can name only the
 * standard variant while upstream still bills id-only requests as Fast, so the picker and the selection map fall
 * back to it. */
export function bundledFastLabel(id: string): string | null {
  return bundledEngineCatalog("grokBuild").options.find((option) => option.id === `${id}-fast`)?.label ?? null;
}

/** The settings of a model's only variant when it is explicitly standard speed: the live list can name only the
 * standard choice while upstream still bills an id-only request as Fast (Composer 2.5). */
export function standardOnlyParams(variants: unknown): ModelParam[] | null {
  if (!Array.isArray(variants) || variants.length !== 1) return null;
  const params = modelParams(variants[0]);
  const speed = params?.find((param) => param.id === "fast")?.value;
  return speed === "false" ? params! : null;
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
    const fastId = `${id}-fast`;
    const offersBoth = speedVariants(entry?.variants) !== null;
    const onlyStandard = standardOnlyParams(entry?.variants) !== null;
    const fastLabel = offersBoth ? `${label} Fast` : onlyStandard ? bundledFastLabel(id) : null;
    if (fastLabel && !id.endsWith("-fast") && !models.some((model) => model.id === fastId) && !items.some((other) => record(other)?.id === fastId)) {
      models.push({ id: fastId, label: fastLabel });
    }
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
