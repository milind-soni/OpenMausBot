import { useRef, useState } from "react";

const prefix = "openmausbot.automations.paused-by-all.";
const storageKey = (list: string) => prefix + list;

function read(list: string): readonly string[] {
  try {
    const ids: unknown = JSON.parse(sessionStorage.getItem(storageKey(list)) ?? "[]");
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function write(list: string, ids: readonly string[]) {
  try {
    if (ids.length) sessionStorage.setItem(storageKey(list), JSON.stringify(ids));
    else sessionStorage.removeItem(storageKey(list));
  } catch { /* no storage: kept while the page is open */ }
}

function loadLists() {
  const lists = new Map<string, readonly string[]>();
  try {
    for (let i = 0; i < sessionStorage.length; i++) {
      const key = sessionStorage.key(i);
      if (!key?.startsWith(prefix)) continue;
      const list = key.slice(prefix.length);
      lists.set(list, read(list));
    }
  } catch { /* storage unavailable */ }
  return lists;
}

/** The automations "Pause all" turned off in one list, so "Resume all" turns back on only those. Each list shown
 * (a department, a bot) keeps its own; it lasts while this window is open and is empty when none is kept. */
export function usePausedByAll(list: string): [ids: readonly string[], remember: (ids: readonly string[]) => void, latest: () => readonly string[], forget: (id: string) => void] {
  const [lists, setLists] = useState(loadLists);
  const current = useRef(lists);
  const latest = () => current.current.get(list) ?? [];
  const save = (key: string, ids: readonly string[]) => {
    const next = new Map(current.current);
    if (ids.length) next.set(key, ids);
    else next.delete(key);
    current.current = next;
    setLists(next);
    write(key, ids);
  };
  const forget = (id: string) => {
    for (const [key, ids] of current.current) {
      if (ids.includes(id)) save(key, ids.filter((kept) => kept !== id));
    }
  };
  return [lists.get(list) ?? [], (ids) => save(list, ids), latest, forget];
}
