import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { Store } from "../store.ts";
import type { PlaceInbox } from "./place-inbox.ts";
import type { PersonInbox } from "./person-inbox.ts";
import type { createPersonRooms } from "./room-reads.ts";

import { sameArchive, type archiveJournal, type ArchiveSnapshot } from "./archive-journal.ts";

export type ArchiveCommit = (() => void) & { archiveReadId: string };

interface ArchiveReadDeps {
  journal: Pick<ReturnType<typeof archiveJournal>, "prepare" | "finish">;
  store: Pick<Store, "activePath" | "newestMessageId" | "groupByThread" | "groupTaskByThread" | "markGroupThreadUnread" | "botByThread" | "taskByThread" | "patchTask">;
  personRooms: Pick<ReturnType<typeof createPersonRooms>, "personMarkRoom" | "personMarkThread" | "reads">;
  team: boolean;
  live(id: string): boolean;
  soleViewer(auth: RequestAuth): boolean;
  privateTo(threadId: string): string | null | undefined;
  pending(threadId: string): boolean;
  inbox: Pick<PersonInbox, "archiveItems" | "archiveSeen">;
  archiveRecipient(auth: RequestAuth): string | undefined;
  place: Pick<PlaceInbox, "archiveItems" | "archiveSeen"> | null | undefined;
}

export function createArchiveRead(deps: ArchiveReadDeps) {
  const { store, personRooms } = deps;

  function readCursor(threadId: string): { lastReadMessageId?: string } {
    const newest = store.activePath(threadId).at(-1)?.id;
    return newest ? { lastReadMessageId: newest } : {};
  }

  function prepareArchiveRead(auth: RequestAuth, threadId: string): ArchiveCommit | undefined {
    if (auth.kind === "loopback" && (!auth.desktopViewer || deps.team)) return;
    if (auth.kind === "session" && !deps.live(auth.session.id)) return;
    if (!deps.team && !deps.soleViewer(auth)) return;
    const person = auth.kind === "session" ? personKey(auth.session) : undefined;
    const recipient = deps.team ? deps.archiveRecipient(auth) : undefined;
    const items = deps.team
      ? (recipient ? deps.inbox.archiveItems(recipient, threadId) : [])
      : deps.place?.archiveItems(auth, threadId) ?? [];
    function snapshot(): ArchiveSnapshot | undefined {
      const room = store.groupByThread(threadId);
      const bot = room ? undefined : store.botByThread(threadId);
      if (!room && !bot) return;
      return {
        threadId, newest: store.newestMessageId(threadId), cursor: readCursor(threadId).lastReadMessageId,
        target: room ? { kind: "room", id: room.id } : { kind: "bot", id: bot!.id },
        viewer: deps.team && person
          ? { kind: "team", person, recipient, items, revision: personRooms.reads?.unreadRevision(room?.id, person, threadId) }
          : { kind: "sole", person, items },
      };
    }
    const saved = snapshot();
    if (!saved) return;
    const archiveReadId = deps.journal.prepare(saved);
    const cursor = saved.cursor ? { lastReadMessageId: saved.cursor } : {};
    const unchanged = () => {
      if (deps.pending(threadId) || (auth.kind === "session" && !deps.live(auth.session.id))) return false;
      if (deps.team ? deps.archiveRecipient(auth) !== recipient : !deps.soleViewer(auth)) return false;
      const current = snapshot();
      if (!current) return false;
      const task = current.target.kind === "room" ? store.groupTaskByThread(current.target.id, threadId)
        : store.taskByThread(current.target.id, threadId);
      return task && sameArchive(archiveReadId, saved, { ...current, archivedAt: task.archivedAt, archiveReadId: task.archiveReadId });
    };
    const apply = () => {
      if (!unchanged()) return;
      const room = store.groupByThread(threadId);
      if (room) {
        if (deps.team) {
          if (!personRooms.personMarkRoom?.(auth, room, false, threadId, "archive")) return;
        } else store.markGroupThreadUnread(room.id, threadId, false, cursor.lastReadMessageId);
      } else {
        const bot = store.botByThread(threadId);
        if (!bot) return;
        if (!personRooms.personMarkThread?.(auth, threadId, false, "archive")) {
          if (deps.team && (auth.kind !== "session" || deps.privateTo(threadId) !== personKey(auth.session))) return;
          store.patchTask(bot.id, threadId, { unread: false, ...cursor });
        }
      }
      if (!unchanged()) return;
      if (!deps.team) deps.place?.archiveSeen(threadId, items);
      else if (recipient && items.length) deps.inbox.archiveSeen(recipient, threadId, items);
    };
    return Object.assign(() => {
      try {
        apply();
        deps.journal.finish(archiveReadId);
      } catch {
        console.warn("Archive saved but read state is pending recovery");
      }
    }, { archiveReadId });
  }

  return { readCursor, prepareArchiveRead };
}
