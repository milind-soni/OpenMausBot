import { useSyncExternalStore } from "react";

/** How this device lists the sidebar: one-line rows, hidden, the order of its bots and rooms, and of a bot's conversations under it. */
export type SidebarSort = "manual" | "recent" | "name";
/** `recent`: by the time each row shows, whatever happened last. `created`: the newest conversation first. `unread`: the ones with something to read first, then by that time. */
export type SidebarThreadSort = "recent" | "created" | "unread";
export type SidebarView = { compact: boolean; hidden: boolean; sort: SidebarSort; threads: SidebarThreadSort };
/** Which bots and rooms are listed. It is never saved: a restart lists everything. */
export type SidebarShow = "all" | "working" | "waiting";

export const SIDEBAR_VIEW_KEY = "openmausbot.sidebarView.v1";
export const DEFAULT_SIDEBAR_VIEW: SidebarView = { compact: false, hidden: false, sort: "manual", threads: "recent" };

export function parseSidebarView(value: string | null): SidebarView {
  try {
    const saved: unknown = value ? JSON.parse(value) : null;
    if (!saved || typeof saved !== "object") return DEFAULT_SIDEBAR_VIEW;
    const { compact, hidden, sort, threads } = saved as Partial<Record<keyof SidebarView, unknown>>;
    return {
      compact: compact === true,
      hidden: hidden === true,
      sort: sort === "recent" || sort === "name" ? sort : "manual",
      threads: threads === "created" || threads === "unread" ? threads : "recent",
    };
  } catch {
    return DEFAULT_SIDEBAR_VIEW;
  }
}

type Recent = {
  tasks?: ReadonlyArray<{ updatedAt?: number; createdAt?: number; routineRunId?: string }> | null;
  messages?: ReadonlyArray<{ at: number }>;
  lastAt?: number;
  createdAt?: number;
};

/** When a bot or room last had something happen in a conversation the person can open. */
export function sidebarRecency({ tasks, messages, lastAt, createdAt }: Recent): number {
  const threads = (tasks ?? []).filter((task) => !task.routineRunId).map((task) => task.updatedAt ?? task.createdAt ?? 0);
  return Math.max(messages?.at(-1)?.at ?? 0, lastAt ?? 0, createdAt ?? 0, ...threads);
}

/** "manual" is the person's own order, returned as it is; ties in the others keep it too. */
export function sortSidebar<T extends Recent>(items: T[], sort: SidebarSort, name: (item: T) => string): T[] {
  if (sort === "manual") return items;
  if (sort === "name") return [...items].sort((a, b) => name(a).localeCompare(name(b), undefined, { sensitivity: "base" }));
  return items.map((item) => [sidebarRecency(item), item] as const).sort(([a], [b]) => b - a).map(([, item]) => item);
}

type Thread = { pinned?: boolean; unread?: boolean; createdAt?: number; updatedAt?: number; lastThreadOrderAt?: number };

/** The time the conversation's row shows: what happened in it last, else when it was made, else where the list itself has it. 0 when it has none. */
function threadActivity(task: Thread): number {
  for (const at of [task.updatedAt, task.lastThreadOrderAt, task.createdAt]) if (typeof at === "number" && Number.isFinite(at)) return at;
  return 0;
}

/** A bot's conversations as the sidebar lists them: pinned first, then by the person's choice. Ties keep the list's own order. */
export function sortSidebarThreads<T extends Thread>(tasks: readonly T[], sort: SidebarThreadSort): T[] {
  const time = (task: T) => (sort === "created" ? threadActivity({ createdAt: task.createdAt }) : threadActivity(task));
  return [...tasks].sort((a, b) => {
    const leads = Number(b.pinned === true) - Number(a.pinned === true);
    const unread = sort === "unread" ? Number(b.unread === true) - Number(a.unread === true) : 0;
    return leads || unread || time(b) - time(a);
  });
}

let view: SidebarView | null = null;
const listeners = new Set<() => void>();

function load(): SidebarView {
  try {
    return parseSidebarView(globalThis.localStorage?.getItem(SIDEBAR_VIEW_KEY) ?? null);
  } catch {
    return DEFAULT_SIDEBAR_VIEW;
  }
}

export function readSidebarView(): SidebarView {
  return (view ??= load());
}

function notify() {
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent) {
  if (event.key !== SIDEBAR_VIEW_KEY && event.key !== null) return;
  view = null;
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1 && typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== "undefined") window.removeEventListener("storage", onStorage);
  };
}

export function setSidebarView(patch: Partial<SidebarView>): void {
  view = { ...readSidebarView(), ...patch };
  try {
    globalThis.localStorage?.setItem(SIDEBAR_VIEW_KEY, JSON.stringify(view));
  } catch {
    // Full or blocked storage: the choice holds for this session.
  }
  notify();
}

export function useSidebarView(): SidebarView {
  return useSyncExternalStore(subscribe, readSidebarView, () => DEFAULT_SIDEBAR_VIEW);
}
