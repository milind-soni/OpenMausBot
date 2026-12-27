import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { Store } from "../store.ts";
import type { PlaceInbox } from "./place-inbox.ts";
import type { PersonInbox } from "./person-inbox.ts";
import { RoomReadsUnavailable, type createPersonRooms } from "./room-reads.ts";

import { sameArchive, archiveJournal, type ArchiveSnapshot } from "./archive-journal.ts";

export type ArchiveCommit = (() => void) & { archiveReadId: string };

interface ArchiveReadDeps {
  journal: ReturnType<typeof archiveJournal>;
  recoverOwner(person: string | undefined, threadId: string): boolean;
  teamViewer(person: string, threadId: string): boolean;
  shared(threadId: string): boolean;
  store: Pick<Store, "activePath" | "newestMessageId" | "groupByThread" | "groupTaskByThread" | "markGroupThreadUnread" | "botByThread" | "taskByThread" | "patchTask">;
  personRooms: Pick<ReturnType<typeof createPersonRooms>, "broadcastRead" | "personMarkRoom" | "personMarkThread" | "reads">;
  team: boolean;
  live(id: string): boolean;
  soleViewer(auth: RequestAuth): boolean;
  privateTo(threadId: string): string | null | undefined;
  pending(threadId: string): boolean;
  inbox: Pick<PersonInbox, "archiveItems" | "archiveSeen">;
  archiveRecipient(auth: RequestAuth): string | undefined;
  place: Pick<PlaceInbox, "archiveItems" | "archiveSeen" | "ownerArchiveItems"> | null | undefined;
}

export function createArchiveRead(deps: ArchiveReadDeps) {
  const { store, personRooms } = deps;

  function readCursor(threadId: string): { lastReadMessageId?: string } {
    const newest = store.activePath(threadId).at(-1)?.id;
    return newest ? { lastReadMessageId: newest } : {};
  }

  function snapshot(threadId: string, person: string | undefined, recipient: string | undefined, items: string[]): ArchiveSnapshot | undefined {
    const room = store.groupByThread(threadId);
    const bot = room ? undefined : store.botByThread(threadId);
    if (!room && !bot) return;
    const shared = deps.team && (Boolean(room) || deps.shared(threadId));
    return {
      threadId, newest: store.newestMessageId(threadId), cursor: readCursor(threadId).lastReadMessageId,
      target: room ? { kind: "room", id: room.id } : { kind: "bot", id: bot!.id },
      viewer: deps.team && person
        ? { kind: "team", person, recipient, items, shared, revision: shared ? personRooms.reads?.unreadRevision(room?.id, person, threadId) : undefined }
        : { kind: "sole", person, items },
    };
  }

  function apply(archiveReadId: string, saved: ArchiveSnapshot, auth?: RequestAuth) {
    const { threadId, viewer } = saved;
    const { person, items } = viewer;
    const recipient = viewer.kind === "team" ? viewer.recipient : undefined;
    const unchanged = () => {
      if (deps.pending(threadId) || (auth?.kind === "session" && !deps.live(auth.session.id))) return false;
      if (viewer.kind === "team") {
        if (!deps.team || !deps.teamViewer(viewer.person, threadId)) return false;
        if (auth && deps.archiveRecipient(auth) !== recipient) return false;
        if (recipient && recipient !== viewer.person) return false;
        if (!viewer.shared && deps.privateTo(threadId) !== viewer.person) return false;
      } else if (deps.team || !(auth ? deps.soleViewer(auth) : deps.recoverOwner(person, threadId))) return false;
      const current = snapshot(threadId, person, recipient, items);
      if (!current) return false;
      const task = current.target.kind === "room" ? store.groupTaskByThread(current.target.id, threadId)
        : store.taskByThread(current.target.id, threadId);
      return task && sameArchive(archiveReadId, saved, { ...current, archivedAt: task.archivedAt, archiveReadId: task.archiveReadId });
    };
    if (!unchanged()) return;
    const room = store.groupByThread(threadId);
    if (viewer.kind === "team" && viewer.shared) {
      if (!auth) {
        if (!personRooms.reads) throw new Error("Team read storage unavailable");
        personRooms.reads.markRead(room?.id, viewer.person, threadId, saved.cursor);
        personRooms.broadcastRead(viewer.person, threadId, room ?? undefined);
      } else if (room) {
        if (!personRooms.personMarkRoom?.(auth, room, false, threadId, "archive")) return;
      } else if (!personRooms.personMarkThread?.(auth, threadId, false, "archive")) return;
    } else if (room) {
      store.markGroupThreadUnread(room.id, threadId, false, saved.cursor);
    } else {
      store.patchTask(saved.target.id, threadId, { unread: false, ...(saved.cursor ? { lastReadMessageId: saved.cursor } : {}) });
    }
    if (!unchanged()) return;
    if (viewer.kind === "sole") deps.place?.archiveSeen(threadId, items);
    else if (recipient && items.length) deps.inbox.archiveSeen(recipient, threadId, items);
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
    return prepare(threadId, person, recipient, items, auth);
  }

  function prepareAutomationRead(person: string, threadId: string, closeLine?: string): ArchiveCommit | undefined {
    if (deps.pending(threadId)) return;
    if (deps.team) {
      if (!deps.teamViewer(person, threadId)) return;
      return prepare(threadId, person, person, deps.inbox.archiveItems(person, threadId), undefined, closeLine);
    }
    if (!deps.recoverOwner(person, threadId)) return;
    return prepare(threadId, person, undefined, deps.place?.ownerArchiveItems(threadId) ?? [], undefined, closeLine);
  }

  function prepare(threadId: string, person: string | undefined, recipient: string | undefined, items: string[], auth?: RequestAuth, closeLine?: string): ArchiveCommit | undefined {
    let saved: ArchiveSnapshot | undefined;
    try {
      saved = snapshot(threadId, person, recipient, items);
    } catch (error) {
      if (error instanceof RoomReadsUnavailable) {
        console.warn("Skipping archive read update: room reads unavailable");
        return;
      }
      throw error;
    }
    if (!saved || (closeLine !== undefined && saved.newest !== closeLine)) return;
    const archiveReadId = deps.journal.prepare(saved);
    return Object.assign(() => {
      try {
        apply(archiveReadId, saved, auth);
        deps.journal.finish(archiveReadId);
      } catch {
        console.warn("Archive saved but read state is pending recovery");
      }
    }, { archiveReadId });
  }

  return { readCursor, prepareArchiveRead, prepareAutomationRead, recover: () => deps.journal.recover(apply) };
}

export function createArchiveHost({
  dataDir, teamMessages, personal, severalPeople, cloudOwnerSession, cloudOwnerPerson, cloudGuestDriven, awaiting, ...deps
}: Pick<ArchiveReadDeps, "store" | "personRooms" | "team" | "live" | "privateTo" | "shared"> & {
  dataDir: string;
  teamMessages: Pick<ReturnType<typeof import("./team-messages.ts").createTeamMessages>, "archiveViewer" | "archiveRecipient" | "inbox" | "archivePlace">;
  personal: boolean;
  severalPeople(): boolean;
  cloudOwnerSession(auth: RequestAuth): boolean;
  cloudOwnerPerson(person: string | undefined): boolean;
  cloudGuestDriven(id: string): boolean;
  awaiting(id: string): boolean;
}) {
  const { inbox, archiveViewer, archiveRecipient, archivePlace } = teamMessages;
  const { recover, ...reads } = createArchiveRead({
    ...deps, journal: archiveJournal(dataDir), teamViewer: archiveViewer, archiveRecipient, inbox, place: archivePlace,
    recoverOwner: (person, id) => !severalPeople() && (!personal || (cloudOwnerPerson(person) && !cloudGuestDriven(id))),
    soleViewer: auth => !severalPeople() && (!personal || cloudOwnerSession(auth)),
    pending: id => awaiting(id) || inbox.openAsks(id) > 0 || inbox.waiting(id).length > 0,
  });
  return {
    ...reads,
    recover() {
      try {
        const failed = recover();
        if (failed) console.warn("Could not recover archive reads:", failed);
      } catch {
        console.warn("Archive read journal unavailable");
      }
    },
  };
}
