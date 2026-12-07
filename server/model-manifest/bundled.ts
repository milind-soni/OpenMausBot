// The bundled manifest, importable before anything else in the server: the drivers build their fixed lists from it at load.
import type { ModelCatalog } from "../contracts.ts";
import bundledManifestJson from "./model-manifest.json" with { type: "json" };
import { parseModelManifest, type ManifestEngine, type ModelManifestData } from "./schema.ts";

const parsedBundle = parseModelManifest(bundledManifestJson, { strict: true, nowMs: Number.MAX_SAFE_INTEGER / 2 });
if (!parsedBundle.ok) throw new Error(`The bundled model manifest is invalid (${parsedBundle.error})`);
export const BUNDLED_MODEL_MANIFEST: ModelManifestData = parsedBundle.manifest;

/** The manifest's engine as the picker wants it; legacy models stay valid in a saved bot but are not offered for new picks. */
export function engineCatalogFrom(manifest: ModelManifestData, engine: ManifestEngine): ModelCatalog | null {
  const section = manifest.engines[engine];
  if (!section) return null;
  const current = section.models.filter((model) => model.status === "current");
  const older = olderModelIds(current.map((model) => model.id), section.default);
  return {
    default: section.default,
    options: current.map((model) => ({
      id: model.id,
      label: model.name,
      ...(older.has(model.id) ? { older: true as const } : {}),
      ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
      ...(model.variants?.length ? { variants: model.variants } : {}),
    })),
  };
}

/** A model's line is its id without the version numbers ("claude-opus-5-5[1m]" -> "claude-opus[1m]", version 5.5). */
function modelLine(id: string): { line: string; version: number[] } | null {
  const suffix = /\[[^\]]*\]$/.exec(id)?.[0] ?? "";
  const parts = id.slice(0, id.length - suffix.length).split(/[-.]/);
  const version = parts.filter((part) => /^\d+$/.test(part)).map(Number);
  if (version.length === 0) return null;
  return { line: parts.filter((part) => !/^\d+$/.test(part)).join("-") + suffix, version };
}

function newerVersion(a: readonly number[], b: readonly number[]): boolean {
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return false;
}

/** Models with a newer model in the same line; the engine's default is never one of them. */
export function olderModelIds(ids: readonly string[], defaultId: string): Set<string> {
  const lines = ids.map((id) => ({ id, parsed: modelLine(id) }));
  const older = new Set<string>();
  for (const { id, parsed } of lines) {
    if (!parsed || id === defaultId) continue;
    if (lines.some((other) => other.parsed?.line === parsed.line && newerVersion(other.parsed.version, parsed.version))) older.add(id);
  }
  return older;
}

export function bundledEngineCatalog(engine: ManifestEngine): ModelCatalog {
  return engineCatalogFrom(BUNDLED_MODEL_MANIFEST, engine)!;
}

