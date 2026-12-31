import type { ModelParameterValue, ModelSelection } from "@cursor/sdk";
import { isModelVariant, type ModelVariantOption } from "../../contracts.ts";

export type GrokBuildModelSelection = ModelSelection & { maxMode?: boolean };

interface Candidate {
  params: ModelParameterValue[];
  displayName?: string;
  isDefault?: boolean;
  isMaxMode?: boolean;
}

type Variant = ModelVariantOption & Candidate;

export interface ParsedGrokBuildModel {
  id: string;
  wireId: string;
  label: string;
  variants?: Variant[];
  variantConfigId?: "optimize_for" | "reasoning_effort" | "thought_level";
  parameterOptions?: Array<{ id: string; name: string; options: Array<{ value: string; name: string }> }>;
  defaultSelection?: GrokBuildModelSelection;
  contextWindow?: number;
}

export interface SessionModelConfig {
  readonly model: string;
  readonly variant?: string;
  readonly params: Readonly<Record<string, string>>;
  readonly maxMode: boolean;
}

type Catalog = readonly ParsedGrokBuildModel[];
type Values = Map<string, string>;
type Parameters = Map<string, Values>;

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function label(value: unknown): string | undefined {
  return typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}]+/gu, "").trim().slice(0, 120) || undefined : undefined;
}

function parametersOf(raw: unknown): Parameters {
  const definitions: Parameters = new Map();
  if (!Array.isArray(raw)) return definitions;
  for (const entry of raw) {
    const param = record(entry);
    if (!isModelVariant(param?.id) || !Array.isArray(param.values)) continue;
    const values: Values = new Map();
    for (const option of param.values) {
      const item = record(option);
      if (isModelVariant(item?.value)) values.set(item.value, label(item.displayName) ?? valueLabel(item.value));
    }
    if (values.size) definitions.set(param.id, values);
  }
  return definitions;
}

function paramsOf(raw: unknown): ModelParameterValue[] | undefined {
  if (!Array.isArray(raw)) return;
  const params = new Map<string, string>();
  for (const entry of raw) {
    const param = record(entry);
    if (!isModelVariant(param?.id) || !isModelVariant(param.value) || params.has(param.id)) return;
    params.set(param.id, param.value);
  }
  return Array.from(params, ([id, value]) => ({ id, value }));
}

function candidatesOf(raw: unknown): Candidate[] {
  if (!Array.isArray(raw)) return [];
  const candidates: Candidate[] = [];
  for (const entry of raw) {
    const item = record(entry);
    const params = paramsOf(item?.params);
    if (params) candidates.push({ params, displayName: label(item?.displayName), isDefault: item?.isDefault === true, isMaxMode: item?.isMaxMode === true });
  }
  return candidates;
}

function valueOf(candidate: Candidate, id: string): string | undefined {
  return candidate.params.find((param) => param.id === id)?.value;
}

function valueLabel(value: string): string {
  return value.replace(/(^|[_-])(\w)/g, (_match, separator: string, letter: string) => (separator ? " " : "") + letter.toUpperCase());
}

const ROUTER_LABELS = new Map([["cost", "Cost"], ["balanced", "Balance"], ["intelligence", "Intelligence"]]);
const PARAMETER_NAMES = new Map([["reasoning_effort", "Reasoning effort"], ["context", "Context"], ["optimize_for", "Router mode"]]);

function routerCandidates(definitions: Parameters, candidates: Candidate[]): Candidate[] {
  const byValue = new Map<string, Candidate>();
  for (const candidate of candidates) {
    const value = valueOf(candidate, "optimize_for");
    if (value && value !== "default" && (!byValue.has(value) || candidate.isDefault)) byValue.set(value, candidate);
  }
  const allowed = definitions.get("optimize_for");
  const advertised = allowed && [...allowed.keys()].filter((value) => value !== "default");
  const values = advertised?.length ? advertised : [...byValue.keys()];
  if (!values.length) values.push("balanced");
  const balanced = values.includes("balanced");
  return values.map((value) => ({
    ...byValue.get(value),
    params: [{ id: "optimize_for", value }],
    displayName: ROUTER_LABELS.get(value) ?? allowed?.get(value) ?? byValue.get(value)?.displayName ?? valueLabel(value),
    isDefault: balanced ? value === "balanced" : byValue.get(value)?.isDefault,
  }));
}

function parameterCandidates(definitions: Parameters): Candidate[] {
  const fixed: ModelParameterValue[] = [];
  let varying: { id: string; values: Values } | undefined;
  for (const [id, values] of definitions) {
    if (values.size === 1) fixed.push({ id, value: values.keys().next().value! });
    else if (id !== "fast") {
      if (varying) return [];
      varying = { id, values };
    }
  }
  if (!varying) return fixed.length ? [{ params: fixed }] : [];
  const { id, values } = varying;
  return Array.from(values.keys(), (value) => ({ params: [...fixed, { id, value }] }));
}

function contextTokens(candidate: Candidate): number | undefined {
  const match = /^(\d+(?:\.\d+)?)([km])$/i.exec(valueOf(candidate, "context") ?? "");
  if (!match) return;
  const tokens = Number(match[1]) * (match[2].toLowerCase() === "m" ? 1_000_000 : 1_000);
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined;
}

function variantLabel(candidate: Candidate, model: string, params: ModelParameterValue[], definitions: Parameters): string {
  let name = candidate.displayName;
  if (name?.startsWith(model)) name = name.slice(model.length).replace(/^[\s·:–—-]+/, "");
  return name || params.map(({ id, value }) => definitions.get(id)?.get(value) ?? valueLabel(value)).join(" · ") || "Standard";
}

function toSelection(id: string, candidate: Candidate): GrokBuildModelSelection {
  return { id, ...(candidate.params.length ? { params: candidate.params } : {}), ...(candidate.isMaxMode ? { maxMode: true } : {}) };
}

function parameterOptions(variants: Variant[], varying: Set<string>, definitions: Parameters) {
  const selectors = [];
  for (const [id, name] of PARAMETER_NAMES) {
    if (!varying.has(id)) continue;
    const values = new Set(variants.map((candidate) => valueOf(candidate, id)).filter((value) => value !== undefined));
    const options = Array.from(values, (value) => ({ value, name: definitions.get(id)?.get(value) ?? valueLabel(value) }));
    if (options.length > 1) selectors.push({ id, name, options });
  }
  return selectors;
}

function parseSlice(wireId: string, name: string, definitions: Parameters, candidates: Candidate[], speed?: string): ParsedGrokBuildModel {
  const fast = speed === "true";
  const model: ParsedGrokBuildModel = { id: fast ? wireId + "-fast" : wireId, wireId, label: fast ? name + " Fast" : name };
  if (speed) {
    candidates = candidates.filter((entry) => !valueOf(entry, "fast") || valueOf(entry, "fast") === speed);
    if (!candidates.length) candidates = [{ params: [] }];
    candidates = candidates.map((entry) => valueOf(entry, "fast") ? entry : { ...entry, params: [...entry.params, { id: "fast", value: speed }] });
  }
  const values = new Map<string, string>();
  const counts = new Map<string, number>();
  const varying = new Set<string>();
  let largest = 0;
  for (const candidate of candidates) {
    if (!candidate.isMaxMode) largest = Math.max(largest, contextTokens(candidate) ?? 0);
    for (const { id, value } of candidate.params) {
      if (id === "fast") continue;
      counts.set(id, (counts.get(id) ?? 0) + 1);
      if (values.has(id) && values.get(id) !== value) varying.add(id);
      values.set(id, value);
    }
  }
  for (const [id, count] of counts) {
    if (count < candidates.length) varying.add(id);
  }
  const singleId = varying.size === 1 ? varying.values().next().value : undefined;
  const single = singleId && counts.get(singleId) === candidates.length ? singleId : undefined;
  const normalized = candidates.map((candidate) => {
    const params = candidate.params.filter((param) => param.id !== "fast").sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const baseId = single ? valueOf(candidate, single) : params.length ? params.map((param) => param.id + "=" + param.value).join(",") : "standard";
    return { candidate, params, baseId };
  });
  const regularIds = new Set(normalized.flatMap(({ candidate, baseId }) => (!candidate.isMaxMode && isModelVariant(baseId) ? [baseId] : [])));
  const reservedIds = new Set(normalized.flatMap(({ baseId }) => (isModelVariant(baseId) ? [baseId] : [])));
  const maxIds = new Map<string, string>();
  const maxVariantId = (baseId: string): string => {
    const existing = maxIds.get(baseId);
    if (existing) return existing;
    const suffix = baseId.includes("=") ? ",max" : "-max";
    const withSuffix = (tail: string): string => {
      const prefix = baseId.slice(0, 256 - tail.length).trimEnd();
      return prefix ? `${prefix}${tail}` : tail.slice(1);
    };
    let id = withSuffix(suffix);
    for (let n = 2; reservedIds.has(id); n += 1) id = withSuffix(`${suffix}-${n}`);
    reservedIds.add(id);
    maxIds.set(baseId, id);
    return id;
  };
  const variants = new Map<string, Variant>();
  for (const { candidate, params, baseId } of normalized) {
    if (!isModelVariant(baseId)) continue;
    const id = candidate.isMaxMode && regularIds.has(baseId) ? maxVariantId(baseId) : baseId;
    if (!isModelVariant(id) || (variants.has(id) && !candidate.isDefault)) continue;
    const shown = single ? params.filter((param) => param.id === single) : params;
    variants.set(id, { ...candidate, id, label: variantLabel(candidate, name, shown, definitions) });
  }
  if (variants.size > 1) {
    model.variantConfigId = single === "optimize_for" || single === "reasoning_effort" ? single : "thought_level";
    model.variants = [...variants.values()];
    if (varying.size > 1) model.parameterOptions = parameterOptions(model.variants, varying, definitions);
    const regular = new Set(model.variants.filter((v) => !v.isMaxMode).map((v) => v.label));
    for (const variant of model.variants) {
      if (variant.isMaxMode && regular.has(variant.label)) variant.label += " (Max)";
    }
  }
  const chosen = candidates.find((entry) => entry.isDefault) ?? (speed || variants.size <= 1 || wireId === "auto-smart" ? candidates[0] : undefined);
  if (chosen) model.defaultSelection = toSelection(wireId, chosen);
  const window = (chosen && contextTokens(chosen)) ?? largest;
  if (window) model.contextWindow = window;
  return model;
}

export function parseGrokBuildModelList(items: readonly unknown[]): ParsedGrokBuildModel[] {
  const entries = new Map<string, Record<string, unknown>>();
  for (const item of items) {
    const entry = record(item);
    const id = typeof entry?.id === "string" ? entry.id.trim() : "";
    if (entry && id.length <= 160 && /^[a-z0-9][a-z0-9._:+-]*$/i.test(id) && !entries.has(id)) entries.set(id, entry);
  }
  const models: ParsedGrokBuildModel[] = [];
  for (const [id, entry] of entries) {
    const name = label(entry.displayName) ?? id;
    const definitions = parametersOf(entry.parameters);
    let candidates = candidatesOf(entry.variants);
    if (id === "auto-smart") candidates = routerCandidates(definitions, candidates);
    else if (!candidates.length) candidates = parameterCandidates(definitions);
    const speeds = new Set(candidates.map((candidate) => valueOf(candidate, "fast")));
    const offered = definitions.get("fast");
    const split = (speeds.has("false") && speeds.has("true")) || (offered?.has("false") && offered.has("true"));
    models.push(parseSlice(id, name, definitions, candidates, split ? "false" : undefined));
    if (split && !entries.has(id + "-fast")) models.push(parseSlice(id, name, definitions, candidates, "true"));
  }
  return models;
}

function paramsRecord(params: readonly ModelParameterValue[] = []): Record<string, string> {
  return Object.fromEntries(params.map(({ id, value }) => [id, value]));
}

function variantConfig(model: string, variant: Variant): SessionModelConfig {
  return { model, variant: variant.id, params: paramsRecord(variant.params), maxMode: variant.isMaxMode === true };
}

export function defaultConfig(catalog: Catalog, model: string): SessionModelConfig {
  const entry = catalog.find((item) => item.id === model);
  const choice = entry?.defaultSelection;
  if (choice && entry.variants) {
    return variantConfig(model, entry.variants.find((variant) => variant.isDefault) ?? entry.variants[0]);
  }
  const params = paramsRecord(choice?.params);
  if (model === "auto-smart") params.optimize_for ??= "balanced";
  return { model, params, maxMode: choice?.maxMode === true };
}

export function resolveGrokBuildSelection(catalog: Catalog, config: SessionModelConfig): GrokBuildModelSelection {
  const id = catalog.find((item) => item.id === config.model)?.wireId ?? config.model;
  const params = Object.entries(config.params).map(([id, value]) => ({ id, value }));
  return toSelection(id, { params, isMaxMode: config.maxMode });
}

export function storedModel(value: unknown): GrokBuildModelSelection | undefined {
  const model = record(value);
  if (typeof model?.id !== "string" || !model.id.trim()) return;
  return toSelection(model.id, { params: paramsOf(model.params) ?? [], isMaxMode: model.maxMode === true });
}

function exactVariant(model: ParsedGrokBuildModel, params: Readonly<Record<string, string>>, maxMode?: boolean): Variant | undefined {
  const requested = Object.entries(params);
  const matches = model.variants?.filter((variant) => variant.params.length === requested.length
    && requested.every(([id, value]) => valueOf(variant, id) === value));
  if (!matches?.length) return;
  return maxMode === undefined ? matches[0] : matches.find((variant) => (variant.isMaxMode === true) === maxMode) ?? matches[0];
}

function matchingVariant(model: ParsedGrokBuildModel, params: Readonly<Record<string, string>>, maxMode?: boolean): Variant | undefined {
  const requested = Object.entries(params);
  const exact = exactVariant(model, params, maxMode);
  if (exact) return exact;
  const matches = model.variants?.filter((variant) => requested.every(([id, value]) => valueOf(variant, id) === value));
  if (!matches?.length) return;
  return maxMode === undefined ? matches[0] : matches.find((variant) => (variant.isMaxMode === true) === maxMode) ?? matches[0];
}

export function matchGrokBuildSelection(catalog: Catalog, selection: GrokBuildModelSelection): SessionModelConfig {
  const params = paramsRecord(selection.params);
  const fast = params.fast === "true" && catalog.find((item) => item.id === selection.id + "-fast" && item.wireId === selection.id);
  const model = fast || catalog.find((item) => item.id === selection.id);
  const fallback = defaultConfig(catalog, model?.id ?? selection.id);
  if (fallback.params.fast !== undefined) params.fast = fallback.params.fast;
  if (params.optimize_for === "default") delete params.optimize_for;
  if (!model || (!model.variants && !model.defaultSelection)) {
    return { ...fallback, params: { ...fallback.params, ...params }, maxMode: selection.maxMode === true };
  }
  const maxMode = selection.maxMode === true;
  const requested = Object.entries(params);
  const fallbackEntries = Object.entries(fallback.params);
  const exactDefault = requested.length === 0
    || (requested.length === fallbackEntries.length && requested.every(([id, value]) => fallback.params[id] === value));
  const exact = requested.length
    ? exactVariant(model, params, maxMode)
    : maxMode
      ? model.variants?.find((variant) => variant.params.length === 0 && variant.isMaxMode === true)
      : undefined;
  const variant = exact ?? (exactDefault ? undefined : matchingVariant(model, params, maxMode));
  const config = variant ? variantConfig(model.id, variant) : fallback;
  return selection.maxMode && (variant || exactDefault) ? { ...config, maxMode: true } : config;
}

function sameParams(left: Readonly<Record<string, string>>, right: Readonly<Record<string, string>>): boolean {
  const entries = Object.entries(left);
  return entries.length === Object.keys(right).length && entries.every(([id, value]) => right[id] === value);
}

export function preserveGrokBuildVariant(
  catalog: Catalog,
  next: SessionModelConfig,
  previous?: SessionModelConfig,
): SessionModelConfig {
  if (!previous?.variant || next.variant !== undefined || next.model !== previous.model || next.maxMode !== previous.maxMode) return next;
  if (!sameParams(next.params, previous.params)) return next;
  const variant = catalog.find((entry) => entry.id === next.model)?.variants?.find((entry) => entry.id === previous.variant);
  if (!variant || (variant.isMaxMode === true) !== next.maxMode || !sameParams(paramsRecord(variant.params), next.params)) return next;
  return { ...next, variant: variant.id };
}

export function configureVariant(model: ParsedGrokBuildModel, current: SessionModelConfig, configId: string, value: string): SessionModelConfig | undefined {
  if (configId === model.variantConfigId && model.variants) {
    const choice = model.variants.find((variant) => variant.id === value);
    return choice && variantConfig(model.id, choice);
  }
  if (!model.variants || !PARAMETER_NAMES.has(configId) || (model.parameterOptions?.length && !current.variant)) return;
  if (new Set(model.variants.map((variant) => valueOf(variant, configId)).filter(Boolean)).size < 2) return;
  if (current.params[configId] === value) return current;
  const choice = exactVariant(model, { ...current.params, [configId]: value }, current.maxMode);
  return choice && variantConfig(model.id, choice);
}
