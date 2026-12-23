// What an OpenRouter image model accepts, from OpenRouter's public catalog
// (https://openrouter.ai/api/v1/images/models, no key needed). The app used to offer one shape
// and nothing else; the catalog gives each model its own shapes, resolution tiers and file types.
// Read once an hour; a failed read keeps the last one, and with none the assumed set is used.
export interface ImageCapabilities {
  /** Undefined when the catalog omitted the parameter: OpenRouter decides instead of refusing locally. */
  aspect: readonly string[] | undefined;
  resolution: readonly string[] | undefined;
  outputFormat: readonly string[] | undefined;
  /** The most reference images it takes; null when the catalog does not say. */
  maxReferences: number | null;
  /** Raw `supported_parameters` map from the catalog when available. */
  parameters?: Record<string, unknown>;
}

/** The shapes the fixed-size providers (OpenAI, Gemini, xAI, ModelGo) map; OpenRouter decides its own. */
export const BASE_ASPECTS: readonly string[] = ["1:1", "16:9", "9:16"];

const CATALOG_URL = "https://openrouter.ai/api/v1/images/models";
const CATALOG_TTL_MS = 60 * 60_000;
/** A failed read waits this long instead of being retried by every request. */
const CATALOG_RETRY_MS = 5 * 60_000;
const CATALOG_TIMEOUT_MS = 10_000;

let catalog: { at: number; models: Map<string, ImageCapabilities> } | null = null;
let retryAt = 0;

function listed(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  const list = (value as { values?: unknown } | null)?.values;
  return Array.isArray(list) ? list.filter((each): each is string => typeof each === "string") : [];
}

export function parseImageCatalog(answer: unknown): Map<string, ImageCapabilities> {
  const models = new Map<string, ImageCapabilities>();
  const data = (answer as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return models;
  for (const entry of data) {
    const id = (entry as { id?: unknown } | null)?.id;
    if (typeof id !== "string") continue;
    const parameters = (entry as { supported_parameters?: unknown }).supported_parameters as Record<string, unknown> | undefined;
    const references = parameters?.input_references as { max?: unknown } | undefined;
    models.set(id, {
      aspect: listed(parameters?.aspect_ratio),
      resolution: listed(parameters?.resolution),
      outputFormat: listed(parameters?.output_format),
      maxReferences: typeof references?.max === "number" ? references.max : null,
      ...(parameters && { parameters }),
    });
  }
  return models;
}

/** `model`'s capabilities, or null when the catalog does not know it (or cannot be read). `signal` stops a read
 * the caller no longer needs; the last good catalog stays and a failed read waits before another. */
export async function openrouterImageCapabilities(model: string, fetchImpl: typeof fetch = fetch, signal?: AbortSignal): Promise<ImageCapabilities | null> {
  const due = !catalog || Date.now() - catalog.at > CATALOG_TTL_MS;
  if (due && Date.now() >= retryAt) {
    try {
      const timeout = AbortSignal.timeout(CATALOG_TIMEOUT_MS);
      const response = await fetchImpl(CATALOG_URL, { signal: signal ? AbortSignal.any([timeout, signal]) : timeout });
      if (response.ok) catalog = { at: Date.now(), models: parseImageCatalog(await response.json()) };
      else retryAt = Date.now() + CATALOG_RETRY_MS;
    } catch {
      if (!signal?.aborted) retryAt = Date.now() + CATALOG_RETRY_MS;
    }
  }
  return catalog?.models.get(model) ?? null;
}

/** For tests: the catalog is kept for an hour. */
export function clearImageCatalogCache(): void {
  catalog = null;
  retryAt = 0;
}

/** Why the model cannot make this image, in words a bot can act on; null when it can. Values are exact.
 * Unknown capabilities (null) or omitted parameter lists (undefined) refuse nothing: OpenRouter clamps or rejects them itself. */
export function capabilitiesProblem(capabilities: ImageCapabilities | null, asked: { aspect?: string; resolution?: string; outputFormat?: string; references?: number }): string | null {
  if (!capabilities) return null;
  const refusal = (name: string, asked: string, allowed: readonly string[], takes: string) =>
    allowed.length ? `This model does not take the ${name} ${asked}. It takes: ${allowed.join(", ")}.` : `This model takes no ${takes}; leave it out.`;
  if (asked.aspect && capabilities.aspect !== undefined && !capabilities.aspect.includes(asked.aspect)) return refusal("shape", asked.aspect, capabilities.aspect, "shape choice");
  if (asked.resolution && capabilities.resolution !== undefined && !capabilities.resolution.includes(asked.resolution)) return refusal("resolution", asked.resolution, capabilities.resolution, "resolution choice");
  if (asked.outputFormat && capabilities.outputFormat !== undefined && !capabilities.outputFormat.includes(asked.outputFormat)) return refusal("file type", asked.outputFormat, capabilities.outputFormat, "file type choice");
  if (asked.references !== undefined && capabilities.maxReferences !== null && asked.references > capabilities.maxReferences) {
    return `This model takes up to ${capabilities.maxReferences} reference images; ${asked.references} were given.`;
  }
  return null;
}
