import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { Store } from "../store.ts";
import type { PersonInbox } from "./person-inbox.ts";
import type { createPersonRooms } from "./room-reads.ts";

interface ArchiveReadDeps {
  store: Pick<Store, "activePath" | "newestMessageId" | "groupByThread" | "groupTaskByThread" | "markGroupThreadUnread" | "botByThread" | "taskByThread" | "patchTask">;
  personRooms: Pick<ReturnType<typeof createPersonRooms>, "personMarkRoom" | "personMarkThread" | "reads">;
  team: boolean;
  live(id: string): boolean;
  soleViewer(auth: RequestAuth): boolean;
  privateTo(threadId: string): string | null | undefined;
  pending(threadId: string): boolean;
  inbox: Pick<PersonInbox, "archiveItems" | "archiveSeen">;
  archiveRecipient(auth: RequestAuth): string | undefined;
  seen(auth: RequestAuth, threadId: string): void;
}

export function createArchiveRead(deps: ArchiveReadDeps) {
  const { store, personRooms } = deps;

  function readCursor(threadId: string): { lastReadMessageId?: string } {
    const newest = store.activePath(threadId).at(-1)?.id;
    return newest ? { lastReadMessageId: newest } : {};
  }

  function prepareArchiveRead(auth: RequestAuth, threadId: string): (() => void) | undefined {
    if (auth.kind === "loopback" && (!auth.desktopViewer || deps.team)) return;
    if (auth.kind === "session" && !deps.live(auth.session.id)) return;
    if (!deps.team && !deps.soleViewer(auth)) return;
    const recipient = deps.team ? deps.archiveRecipient(auth) : undefined;
    const items = recipient ? deps.inbox.archiveItems(recipient, threadId) : [];
    const newest = store.newestMessageId(threadId);
    const cursor = readCursor(threadId);
    const person = deps.team && auth.kind === "session" ? personKey(auth.session) : undefined;
    const revision = () => person ? personRooms.reads?.unreadRevision(store.groupByThread(threadId)?.id, person, threadId) : undefined;
    const initialRevision = revision();
    // Saving the archive can synchronously publish a new reply or request.
    const unchanged = () => revision() === initialRevision && newest === store.newestMessageId(threadId)
      && cursor.lastReadMessageId === readCursor(threadId).lastReadMessageId && !deps.pending(threadId);
    return () => {
      if (!unchanged()) return;
      const room = store.groupByThread(threadId);
      if (room) {
        if (store.groupTaskByThread(room.id, threadId)?.archivedAt === undefined) return;
        if (deps.team) {
          if (!personRooms.personMarkRoom?.(auth, room, false, threadId, "archive")) return;
        } else store.markGroupThreadUnread(room.id, threadId, false, cursor.lastReadMessageId);
      } else {
        const bot = store.botByThread(threadId);
        if (!bot || store.taskByThread(bot.id, threadId)?.archivedAt === undefined) return;
        if (!personRooms.personMarkThread?.(auth, threadId, false, "archive")) {
          if (deps.team && (auth.kind !== "session" || deps.privateTo(threadId) !== personKey(auth.session))) return;
          store.patchTask(bot.id, threadId, { unread: false, ...cursor });
        }
      }
      if (!unchanged()) return;
      if (!deps.team) deps.seen(auth, threadId);
      else if (recipient && items.length) deps.inbox.archiveSeen(recipient, threadId, items);
    };
  }

  return { readCursor, prepareArchiveRead };
}
