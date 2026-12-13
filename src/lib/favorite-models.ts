import { useSyncExternalStore } from "react";
import { suggestedModels } from "./custom-models";

const STORAGE_KEY = "omb-favorite-models";
const NONE: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
let current: ReadonlySet<string> | null = null;

export const favoriteKey = (instanceId: string, model: string) => `${instanceId}\n${model}`;

/** The model an older per-level key names: `instance\n["model","high"]` is a star on one level of `model`. */
function levelKeyModel(key: string): string | null {
  const separator = key.indexOf("\n");
  if (separator < 0) return null;
  const model = key.slice(separator + 1);
  if (!model.startsWith("[")) return null;
  try {
    const value: unknown = JSON.parse(model);
    return Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && typeof value[1] === "string" ? value[0] : null;
  } catch {
    return null;
  }
}

/** Stars are saved per model now. A star saved on one thinking level carries over to its model, so it stays visible in
 * the pickers that list each model once. The level key is kept for the menus that still list levels as rows. */
function withModels(entries: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (key: string) => { if (!seen.has(key)) { seen.add(key); out.push(key); } };
  for (const entry of entries) {
    add(entry);
    const separator = entry.indexOf("\n");
    const model = levelKeyModel(entry);
    if (separator >= 0 && model !== null) add(`${entry.slice(0, separator)}\n${model}`);
  }
  return out;
}

function read(): ReadonlySet<string> {
  if (current) return current;
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    const entries = Array.isArray(saved) ? saved.filter((entry): entry is string => typeof entry === "string") : [];
    const migrated = withModels(entries);
    current = new Set(migrated);
    if (migrated.length !== entries.length || migrated.some((entry, index) => entry !== entries[index])) {
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(migrated)); } catch {}
    }
  } catch {
    current = NONE;
  }
  return current;
}

/** The models starred on this device. */
export const favoriteModels = read;

export function toggleFavoriteModel(instanceId: string, model: string): void {
  const key = favoriteKey(instanceId, model);
  const next = new Set(read());
  const on = !next.delete(key);
  if (on) next.add(key);
  else for (const entry of next) {
    if (entry.startsWith(`${instanceId}\n`) && levelKeyModel(entry) === model) next.delete(entry);
  }
  current = next;
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify([...next])); } catch {}
  for (const listener of listeners) listener();
}

export function useFavoriteModels(): ReadonlySet<string> {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, read, read);
}

/** Favorites newest-first, then every other model in the order it was given. */
export function splitFavorites<T extends { id: string }>(
  options: readonly T[],
  instanceId: string,
  starred: ReadonlySet<string> = read(),
): { favorites: T[]; rest: T[] } {
  if (starred.size === 0) return { favorites: [], rest: [...options] };
  const byKey = new Map<string, T[]>();
  const rest: T[] = [];
  for (const option of options) {
    const key = favoriteKey(instanceId, option.id);
    if (!starred.has(key)) {
      rest.push(option);
      continue;
    }
    const list = byKey.get(key);
    if (list) list.push(option);
    else byKey.set(key, [option]);
  }
  const favorites: T[] = [];
  for (const key of [...starred].reverse()) {
    const found = byKey.get(key);
    if (found) favorites.push(...found);
  }
  return { favorites, rest };
}

export function favoritesFirst<T extends { id: string }>(
  options: readonly T[],
  instanceId: string,
  starred?: ReadonlySet<string>,
): T[] {
  const { favorites, rest } = splitFavorites(options, instanceId, starred);
  return favorites.length === 0 ? [...options] : [...favorites, ...rest];
}

/** The short suggestion list: every favorite, then the usual suggestions. The current model stays visible when favorites fill the list. */
export function suggestedWithFavorites<T extends { id: string }>(
  options: readonly T[],
  instanceId: string,
  defaultId: string,
  currentId: string | undefined,
  limit: number,
  starred?: ReadonlySet<string>,
): T[] {
  const { favorites, rest } = splitFavorites(options, instanceId, starred);
  if (favorites.length === 0) return suggestedModels(options, defaultId, currentId, limit);
  const fill = suggestedModels(rest, defaultId, currentId, Math.max(0, limit - favorites.length));
  const seen = new Set(favorites.map((option) => option.id));
  for (const option of fill) seen.add(option.id);
  const current = currentId !== undefined && !seen.has(currentId) ? rest.find((option) => option.id === currentId) : undefined;
  return current ? [...favorites, ...fill, current] : [...favorites, ...fill];
}

export function forgetFavoriteModelsForTest(): void {
  current = null;
}
