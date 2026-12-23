// The models a bot of another place can be given, as this computer's page may list them in its model picker. The place
// answers its own page with everything about its engines (who is signed in, with which account and plan, where a CLI or
// a server is, what to install); this page gets none of that. Built field by field from what the picker draws: an
// engine's id, kind, name and mark, and each model's id, name and thinking levels. Only engines that are ready there
// are listed, so nothing here ever says who is signed in or offers to sign in, set up or update on the place.
import { EFFORT_LEVELS, type EffortLevel } from "../../shared/wire.ts";
import { PROVIDER_ICON_PRESETS, type ProviderIcon } from "../../shared/provider-icon.ts";

const ENGINES_MAX = 100;
const MODELS_MAX = 2_000;
const VARIANTS_MAX = 50;
const ACCESS = new Set(["subscription", "custom", "api"]);

export interface PlaceModelOption { id: string; label: string; custom?: true; loaded?: true; older?: true; provider?: string; variants?: Array<{ id: string; label: string }>; effortLevels?: EffortLevel[] }
export interface PlaceEngine {
  instanceId: string;
  driverKind: string;
  displayName: string;
  icon?: ProviderIcon;
  serverKind?: "ollama";
  access?: "subscription" | "custom" | "api";
  snapshot: { state: "available"; authenticated: true };
  models: { default: string; options: PlaceModelOption[] };
  capabilities?: { effortLevels?: EffortLevel[]; modelVariants?: true };
}

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
/** A name or an id: one line of printable text, or nothing. */
const word = (value: unknown, max = 200): string | null =>
  typeof value === "string" && value.length > 0 && value.length <= max && !/\p{Cc}/u.test(value) ? value : null;
const levels = (value: unknown): EffortLevel[] | null => {
  if (!Array.isArray(value)) return null;
  const kept = EFFORT_LEVELS.filter((level) => value.includes(level));
  return kept.length ? kept : null;
};

function icon(value: unknown): ProviderIcon | null {
  if (!record(value)) return null;
  if (value.kind === "preset") return (PROVIDER_ICON_PRESETS as readonly unknown[]).includes(value.preset) ? { kind: "preset", preset: value.preset as ProviderIcon extends { preset: infer P } ? P : never } : null;
  // A mark the person drew for an engine: a raster picture only, and small.
  return value.kind === "custom" && typeof value.dataUrl === "string" && value.dataUrl.length <= 200_000
    && /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(value.dataUrl) ? { kind: "custom", dataUrl: value.dataUrl } : null;
}

function option(value: unknown): PlaceModelOption | null {
  if (!record(value) || value.orgBlocked === true || value.needsCliUpdate !== undefined) return null;
  const id = word(value.id, 300), label = word(value.label, 300);
  if (!id || !label) return null;
  const provider = word(value.provider), efforts = levels(value.effortLevels);
  const variants = Array.isArray(value.variants) ? value.variants.slice(0, VARIANTS_MAX).flatMap((variant) => {
    const variantId = record(variant) ? word(variant.id) : null, variantLabel = record(variant) ? word(variant.label) : null;
    return variantId && variantLabel ? [{ id: variantId, label: variantLabel }] : [];
  }) : [];
  return {
    id, label, ...(value.custom === true ? { custom: true as const } : {}), ...(value.loaded === true ? { loaded: true as const } : {}),
    ...(value.older === true ? { older: true as const } : {}),
    ...(provider ? { provider } : {}), ...(variants.length ? { variants } : {}), ...(efforts ? { effortLevels: efforts } : {}),
  };
}

function engine(value: unknown): PlaceEngine | null {
  if (!record(value) || !record(value.snapshot) || !record(value.models) || value.policy) return null;
  // Ready there: installed, and signed in where it signs in at all.
  if (value.snapshot.state !== "available" || value.snapshot.authenticated === false) return null;
  const instanceId = word(value.instanceId, 128), driverKind = word(value.driverKind, 64), displayName = word(value.displayName);
  if (!instanceId || !driverKind || !displayName || !Array.isArray(value.models.options)) return null;
  const options = value.models.options.slice(0, MODELS_MAX).flatMap((entry) => { const kept = option(entry); return kept ? [kept] : []; });
  if (!options.length) return null;
  const mark = icon(value.icon), efforts = record(value.capabilities) ? levels(value.capabilities.effortLevels) : null;
  const variants = record(value.capabilities) && value.capabilities.modelVariants === true;
  const first = word(value.models.default, 300);
  return {
    instanceId, driverKind, displayName,
    ...(mark ? { icon: mark } : {}), ...(value.serverKind === "ollama" ? { serverKind: "ollama" as const } : {}),
    ...(typeof value.access === "string" && ACCESS.has(value.access) ? { access: value.access as PlaceEngine["access"] } : {}),
    snapshot: { state: "available", authenticated: true },
    models: { default: first && options.some((entry) => entry.id === first) ? first : options[0]!.id, options },
    ...(efforts || variants ? { capabilities: { ...(efforts ? { effortLevels: efforts } : {}), ...(variants ? { modelVariants: true as const } : {}) } } : {}),
  };
}

/** A place's answer to "which engines are here", cut to what this page's model picker draws; null for an answer that
 * is not that list at all (a place from before it, or something else answering). */
export function placeModels(answer: unknown): { instances: PlaceEngine[] } | null {
  if (!record(answer) || !Array.isArray(answer.instances)) return null;
  return { instances: answer.instances.slice(0, ENGINES_MAX).flatMap((entry) => { const kept = engine(entry); return kept ? [kept] : []; }) };
}
