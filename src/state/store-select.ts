import { useContext, useMemo, useSyncExternalStore } from "react";
import { useStore, type AppState } from "./store";
import { StoreSourceContext, type StoreActions, type StoreSource, type StoreValue } from "./store-context";

const scopedSources = new WeakMap<StoreValue, StoreSource>();
const noSubscription = () => () => { };

/** A store given as a plain value (a bot editor's, a preview's) changes by being given again, so it needs no
 * subscription: its reader is already a context reader of that value. */
function scopedSource(value: StoreValue): StoreSource {
  let source = scopedSources.get(value);
  if (!source) {
    source = { ...value, getState: () => value.state, subscribe: noSubscription };
    scopedSources.set(value, source);
  }
  return source;
}

/** Reads `StoreSourceContext` when rendered by React, returning `null` if invoked directly outside React (e.g. unit
 * tests that mock `useStore` and call a component function without a React dispatcher). */
function readStoreSourceContext(): StoreSource | null {
  try {
    const value = useContext(StoreSourceContext);
    return value && typeof value === "object" && "subscribe" in value ? value : null;
  } catch {
    return null;
  }
}

/** useStore only reads a context, and a component stays on one side of this branch, so calling it here is safe. */
function useStoreSource(optional = false): StoreSource | null {
  const source = readStoreSourceContext();
  if (source) return source;
  try {
    return scopedSource(useStore());
  } catch (error) {
    if (optional) return null;
    throw error;
  }
}

interface Selection<T> {
  state: AppState;
  selector: (state: AppState) => T;
  value: T;
}

/** Renders again only when the selected value changes under `equal`. A selector may be a new closure each render. */
export function useStoreSelector<T>(selector: (state: AppState) => T, equal: (a: T, b: T) => boolean = Object.is): T {
  const source = useStoreSource()!;
  let last: { current?: Selection<T> };
  try {
    last = useMemo<{ current?: Selection<T> }>(() => ({}), []);
  } catch {
    // Direct component invocation outside React (unit tests that mock useStore and call Component(props)).
    return selector(source.getState());
  }
  const read = () => {
    const state = source.getState();
    const previous = last.current;
    if (previous && previous.state === state && previous.selector === selector) return previous.value;
    const value = selector(state);
    const kept = previous && equal(previous.value, value) ? previous.value : value;
    last.current = { state, selector, value: kept };
    return kept;
  };
  return useSyncExternalStore(source.subscribe, read, read);
}

/** Like `useStoreSelector`, returning `fallback` when rendered outside `StoreProvider`. */
export function useOptionalStoreSelector<T>(
  selector: (state: AppState) => T,
  fallback: T,
  equal: (a: T, b: T) => boolean = Object.is,
): T {
  const source = useStoreSource(true);
  let last: { current?: Selection<T> };
  try {
    last = useMemo<{ current?: Selection<T> }>(() => ({}), []);
  } catch {
    return source ? selector(source.getState()) : fallback;
  }
  const read = () => {
    if (!source) return fallback;
    const state = source.getState();
    const previous = last.current;
    if (previous && previous.state === state && previous.selector === selector) return previous.value;
    const value = selector(state);
    const kept = previous && equal(previous.value, value) ? previous.value : value;
    last.current = { state, selector, value: kept };
    return kept;
  };
  return useSyncExternalStore(source ? source.subscribe : noSubscription, read, read);
}

/** The store's actions without its state: never renders again on a state change. */
export function useStoreActions(): StoreActions {
  return useStoreSource()!;
}

export function useStoreDispatch(): StoreActions["dispatch"] {
  return useStoreSource()!.dispatch;
}

/** For a selector that builds an array: equal when every item is the same object. */
export function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((item, index) => Object.is(item, b[index]));
}

/** For a selector that builds a record of slices: equal when every field is the same value. */
export function sameFields<T extends object>(a: T, b: T): boolean {
  const keys = Object.keys(a) as (keyof T)[];
  return keys.length === Object.keys(b).length && keys.every((key) => Object.is(a[key], b[key]));
}

/** For a selector that builds a set of ids: equal when it holds the same ids. */
export function sameIds(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((id) => b.has(id));
}
