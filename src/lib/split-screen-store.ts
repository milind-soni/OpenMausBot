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
  setLeft: (thread: SplitScreenThread | null) => void;
  setRight: (thread: SplitScreenThread | null) => void;
  setBoth: (left: SplitScreenThread | null, right: SplitScreenThread | null) => void;
  clear: () => void;
  removeThreads: (botId: string, threadIds: readonly string[]) => void;
  isActive: () => boolean;
}

const listeners = new Set<() => void>();
let current: SplitScreenSnapshot = { left: null, right: null };

function sameThread(a: SplitScreenThread | null, b: SplitScreenThread | null): boolean {
  return a === b || (a !== null && b !== null && a.botId === b.botId && a.threadId === b.threadId);
}

function setState(next: SplitScreenSnapshot): void {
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
  setLeft: (thread: SplitScreenThread | null) => setState({ left: thread, right: current.right }),
  setRight: (thread: SplitScreenThread | null) => setState({ left: current.left, right: thread }),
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
