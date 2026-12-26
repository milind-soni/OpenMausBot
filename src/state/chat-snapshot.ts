import { readTranscriptPosition } from "@/lib/transcript-follow";
import { readSnapshot, snapshotArrays } from "./api";
import { chatSnapshotPath, MESSAGE_PAGE_SIZE, takeFirstSnapshot } from "./first-snapshot";
import { noteSnapshotTails } from "./held-tails";
import { shortHeld } from "./message-history";
import { hydratedSelectedId } from "./snapshot-navigation";
import type { DepartmentMetaSnapshot } from "../../shared/departments";
import type { Action, AppState, Bot, Group, Message } from "./store";

export { SNAPSHOT_TAIL } from "./first-snapshot";

type ThreadPage = { messages: Message[]; hasMore?: boolean; activeLeafId?: string | null };
type Hydrate = Extract<Action, { type: "hydrate" }>;
export type ChatSnapshot = { cursor?: string; home?: string; bots: Bot[]; groups?: Group[]; sections?: string[]; departmentMeta?: DepartmentMetaSnapshot; computerControl?: Hydrate["computerControl"]; botQueuedMessages?: Hydrate["botQueuedMessages"] };
type Read = <T>(path: string) => Promise<T>;
type Open = Pick<AppState, "selectedId"> & Partial<Pick<AppState, "groups" | "pendingQueued">>;

/** The rooms a tail is too short for: one showing a queued message, which only its landed row in the snapshot clears, and
 * one the reader left partway up, which reopens at the row it was left at. */
const roomsHeldWhole = (groups: readonly Group[] = [], pendingQueued: AppState["pendingQueued"] = {}) => groups
  .filter((group) => pendingQueued[group.threadId]?.length || readTranscriptPosition(`${group.id}:${group.threadId}`)?.atEnd === false)
  .map((group) => group.id);

/**
 * Every bot and room, with one page of the conversations that may open and a tail of the others. The conversation the
 * snapshot will open on (or the one open by the time it lands) gets its whole page before it is applied, as does a room
 * that needs one by then; when a page cannot be read, the tail is applied and paged back once the conversation opens.
 */
export async function readChatSnapshot(current: () => Open, resumeId: string | undefined, read: Read = readSnapshot): Promise<ChatSnapshot> {
  const asking = current();
  const path = chatSnapshotPath([asking.selectedId, resumeId, ...roomsHeldWhole(asking.groups, asking.pendingQueued)]);
  const started = await takeFirstSnapshot(path);
  const snapshot = snapshotArrays(started ? started as ChatSnapshot : await read<ChatSnapshot>(path), "bots");
  const filled = new Set<string>();
  for (;;) {
    const { selectedId, pendingQueued } = current();
    const whole = new Set([hydratedSelectedId(selectedId, snapshot.bots, snapshot.groups ?? [], resumeId, snapshot.home), ...roomsHeldWhole(snapshot.groups, pendingQueued)]);
    const short = [...snapshot.bots, ...(snapshot.groups ?? [])].filter((held) => whole.has(held.id) && shortHeld(held) && !filled.has(held.threadId));
    if (!short.length) break;
    await Promise.all(short.map(async (owner) => {
      filled.add(owner.threadId);
      const page = await read<ThreadPage>(`/api/threads/${encodeURIComponent(owner.threadId)}/messages?limit=${MESSAGE_PAGE_SIZE}`).catch(() => null);
      if (!page) return;
      const fill = <T extends Bot | Group>(held: T): T => held === owner
        ? { ...held, messages: page.messages, hasMore: Boolean(page.hasMore), ...(page.activeLeafId !== undefined ? { activeLeafId: page.activeLeafId } : {}) }
        : held;
      snapshot.bots = snapshot.bots.map(fill);
      snapshot.groups = snapshot.groups?.map(fill);
    }));
  }
  noteSnapshotTails([...snapshot.bots, ...(snapshot.groups ?? [])].filter((held) => shortHeld(held)));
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
