import { useSyncExternalStore } from "react";

export interface SplitScreenThread {
  botId: string;
  threadId: string;
}

export interface SplitScreenSnapshot {
  left: SplitScreenThread | null;
  right: SplitScreenThread | null;
}

interface SplitScreenStoreApi extends SplitScreenSnapshot {
  setLeft: (thread: SplitScreenThread | null, returnFocusTarget?: HTMLElement | null) => void;
  setRight: (thread: SplitScreenThread | null, returnFocusTarget?: HTMLElement | null) => void;
  setBoth: (left: SplitScreenThread | null, right: SplitScreenThread | null) => void;
  clear: () => void;
  removeThreads: (botId: string, threadIds: readonly string[]) => void;
  removeOwner: (ownerId: string) => void;
  retainThreads: (ownerId: string, liveThreadIds: readonly string[], removedThreadIds?: readonly string[]) => void;
  reconcileOwners: (liveOwnerIds: ReadonlySet<string>) => void;
  isActive: () => boolean;
}

const listeners = new Set<() => void>();
let current: SplitScreenSnapshot = { left: null, right: null };
let returnFocusEl: HTMLElement | null = null;

function sameThread(a: SplitScreenThread | null, b: SplitScreenThread | null): boolean {
  return a === b || (a !== null && b !== null && a.botId === b.botId && a.threadId === b.threadId);
}

function setState(next: SplitScreenSnapshot): void {
  if (next.left === null && next.right === null) returnFocusEl = null;
  if (sameThread(current.left, next.left) && sameThread(current.right, next.right)) return;
  current = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): SplitScreenSnapshot {
  return current;
}

const actions = {
  setLeft: (thread: SplitScreenThread | null, returnFocusTarget?: HTMLElement | null) => {
    if (returnFocusTarget !== undefined) returnFocusEl = returnFocusTarget;
    setState({ left: thread, right: current.right });
  },
  setRight: (thread: SplitScreenThread | null, returnFocusTarget?: HTMLElement | null) => {
    if (returnFocusTarget !== undefined) returnFocusEl = returnFocusTarget;
    setState({ left: current.left, right: thread });
  },
  setBoth: (left: SplitScreenThread | null, right: SplitScreenThread | null) => setState({ left, right }),
  clear: () => setState({ left: null, right: null }),
  removeThreads: (botId: string, threadIds: readonly string[]) => {
    if (threadIds.length === 0) return;
    const removed = new Set(threadIds);
    const leftGone = current.left !== null && current.left.botId === botId && removed.has(current.left.threadId);
    const rightGone = current.right !== null && current.right.botId === botId && removed.has(current.right.threadId);
    if (!leftGone && !rightGone) return;
    setState({
      left: leftGone ? null : current.left,
      right: rightGone ? null : current.right,
    });
  },
  removeOwner: (ownerId: string) => {
    const leftGone = current.left !== null && current.left.botId === ownerId;
    const rightGone = current.right !== null && current.right.botId === ownerId;
    if (!leftGone && !rightGone) return;
    setState({
      left: leftGone ? null : current.left,
      right: rightGone ? null : current.right,
    });
  },
  retainThreads: (ownerId: string, liveThreadIds: readonly string[], removedThreadIds: readonly string[] = []) => {
    const live = new Set(liveThreadIds);
    const removed = new Set(removedThreadIds);
    const leftGone = current.left !== null && ((current.left.botId === ownerId && !live.has(current.left.threadId)) || removed.has(current.left.threadId));
    const rightGone = current.right !== null && ((current.right.botId === ownerId && !live.has(current.right.threadId)) || removed.has(current.right.threadId));
    if (!leftGone && !rightGone) return;
    setState({
      left: leftGone ? null : current.left,
      right: rightGone ? null : current.right,
    });
  },
  reconcileOwners: (liveOwnerIds: ReadonlySet<string>) => {
    const leftGone = current.left !== null && !liveOwnerIds.has(current.left.botId);
    const rightGone = current.right !== null && !liveOwnerIds.has(current.right.botId);
    if (!leftGone && !rightGone) return;
    setState({
      left: leftGone ? null : current.left,
      right: rightGone ? null : current.right,
    });
  },
  isActive: () => current.left !== null && current.right !== null,
};

function getState(): SplitScreenStoreApi {
  return { ...current, ...actions };
}

export function useSplitScreenStore(): SplitScreenStoreApi {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return { ...snapshot, ...actions };
}

useSplitScreenStore.getState = getState;
useSplitScreenStore.getReturnFocusEl = (): HTMLElement | null => returnFocusEl;
