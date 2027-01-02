import type { InstanceInfo, ModelSelection } from "@/state/store";
import { needsSetup, needsSignIn } from "@/components/EngineSetup";
import { customSignInEngine } from "../../shared/engine-sign-in";
import { t } from "./i18n";
import { modelOptionLabel } from "./model-label";
import { filterCustomModels, partitionCustomModels, suggestedModels } from "./custom-models";
import { engineDisplayName, isCustomOnly, SIGN_IN_FAMILY_LABEL, signInFamily, splitEngineRail } from "./engine-rail";
import { favoriteKey, favoriteModels, favoritesFirst, splitFavorites } from "./favorite-models";
import { hiddenModels, modelBaseId, splitHiddenModels } from "./hidden-models";
import { localModelDetail } from "./local-model";
import { displayModelLabel, shortModelLabel } from "./model-friendly";
import { choiceIsSelected, modelChoices, takesTypedModels, type ModelChoice } from "./model-choices";

export type ModelOption = InstanceInfo["models"]["options"][number];

export const SIMPLE_SEARCH_AFTER = 12;
export const PAGED_SEARCH_AFTER = 8;
export const CURRENT_GROUP_SUGGESTIONS = 4;
export const GROUP_SUGGESTIONS = 3;

export interface MenuModelRow {
  option: ModelChoice;
  model?: string;
  variant?: string;
  label: string;
  route?: string;
  /** What a local server says about the model: parameters, quantization, size. */
  detail?: string;
  current: boolean;
  blocked: boolean;
}

export type MenuGroupBody =
  | { kind: "policy"; organization: string; team?: boolean }
  | { kind: "setUp" }
  | { kind: "signIn" }
  | { kind: "empty"; loading: boolean }
  | {
    kind: "models";
    rows: MenuModelRow[];
    total: number;
    toggle: "more" | "less" | null;
    localFrom: number | null;
    signInForOwn: boolean;
    probing: boolean;
  };

export interface MenuGroup {
  instance: InstanceInfo;
  label: string;
  provider: string;
  account?: string;
  /** A short line under the heading, such as why this account is special here. */
  note?: string;
  body: MenuGroupBody;
}

export interface MenuCurrent {
  instance?: InstanceInfo;
  model?: string;
  label: string;
  title: string;
  meta?: string;
  warning: boolean;
  pending: boolean;
  /** The organization turned the selected model off: nothing to set up, only another model to pick. */
  blocked?: boolean;
}

export interface MenuFavorite {
  instance: InstanceInfo;
  row: MenuModelRow;
}

export interface MenuAi {
  instance: InstanceInfo;
  label: string;
  current: boolean;
  /** Why it cannot be switched to as it is: it needs setting up or signing in, is managed, or lists no model. */
  meta?: string;
  /** The model switching to it selects: its default, else its first. Left out when it has to be set up first. */
  pick?: string;
}

export interface SimpleMenu {
  current: MenuCurrent | null;
  /** Every listed AI, for the page that switches between them. */
  ais: MenuAi[];
  follow: boolean;
  /** Starred models from every provider, newest first, shown above the provider groups. */
  favorites: MenuFavorite[];
  /** Models hidden on this device, offered at the bottom for a one-click return. */
  hidden: MenuFavorite[];
  groups: MenuGroup[];
  search: boolean;
  query: string;
  results: number | null;
  empty: "loading" | "none" | null;
  busy: boolean;
  /** Signed-out providers left out of the list, so the footer can point at where they went. */
  hiddenSignedOut: number;
}

export interface SimpleMenuInput {
  instances: readonly InstanceInfo[];
  listed: readonly InstanceInfo[];
  selection: ModelSelection;
  bot: { name: string; selection: ModelSelection; follows?: boolean };
  query: string;
  expanded: ReadonlySet<string>;
  probing: ReadonlySet<string>;
  loading: boolean;
  refreshing?: string | null;
  /** The menu shows one AI's models at a time, the selected AI's: only those decide whether there is a search box. */
  paged?: boolean;
  hiddenSignedOut?: number;
  hiddenSignInForOwn?: ReadonlySet<string>;
  /** Models hidden on this device. */
  hidden?: ReadonlySet<string>;
  /** A menu with no reasoning row of its own lists one row per Antigravity thinking level, so the level stays selectable. */
  expandVariants?: boolean;
}

export function providerName(instance: InstanceInfo): string {
  const family = signInFamily(instance);
  if (family) return SIGN_IN_FAMILY_LABEL[family];
  if (instance.access !== "api") return engineDisplayName(instance);
  return engineDisplayName(instance).replace(/\s*\((?:API key|API|chave de API)\)$/i, "") || engineDisplayName(instance);
}

/** Antigravity's thinking level, named beside its model: the menu lists each model once and takes the level in its
 * reasoning row, so the closed picker is where a pick shows. Any other engine keeps the model's name alone. */
export function variantSuffix(instance: InstanceInfo | undefined, model: string, variant?: string): string {
  if (instance?.driverKind !== "antigravityAgent" || variant === undefined) return "";
  const label = instance.models.options.find((candidate) => candidate.id === model)?.variants?.find((candidate) => candidate.id === variant)?.label;
  return label ? ` · ${label}` : "";
}

export function modelName(instance: InstanceInfo | undefined, model: string, variant?: string): string {
  const option = instance?.models.options.find((candidate) => candidate.id === model);
  if (!instance || !option) return model;
  return displayModelLabel(modelOptionLabel(option), providerName(instance), option.custom) + variantSuffix(instance, model, variant);
}

/** A model's name beside its AI's logo, which stands for the provider's word: "Claude Sonnet 5.5" reads "Sonnet 5.5". */
export function nameBesideMark(instance: InstanceInfo | undefined, name: string): string {
  const brand = instance ? `${providerName(instance)} ` : "";
  return brand.length > 1 && name.startsWith(brand) ? name.slice(brand.length) : name;
}

export function repeatedModelLabels(options: readonly ModelOption[]): Set<string> {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const option of options) (seen.has(option.label) ? repeated : seen).add(option.label);
  return repeated;
}

export function requiresEngineSignIn(instance: InstanceInfo | undefined, option?: Pick<ModelOption, "custom">): boolean {
  return Boolean(instance && needsSignIn(instance) && (customSignInEngine(instance) || (!isCustomOnly(instance) && !option?.custom)));
}

export function isPickerPaneBlocked(instance: InstanceInfo | undefined, pane: "main" | "custom"): boolean {
  if (!instance) return false;
  return needsSetup(instance) || ((pane !== "custom" || customSignInEngine(instance)) && needsSignIn(instance));
}

export function selectionBlockReason(instance: InstanceInfo | undefined, model: string): string | undefined {
  if (!instance) return undefined;
  const option = instance.models.options.find((candidate) => candidate.id === model);
  if (instance.policy) return t("policy.managedBy", { organization: instance.policy.organizationName });
  if (needsSetup(instance)) return t("model.setupRequired");
  if (requiresEngineSignIn(instance, option)) return t("model.signInRequired");
  if (option?.orgBlocked) return t("model.orgBlocked");
  if (option?.needsCliUpdate !== undefined) return t("engines.updateClaude");
  return undefined;
}

export function isSelectionBlocked(instance: InstanceInfo | undefined, model: string): boolean {
  return selectionBlockReason(instance, model) !== undefined;
}

function listedModels(instance: InstanceInfo, expandVariants: boolean, hidden: ReadonlySet<string>, keepId?: string) {
  const signInRequired = customSignInEngine(instance);
  const signedOut = (signInRequired || !isCustomOnly(instance)) && needsSignIn(instance);
  const own = signedOut ? [] : instance.models.options.filter((option) => !option.custom);
  const localOptions = signedOut && signInRequired ? [] : instance.models.options.filter((option) => option.custom);
  const listed = expandVariants ? modelChoices(instance, own) : own;
  const official = splitHiddenModels(listed, instance.instanceId, hidden, keepId);
  const localSplit = splitHiddenModels(localOptions, instance.instanceId, hidden, keepId);
  const local = partitionCustomModels(localSplit.visible);
  const seen = new Set<string>();
  const hiddenOptions = [...official.hidden, ...localSplit.hidden].filter((option) => {
    const id = modelBaseId(option);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return { signedOut, own: official.visible, all: [...official.visible, ...local.pinned, ...local.rest], hiddenOptions };
}

function localFrom(rows: readonly MenuModelRow[], mixed: boolean): number | null {
  if (!mixed) return null;
  const first = rows.findIndex((row) => row.option.custom);
  return first >= 0 && rows.slice(first).every((row) => row.option.custom) ? first : null;
}

function heading(instance: InstanceInfo, listed: readonly InstanceInfo[]): Pick<MenuGroup, "label" | "provider" | "account"> {
  const provider = providerName(instance);
  const family = signInFamily(instance);
  if (instance.serverKind === "ollama") return { label: provider, provider };
  if (instance.access === "api") return { label: `${provider} · ${t("model.simple.apiKey")}`, provider };
  const several = family !== undefined && listed.filter((other) => signInFamily(other) === family).length > 1;
  const account = several && engineDisplayName(instance) !== provider ? engineDisplayName(instance) : undefined;
  // "Claude Code" already says Claude: the provider is not said twice in a row that has little room.
  return { label: account ? account.startsWith(provider) ? account : `${provider} · ${account}` : provider, provider, account };
}

function currentRow(input: SimpleMenuInput): MenuCurrent {
  const { instances, selection, bot, loading } = input;
  const active = instances.find((instance) => instance.instanceId === selection.instanceId);
  const option = active?.models.options.find((candidate) => candidate.id === selection.model);
  const name = option ? modelOptionLabel(option) : selection.model;
  const detail = localModelDetail(option?.local);
  const row = { instance: active, model: selection.model, label: modelName(active, selection.model, selection.variant), title: `${active ? `${engineDisplayName(active)} · ${name}${variantSuffix(active, selection.model, selection.variant)}` : name}${detail ? ` · ${detail}` : ""}`, warning: false, pending: false };
  if (!active) return loading ? { ...row, pending: true } : { ...row, meta: t("model.simple.unavailable"), warning: true };
  if (!option && input.refreshing === active.instanceId) return { ...row, pending: true };
  if (option?.orgBlocked) return { ...row, meta: t("model.orgBlocked"), warning: true, blocked: true };
  if (option?.needsCliUpdate) return { ...row, meta: t("engines.updateClaude"), warning: true, blocked: true };
  if (active.policy) return { ...row, meta: t("policy.managedBy", { organization: active.policy.organizationName }), warning: true };
  if (needsSetup(active)) return { ...row, meta: t("model.setupRequired"), warning: true };
  if (requiresEngineSignIn(active, option)) return { ...row, meta: t("model.signInRequired"), warning: true };
  if (bot.follows === true) return { ...row, meta: t("model.simple.botsModel", { name: bot.name }) };
  const family = signInFamily(active);
  const accounts = family ? instances.filter((instance) => signInFamily(instance) === family).length : 0;
  if (accounts > 1 || active.snapshot.chatgptPlan) return { ...row, meta: engineDisplayName(active) };
  return option?.provider || detail ? { ...row, meta: option?.provider ?? detail } : row;
}

export function simpleModelMenu(input: SimpleMenuInput): SimpleMenu {
  const { listed, selection, bot, expanded, probing, expandVariants = false } = input;
  const hidden = input.hidden ?? hiddenModels();
  const models = new Map(listed.map((instance) => [instance.instanceId, listedModels(instance, expandVariants, hidden, selection.instanceId === instance.instanceId ? selection.model : undefined)]));
  const { subscription, api, custom } = splitEngineRail(listed);
  const ordered = [...subscription, ...api, ...custom];
  const current = ordered.find((instance) => instance.instanceId === selection.instanceId);
  const pickable = (input.paged ? ordered.filter((instance) => instance === current) : ordered).filter((instance) => !instance.policy && !needsSetup(instance));
  const search = pickable.reduce((sum, instance) => sum + models.get(instance.instanceId)!.all.length, 0) > (input.paged ? PAGED_SEARCH_AFTER : SIMPLE_SEARCH_AFTER)
    || pickable.some(takesTypedModels);
  const query = search ? input.query.trim() : "";
  const ais = ordered.map((instance): MenuAi => {
    const ai = { instance, label: heading(instance, listed).label, current: instance === current };
    if (instance.policy) return { ...ai, meta: t("policy.managedBy", { organization: instance.policy.organizationName }) };
    if (needsSetup(instance)) return { ...ai, meta: t("model.setupRequired") };
    const { signedOut, all } = models.get(instance.instanceId)!;
    const open = all.filter((option) => !option.orgBlocked && option.needsCliUpdate === undefined).map((option: ModelChoice) => option.nativeModel ?? option.id);
    const pick = open.includes(instance.models.default) ? instance.models.default : open[0];
    return pick === undefined ? { ...ai, meta: t(signedOut ? "model.signInRequired" : "model.simple.noModels") } : { ...ai, pick };
  });
  const pinned: MenuFavorite[] = [];
  const hiddenRows: MenuFavorite[] = [];

  function groupBody(instance: InstanceInfo, provider: string, label: string): MenuGroupBody | null {
    if (instance.policy) return query ? null : { kind: "policy", organization: instance.policy.organizationName, ...(instance.policy.team ? { team: true } : {}) };
    if (needsSetup(instance)) return query ? null : { kind: "setUp" };
    const { signedOut, own, all, hiddenOptions } = models.get(instance.instanceId)!;
    if (all.length === 0 && hiddenOptions.length === 0) return query ? null : signedOut ? { kind: "signIn" } : { kind: "empty", loading: input.refreshing === instance.instanceId };
    const currentSelection = instance.instanceId === selection.instanceId ? selection : undefined;
    const repeated = repeatedModelLabels([...all, ...hiddenOptions]);
    const botSelection = bot.follows === false && bot.selection.instanceId === instance.instanceId ? bot.selection : undefined;
    const row = (option: ModelChoice): MenuModelRow => {
      const detail = localModelDetail(option.local);
      return {
        option,
        ...(option.nativeModel ? { model: option.nativeModel } : {}),
        ...(option.variant ? { variant: option.variant } : {}),
        label: shortModelLabel(modelOptionLabel(option), provider),
        ...(repeated.has(option.label) && option.provider ? { route: option.provider } : {}),
        ...(detail ? { detail } : {}),
        current: currentSelection ? choiceIsSelected(option, currentSelection) : false,
        blocked: option.orgBlocked === true || option.needsCliUpdate !== undefined,
      };
    };
    for (const option of query ? filterCustomModels(hiddenOptions, query) : hiddenOptions) {
      const built = row(option);
      const rowWithProvider = built.route || listed.length < 2 ? built : { ...built, route: label };
      hiddenRows.push({ instance, row: rowWithProvider });
    }
    const mixed = own.length > 0 && own.length < all.length;
    if (!query) {
      for (const option of splitFavorites(all, instance.instanceId).favorites) {
        if (currentSelection && choiceIsSelected(option, currentSelection)) continue;
        if (botSelection && choiceIsSelected(option, botSelection)) continue;
        const built = row(option);
        if (built.blocked) continue;
        const rowWithProvider = built.route || listed.length < 2 ? built : { ...built, route: label };
        pinned.push({ instance, row: rowWithProvider });
      }
    }
    if (query) {
      const rows = favoritesFirst(filterCustomModels(all, query), instance.instanceId).map(row);
      return rows.length === 0 ? null
        : { kind: "models", rows, total: all.length, toggle: null, localFrom: localFrom(rows, mixed), signInForOwn: false, probing: false };
    }
    const others = all.filter((option) => (!currentSelection || !choiceIsSelected(option, currentSelection))
      && (!botSelection || !choiceIsSelected(option, botSelection)));
    const { favorites, rest: unstarred } = splitFavorites(others, instance.instanceId);
    const limit = currentSelection === undefined ? GROUP_SUGGESTIONS : CURRENT_GROUP_SUGGESTIONS;
    const suggested = [...favorites, ...suggestedModels(unstarred, instance.models.default, undefined, Math.max(0, limit - favorites.length))];
    const rest = others.filter((option) => !suggested.includes(option));
    const toggled = rest.length > 1 || rest.some((option) => option.older);
    const open = expanded.has(instance.instanceId) || !toggled;
    const rows = (open ? [...suggested, ...rest] : suggested).map(row);
    const looking = probing.has(instance.instanceId) && own.length === all.length;
    if (rows.length === 0 && !toggled && !signedOut && !looking) return null;
    return {
      kind: "models", rows, total: all.length,
      toggle: toggled ? (expanded.has(instance.instanceId) ? "less" : "more") : null,
      localFrom: localFrom(rows, mixed), signInForOwn: signedOut && !input.hiddenSignInForOwn?.has(instance.instanceId), probing: looking,
    };
  }

  const groups = (current ? [current, ...ordered.filter((instance) => instance !== current)] : ordered).flatMap((instance): MenuGroup[] => {
    const named = heading(instance, listed);
    const body = groupBody(instance, named.provider, named.label);
    return body ? [{ instance, ...named, body }] : [];
  });
  const rank = new Map([...favoriteModels()].reverse().map((key, index) => [key, index]));
  const favorites = query ? [] : pinned.sort((a, b) =>
    (rank.get(favoriteKey(a.instance.instanceId, a.row.option.id)) ?? 0) - (rank.get(favoriteKey(b.instance.instanceId, b.row.option.id)) ?? 0));

  return {
    current: query ? null : currentRow(input),
    ais,
    follow: !query && bot.follows === false,
    favorites,
    hidden: hiddenRows,
    groups,
    search,
    query,
    results: query ? groups.reduce((sum, group) => sum + (group.body.kind === "models" ? group.body.rows.length : 0), 0) : null,
    empty: listed.length > 0 ? null : input.loading ? "loading" : "none",
    busy: input.loading || input.refreshing != null,
    hiddenSignedOut: input.hiddenSignedOut ?? 0,
  };
}
