import { useEffect, useState, useSyncExternalStore } from "react";

/** A "ready" said once for a page: true from the first time everything it waits for is `known`, or after `wait` ms, and
 * from then on, so what was drawn never goes away again. */
export function onceReady(): (key: string, known: boolean, wait: number) => boolean {
  let readyFor: string | null = null;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
  const settle = (key: string) => {
    if (readyFor === key) return;
    readyFor = key;
    for (const listener of listeners) listener();
  };
  return function useOnceReady(key, known, wait) {
    useEffect(() => {
      if (!key) return;
      if (known) { settle(key); return; }
      const late = setTimeout(() => settle(key), wait);
      return () => clearTimeout(late);
    }, [key, known, wait]);
    const settled = useSyncExternalStore(subscribe, () => readyFor === key, () => false);
    return key !== "" && (settled || known);
  };
}

/** The same for one screen, anew each time it is opened. */
export function useReady(known: boolean, wait: number): boolean {
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (settled) return;
    if (known) { setSettled(true); return; }
    const late = setTimeout(() => setSettled(true), wait);
    return () => clearTimeout(late);
  }, [settled, known, wait]);
  return settled || known;
}
