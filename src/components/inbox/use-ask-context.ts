import { useEffect, useState, useSyncExternalStore, type FocusEvent, type PointerEvent } from "react";
import type { InboxRow } from "../../../shared/inbox";
import type { Message } from "@/state/store";
import { api } from "@/state/api";
import { createThreadPrefetch, type PrefetchedPage } from "@/state/thread-prefetch";
import { ownerMayReadAheadHere } from "@/state/use-thread-prefetch";

const CONTEXT_PAGE = 8;

export function contextBefore(messages: readonly Message[]): Message[] {
  const out: Message[] = [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const one = messages[index]!;
    if (one.role === "user") break;
    if (one.role === "bot" && one.kind === "text" && one.text?.trim()) out.unshift(one);
  }
  return out;
}

const contextPath = (threadId: string, messageId: string) =>
  `/api/threads/${threadId}/messages?limit=${CONTEXT_PAGE}&before=${encodeURIComponent(messageId)}`;
const SEPARATOR = "\n";
const contextKey = (threadId: string, messageId: string) => `${threadId}${SEPARATOR}${messageId}`;

/** The page an ask's reading pane shows, read when the pointer or focus rests on its Inbox line, with the same limits
 * as a sidebar conversation. */
export const askContextPrefetch = createThreadPrefetch({
  read: (key, signal) => {
    const [threadId, messageId] = key.split(SEPARATOR) as [string, string];
    return api<PrefetchedPage>(contextPath(threadId, messageId), { background: true, signal });
  },
  allowed: ownerMayReadAheadHere,
  now: () => Date.now(),
  later: (run, ms) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
});

/** Hover and focus on an Inbox line. Touch has no hover: a tap is already the open. */
export function askContextIntent(row: Pick<InboxRow, "origin">) {
  const origin = row.origin;
  if (!origin?.messageId) return {};
  const owner = origin.groupId ?? origin.botId;
  const key = contextKey(origin.threadId, origin.messageId);
  return {
    onPointerEnter: (event: PointerEvent) => {
      if (event.pointerType !== "touch") askContextPrefetch.intend(owner, key);
    },
    onPointerLeave: () => askContextPrefetch.leave(key),
    onFocus: (_event: FocusEvent) => askContextPrefetch.intend(owner, key),
    onBlur: () => askContextPrefetch.leave(key),
  };
}

export function useAskContext(row: Pick<InboxRow, "id" | "origin">): Message[] {
  const threadId = row.origin?.threadId;
  const messageId = row.origin?.messageId;
  const [context, setContext] = useState<{ key: string; messages: Message[] } | null>(null);
  const key = threadId && messageId ? contextKey(threadId, messageId) : "";
  const ahead = useSyncExternalStore(askContextPrefetch.subscribe, () => (key ? askContextPrefetch.peek(key) : undefined), () => undefined);
  useEffect(() => (key ? askContextPrefetch.want(key) : undefined), [key]);
  useEffect(() => {
    if (!key || ahead) return;
    let live = true;
    void api<{ messages?: Message[] }>(contextPath(threadId!, messageId!), { background: true })
      .then((page) => { if (live) setContext({ key, messages: contextBefore(page?.messages ?? []) }); })
      .catch(() => { if (live) setContext({ key, messages: [] }); });
    return () => { live = false; };
  }, [key, threadId, messageId, ahead]);
  if (context?.key === key) return context.messages;
  return ahead ? contextBefore(ahead.messages) : [];
}
