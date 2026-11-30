import type { AppConfig } from "../config.ts";

import type { EmbeddingProvider } from "./types.ts";

export const EMBEDDING_BATCH_LIMIT = 64;
const DEFAULT_TIMEOUT_MS = 10_000;
const ERROR_BODY_LIMIT = 300;

export interface OpenAIEmbeddingProviderOptions {
  /** Base URL with or without a trailing /v1. */
  url: string;
  model: string;
  apiKey?: string;
  timeoutMs?: number;
  batchSize?: number;
  fetch?: typeof fetch;
}

/** POSTs {model, input} to an OpenAI-compatible /embeddings endpoint. */
export function createOpenAIEmbeddingProvider(options: OpenAIEmbeddingProviderOptions): EmbeddingProvider {
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const batchSize = options.batchSize ?? EMBEDDING_BATCH_LIMIT;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new Error("embedding batch size must be a positive integer");
  const endpoint = embeddingsEndpoint(options.url);

  return {
    model: options.model,
    async embed(texts) {
      const vectors: number[][] = [];
      let dimensions: number | null = null;
      for (let start = 0; start < texts.length; start += batchSize) {
        const batch = texts.slice(start, start + batchSize);
        const rows = await requestBatch(fetchImpl, endpoint, options.model, options.apiKey, batch, timeoutMs);
        rows.forEach((row, index) => {
          const vector = validVector(row, start + index, dimensions);
          dimensions = vector.length;
          vectors.push(vector);
        });
      }
      return vectors;
    },
  };
}

/**
 * The configured embeddings provider, or one that rejects so the router keeps
 * ranking by words. A model-only `skillRouter` inherits the compatibility URL
 * and key together; an explicit `skillRouter.url` never borrows that key.
 */
export function createConfiguredSkillEmbeddingProvider(
  cfg: Pick<AppConfig, "skillRouter" | "openaiCompat">,
  fetchImpl?: typeof fetch,
): EmbeddingProvider {
  const routerUrl = cfg.skillRouter?.url?.trim();
  const url = routerUrl || cfg.openaiCompat?.url?.trim();
  const model = cfg.skillRouter?.model?.trim();
  const apiKey = routerUrl ? cfg.skillRouter?.apiKey?.trim() : cfg.openaiCompat?.key?.trim();
  if (!url || !model) {
    return {
      model: "unconfigured",
      embed: async () => {
        throw new Error("no embedding provider is configured for the skill router");
      },
    };
  }
  return createOpenAIEmbeddingProvider({ url, model, ...(apiKey ? { apiKey } : {}), ...(fetchImpl ? { fetch: fetchImpl } : {}) });
}

function embeddingsEndpoint(url: string): string {
  const base = url.trim().replace(/\/+$/, "");
  return /\/v1$/i.test(base) ? `${base}/embeddings` : `${base}/v1/embeddings`;
}

async function requestBatch(
  fetchImpl: typeof fetch,
  endpoint: string,
  model: string,
  apiKey: string | undefined,
  batch: string[],
  timeoutMs: number,
): Promise<unknown[]> {
  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({ model, input: batch }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") throw new Error(`embedding request timed out after ${timeoutMs}ms`);
    throw new Error(`embedding request failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    const status = `${response.status}${response.statusText ? ` ${response.statusText}` : ""}`;
    throw new Error(`embedding request failed (${status})${detail ? `: ${detail.slice(0, ERROR_BODY_LIMIT)}` : ""}`);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error("embedding response was not JSON");
  }
  const rows = payload && typeof payload === "object" ? (payload as { data?: unknown }).data : undefined;
  if (!Array.isArray(rows)) throw new Error("embedding response has no data array");
  if (rows.length !== batch.length) throw new Error(`embedding provider returned ${rows.length} vectors for ${batch.length} texts`);
  return rows;
}

function validVector(row: unknown, index: number, expectedDimensions: number | null): number[] {
  const embedding = row && typeof row === "object" ? (row as { embedding?: unknown }).embedding : undefined;
  if (!Array.isArray(embedding) || !embedding.length) throw new Error(`embedding response vector ${index} is empty or missing`);
  if (!embedding.every((value) => typeof value === "number" && Number.isFinite(value))) {
    throw new Error(`embedding response vector ${index} has a non-finite value`);
  }
  if (expectedDimensions !== null && embedding.length !== expectedDimensions) {
    throw new Error(`embedding response vector ${index} has ${embedding.length} dimensions, expected ${expectedDimensions}`);
  }
  return embedding as number[];
}
