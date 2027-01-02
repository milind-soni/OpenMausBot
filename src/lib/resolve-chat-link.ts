import { placeId, placeKeyOf } from "../../shared/place-ids";

export function resolveChatLink<T extends { threadId: string }>(href: string | undefined, threads: readonly T[], source?: string | null) {
  const id = href && /^\/chat\/([\w-]+)$/.exec(href)?.[1];
  if (!id) return;
  const key = placeKeyOf(source ?? "");
  const target = key ? placeId(id, key) : id;
  const matches = threads.filter((thread) => thread.threadId === target);
  return matches.length === 1 ? matches[0] : undefined;
}
