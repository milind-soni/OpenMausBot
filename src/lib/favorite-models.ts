import { useSyncExternalStore } from "react";
import { suggestedModels } from "./custom-models";

const STORAGE_KEY = "omb-favorite-models";
const NONE: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
let current: ReadonlySet<string> | null = null;

export const favoriteKey = (instanceId: string, model: string) => `${instanceId}\n${model}`;

function read(): ReadonlySet<string> {
  if (current) return current;
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    current = Array.isArray(saved) ? new Set(saved.filter((entry): entry is string => typeof entry === "string")) : NONE;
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
  if (!next.delete(key)) next.add(key);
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
