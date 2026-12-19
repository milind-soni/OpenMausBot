// What an OpenRouter image model accepts, from OpenRouter's public catalog
// (https://openrouter.ai/api/v1/images/models, no key needed). The app used to offer one shape
// and nothing else; the catalog gives each model its own shapes, resolution tiers and file types.
// Read once an hour; a failed read keeps the last one, and with none the assumed set is used.
export interface ImageCapabilities {
  aspect: readonly string[];
  resolution: readonly string[];
  outputFormat: readonly string[];
}

/** The shapes the fixed-size providers (OpenAI, Gemini, xAI, ModelGo) map; OpenRouter decides its own. */
export const BASE_ASPECTS: readonly string[] = ["1:1", "16:9", "9:16"];

const CATALOG_URL = "https://openrouter.ai/api/v1/images/models";
const CATALOG_TTL_MS = 60 * 60_000;
const CATALOG_TIMEOUT_MS = 10_000;

let catalog: { at: number; models: Map<string, ImageCapabilities> } | null = null;

function values(value: unknown): string[] {
  const list = (value as { values?: unknown } | null | undefined)?.values;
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
    models.set(id, { aspect: values(parameters?.aspect_ratio), resolution: values(parameters?.resolution), outputFormat: values(parameters?.output_format) });
  }
  return models;
}

/** `model`'s capabilities, or null when the catalog does not know it (or cannot be read). */
export async function openrouterImageCapabilities(model: string, fetchImpl: typeof fetch = fetch): Promise<ImageCapabilities | null> {
  if (!catalog || Date.now() - catalog.at > CATALOG_TTL_MS) {
    try {
      const response = await fetchImpl(CATALOG_URL, { signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS) });
      if (response.ok) catalog = { at: Date.now(), models: parseImageCatalog(await response.json()) };
    } catch {
    }
  }
  return catalog?.models.get(model) ?? null;
}

/** For tests: the catalog is kept for an hour. */
export function clearImageCatalogCache(): void {
  catalog = null;
}

/** Why the model cannot make this image, in words a bot can act on; null when it can. Values are exact.
 * Unknown capabilities (null) refuse nothing: OpenRouter clamps or rejects an unlisted field itself. */
export function capabilitiesProblem(capabilities: ImageCapabilities | null, asked: { aspect?: string; resolution?: string; outputFormat?: string }): string | null {
  if (!capabilities) return null;
  const refusal = (name: string, asked: string, allowed: readonly string[], takes: string) =>
    allowed.length ? `This model does not take the ${name} ${asked}. It takes: ${allowed.join(", ")}.` : `This model takes no ${takes}; leave it out.`;
  if (asked.aspect && !capabilities.aspect.includes(asked.aspect)) return refusal("shape", asked.aspect, capabilities.aspect, "shape choice");
  if (asked.resolution && !capabilities.resolution.includes(asked.resolution)) return refusal("resolution", asked.resolution, capabilities.resolution, "resolution choice");
  if (asked.outputFormat && !capabilities.outputFormat.includes(asked.outputFormat)) return refusal("file type", asked.outputFormat, capabilities.outputFormat, "file type choice");
  return null;
}
