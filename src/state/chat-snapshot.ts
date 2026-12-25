import { api, snapshotArrays } from "./api";
import { chatSnapshotPath, MESSAGE_PAGE_SIZE, takeFirstSnapshot } from "./first-snapshot";
import { noteSnapshotTails } from "./held-tails";
import { shortHeld } from "./message-history";
import { hydratedSelectedId } from "./snapshot-navigation";
import type { DepartmentMetaSnapshot } from "../../shared/departments";
import type { Action, AppState, Bot, Group, Message } from "./store";

export { SNAPSHOT_TAIL } from "./first-snapshot";

type ThreadPage = { messages: Message[]; hasMore?: boolean; activeLeafId?: string | null };
type Hydrate = Extract<Action, { type: "hydrate" }>;
export type ChatSnapshot = { home?: string; bots: Bot[]; groups?: Group[]; sections?: string[]; departmentMeta?: DepartmentMetaSnapshot; computerControl?: Hydrate["computerControl"]; botQueuedMessages?: Hydrate["botQueuedMessages"] };
type Read = <T>(path: string) => Promise<T>;

/**
 * Every bot and room, with one page of the conversations that may open and a tail of the others. The conversation the
 * snapshot will open on (or the one open by the time it lands) gets its whole page before it is applied; when that page
 * cannot be read, the tail is applied and paged back once the snapshot lands.
 */
export async function readChatSnapshot(current: () => Pick<AppState, "selectedId">, resumeId: string | undefined, read: Read = api): Promise<ChatSnapshot> {
  const path = chatSnapshotPath([current().selectedId, resumeId]);
  const started = await takeFirstSnapshot(path);
  const snapshot = snapshotArrays(started ? started as ChatSnapshot : await read<ChatSnapshot>(path), "bots");
  const filled = new Set<string>();
  for (;;) {
    const id = hydratedSelectedId(current().selectedId, snapshot.bots, snapshot.groups ?? [], resumeId, snapshot.home);
    const owner = snapshot.bots.find((bot) => bot.id === id);
    if (!shortHeld(owner) || filled.has(owner.threadId)) break;
    filled.add(owner.threadId);
    const page = await read<ThreadPage>(`/api/threads/${encodeURIComponent(owner.threadId)}/messages?limit=${MESSAGE_PAGE_SIZE}`).catch(() => null);
    if (!page) break;
    snapshot.bots = snapshot.bots.map((bot) => bot.id === owner.id && bot.threadId === owner.threadId
      ? { ...bot, messages: page.messages, hasMore: Boolean(page.hasMore), ...(page.activeLeafId !== undefined ? { activeLeafId: page.activeLeafId } : {}) }
      : bot);
  }
  noteSnapshotTails(snapshot.bots.filter((bot) => shortHeld(bot)));
  return snapshot;
}

export interface PeripheralSnapshotLoad<Key extends string = string> {
  key: Key;
  load: () => Promise<void>;
}

export function normalizeSnapshotFailure(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

export async function loadSnapshotBoundary<Key extends string>(
  loadChat: () => Promise<void>,
  peripherals: readonly PeripheralSnapshotLoad<Key>[],
  onPeripheralFailure: (part: PeripheralSnapshotLoad<Key>, error: Error) => void,
): Promise<boolean> {
  const chat = Promise.resolve().then(loadChat);
  for (const part of peripherals) {
    void Promise.resolve().then(part.load).catch((error) => onPeripheralFailure(part, normalizeSnapshotFailure(error)));
  }
  return chat.then(() => true, () => false);
}
