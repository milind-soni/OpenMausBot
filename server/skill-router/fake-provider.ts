import type { EmbeddingProvider } from "./types.ts";

export interface FakeEmbeddingProvider extends EmbeddingProvider {
  readonly embedded: string[];
  fail(error?: Error): void;
  recover(): void;
}

export interface FakeEmbeddingProviderOptions {
  dimensions?: number;
  vectorFor?: (text: string) => number[];
}

/** Deterministic, dependency-free provider for router tests. */
export function createFakeEmbeddingProvider(options: FakeEmbeddingProviderOptions = {}): FakeEmbeddingProvider {
  const dimensions = options.dimensions ?? 64;
  const embedded: string[] = [];
  let failure: Error | null = null;
  return {
    model: `fake-hashed-${dimensions}`,
    embedded,
    async embed(texts) {
      embedded.push(...texts);
      if (failure) throw failure;
      return texts.map((text) => (options.vectorFor ? options.vectorFor(text) : hashedVector(text, dimensions)));
    },
    fail(error = new Error("fake embedding failure")) {
      failure = error;
    },
    recover() {
      failure = null;
    },
  };
}

function hashedVector(text: string, dimensions: number): number[] {
  const vector = Array.from({ length: dimensions }, () => 0);
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    let hash = 2166136261;
    for (const character of word) {
      hash ^= character.codePointAt(0) ?? 0;
      hash = Math.imul(hash, 16777619) >>> 0;
    }
    const slot = hash % dimensions;
    vector[slot] = (vector[slot] ?? 0) + 1;
  }
  const length = Math.hypot(...vector);
  return length ? vector.map((value) => value / length) : vector;
}
