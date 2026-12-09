import type { InstanceInfo, ModelSelection } from "@/state/store";
import { needsCli, needsSignIn } from "@/components/EngineSetup";
import { t } from "./i18n";
import { modelOptionLabel } from "./model-label";
import { filterCustomModels, partitionCustomModels, suggestedModels } from "./custom-models";
import { engineDisplayName, isCustomOnly, SIGN_IN_FAMILY_LABEL, signInFamily, splitEngineRail } from "./engine-rail";
import { favoriteKey, favoriteModels, favoritesFirst, splitFavorites } from "./favorite-models";
import { localModelDetail } from "./local-model";
import { displayModelLabel, shortModelLabel } from "./model-friendly";
import { choiceIsSelected, modelChoices, takesTypedModels, type ModelChoice } from "./model-choices";

export type ModelOption = InstanceInfo["models"]["options"][number];

export const SIMPLE_SEARCH_AFTER = 12;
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

export interface SimpleMenu {
  current: MenuCurrent | null;
  follow: boolean;
  /** Starred models from every provider, newest first, shown above the provider groups. */
  favorites: MenuFavorite[];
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
  hiddenSignedOut?: number;
  hiddenSignInForOwn?: ReadonlySet<string>;
}

export function providerName(instance: InstanceInfo): string {
  const family = signInFamily(instance);
  if (family) return SIGN_IN_FAMILY_LABEL[family];
  if (instance.access !== "api") return engineDisplayName(instance);
  return engineDisplayName(instance).replace(/\s*\((?:API key|API|chave de API)\)$/i, "") || engineDisplayName(instance);
}

export function variantSuffix(instance: InstanceInfo | undefined, model: string, variant?: string): string {
  const option = instance?.models.options.find((candidate) => candidate.id === model);
  if (!instance || !option || variant === undefined) return "";
  const listed = modelChoices(instance, [option]).some((choice) => choice.variant === variant);
  const label = listed ? option.variants?.find((candidate) => candidate.id === variant)?.label : undefined;
  return label ? ` · ${label}` : "";
}

export function modelName(instance: InstanceInfo | undefined, model: string, variant?: string): string {
  const option = instance?.models.options.find((candidate) => candidate.id === model);
  if (!instance || !option) return model;
  return displayModelLabel(modelOptionLabel(option), providerName(instance), option.custom) + variantSuffix(instance, model, variant);
}

export function shortModelName(instance: InstanceInfo | undefined, model: string, variant?: string): string {
  const option = instance?.models.options.find((candidate) => candidate.id === model);
  if (!instance || !option) return model;
  const name = displayModelLabel(modelOptionLabel(option), providerName(instance), option.custom);
  const short = shortModelLabel(name, providerName(instance));
  return (/\d/.test(short) ? short : name) + variantSuffix(instance, model, variant);
}

export function repeatedModelLabels(options: readonly ModelOption[]): Set<string> {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const option of options) (seen.has(option.label) ? repeated : seen).add(option.label);
  return repeated;
}

function listedModels(instance: InstanceInfo) {
  const signedOut = !isCustomOnly(instance) && needsSignIn(instance);
  const own = signedOut ? [] : modelChoices(instance, instance.models.options.filter((option) => !option.custom));
  const local = partitionCustomModels(instance.models.options.filter((option) => option.custom));
  return { signedOut, own, all: [...own, ...local.pinned, ...local.rest] };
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
  return { label: account ? `${provider} · ${account}` : provider, provider, account };
}

function currentRow(input: SimpleMenuInput): MenuCurrent {
  const { instances, selection, bot, loading } = input;
  const active = instances.find((instance) => instance.instanceId === selection.instanceId);
  const option = active?.models.options.find((candidate) => candidate.id === selection.model);
  const name = option ? modelOptionLabel(option) : selection.model;
  const detail = localModelDetail(option?.local);
  const row = { instance: active, label: modelName(active, selection.model, selection.variant), title: `${active ? `${engineDisplayName(active)} · ${name}${variantSuffix(active, selection.model, selection.variant)}` : name}${detail ? ` · ${detail}` : ""}`, warning: false, pending: false };
  if (!active) return loading ? { ...row, pending: true } : { ...row, meta: t("model.simple.unavailable"), warning: true };
  if (!option && input.refreshing === active.instanceId) return { ...row, pending: true };
  if (option?.orgBlocked) return { ...row, meta: t("model.orgBlocked"), warning: true, blocked: true };
  if (option?.needsCliUpdate) return { ...row, meta: t("engines.updateClaude"), warning: true, blocked: true };
  if (active.policy) return { ...row, meta: t("policy.managedBy", { organization: active.policy.organizationName }), warning: true };
  if (needsCli(active)) return { ...row, meta: t("model.setupRequired"), warning: true };
  if (needsSignIn(active) && !isCustomOnly(active) && !option?.custom) return { ...row, meta: t("model.signInRequired"), warning: true };
  if (bot.follows === true) return { ...row, meta: t("model.simple.botsModel", { name: bot.name }) };
  const family = signInFamily(active);
  const accounts = family ? instances.filter((instance) => signInFamily(instance) === family).length : 0;
  if (accounts > 1 || active.snapshot.chatgptPlan) return { ...row, meta: engineDisplayName(active) };
  return option?.provider || detail ? { ...row, meta: option?.provider ?? detail } : row;
}

export function simpleModelMenu(input: SimpleMenuInput): SimpleMenu {
  const { listed, selection, bot, expanded, probing } = input;
  const models = new Map(listed.map((instance) => [instance.instanceId, listedModels(instance)]));
  const total = listed.filter((instance) => !instance.policy && !needsCli(instance))
    .reduce((sum, instance) => sum + models.get(instance.instanceId)!.all.length, 0);
  const search = total > SIMPLE_SEARCH_AFTER || listed.some((instance) => takesTypedModels(instance) && !instance.policy && !needsCli(instance));
  const query = search ? input.query.trim() : "";
  const { subscription, api, custom } = splitEngineRail(listed);
  const ordered = [...subscription, ...api, ...custom];
  const current = ordered.find((instance) => instance.instanceId === selection.instanceId);
  const pinned: MenuFavorite[] = [];

  function groupBody(instance: InstanceInfo, provider: string, label: string): MenuGroupBody | null {
    if (instance.policy) return query ? null : { kind: "policy", organization: instance.policy.organizationName, ...(instance.policy.team ? { team: true } : {}) };
    if (needsCli(instance)) return query ? null : { kind: "setUp" };
    const { signedOut, own, all } = models.get(instance.instanceId)!;
    if (all.length === 0) return query ? null : signedOut ? { kind: "signIn" } : { kind: "empty", loading: input.refreshing === instance.instanceId };
    const currentSelection = instance.instanceId === selection.instanceId ? selection : undefined;
    const repeated = repeatedModelLabels(all);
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
    const open = expanded.has(instance.instanceId) || rest.length === 1;
    const rows = (open ? [...suggested, ...rest] : suggested).map(row);
    const looking = probing.has(instance.instanceId) && own.length === all.length;
    if (rows.length === 0 && !signedOut && !looking) return null;
    return {
      kind: "models", rows, total: all.length,
      toggle: rest.length > 1 ? (expanded.has(instance.instanceId) ? "less" : "more") : null,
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
    follow: !query && bot.follows === false,
    favorites,
    groups,
    search,
    query,
    results: query ? groups.reduce((sum, group) => sum + (group.body.kind === "models" ? group.body.rows.length : 0), 0) : null,
    empty: listed.length > 0 ? null : input.loading ? "loading" : "none",
    busy: input.loading || input.refreshing != null,
    hiddenSignedOut: input.hiddenSignedOut ?? 0,
  };
}
