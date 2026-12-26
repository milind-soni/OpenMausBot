import type { WireGroup } from "../../shared/wire.ts";
import type { RequestAuth } from "../request-auth.ts";
import { personKey } from "../person-key.ts";
import { expect, it, vi } from "vitest";
import type { Store } from "../store.ts";
import { createArchiveRead } from "./archive-read.ts";

function fixture() {
  const journal = { prepare: vi.fn(() => "generation"), finish: vi.fn() };
  let archiveReadId: string | undefined = "generation";
  let latest = "report";
  const seen = vi.fn(), pending = vi.fn(() => false), patchTask = vi.fn();
  const store = {
    newestMessageId: () => latest,
    activePath: () => [{ id: latest }],
    groupByThread: () => undefined,
    botByThread: () => ({ id: "bot" }),
    taskByThread: () => ({ archivedAt: 123, archiveReadId }),
    patchTask,
  } as unknown as Store;
  const { prepareArchiveRead } = createArchiveRead({
    journal, archiveRecipient: () => undefined, inbox: { archiveItems: () => [], archiveSeen: vi.fn() },
    store, pending, place: { archiveItems: () => ["original"], archiveSeen: seen }, personRooms: { reads: null }, team: false, live: () => true,
    soleViewer: () => true, privateTo: () => null,
  });
  const commit = prepareArchiveRead({ kind: "loopback", desktopViewer: true, scopes: [] }, "task")!;
  return { journal, invalidate: () => { archiveReadId = undefined; }, commit, pending, patchTask, seen, reply: () => { latest = "reply"; } };
}

it("leaves an open request unread", () => {
  const { commit, pending, patchTask, seen } = fixture();
  pending.mockReturnValue(true);
  commit();
  expect(patchTask).not.toHaveBeenCalled();
  expect(seen).not.toHaveBeenCalled();
});

it("does not read a reply published by the archive", () => {
  const { commit, reply, patchTask, seen } = fixture();
  reply();
  commit();
  expect(patchTask).not.toHaveBeenCalled();
  expect(seen).not.toHaveBeenCalled();
});

it("stops at the original cursor if a reply arrives while saving it", () => {
  const { commit, reply, patchTask, seen } = fixture();
  patchTask.mockImplementation(reply);
  commit();
  expect(patchTask).toHaveBeenCalledWith("bot", "task", { unread: false, lastReadMessageId: "report" });
  expect(seen).not.toHaveBeenCalled();
});

it("marks only the archiver's room copies present before the archive save", () => {
  const reader = personKey({ id: "reader", email: "reader@example.invalid" });
  let revision = "original";
  const ids = ["original"];
  const archiveItems = vi.fn(() => [...ids]), archiveSeen = vi.fn(), seen = vi.fn();
  const auth = { kind: "session", session: { id: "reader", email: "reader@example.invalid" } } as RequestAuth;
  const store = {
    newestMessageId: () => "report",
    activePath: () => [{ id: "report" }],
    groupByThread: () => ({ id: "room" }),
    groupTaskByThread: () => ({ archivedAt: 123, archiveReadId: "room-generation" }),
  } as unknown as Store;
  const { prepareArchiveRead } = createArchiveRead({
    journal: { prepare: () => "room-generation", finish: vi.fn() }, archiveRecipient: () => reader, store, pending: () => false, place: { archiveItems: () => [], archiveSeen: seen }, inbox: { archiveItems, archiveSeen },
    personRooms: { reads: { unreadRevision: () => revision } as never, personMarkRoom: vi.fn(() => ({}) as WireGroup), personMarkThread: () => false },
    team: true, live: () => true, soleViewer: () => false, privateTo: () => null,
  });
  const commit = prepareArchiveRead(auth, "source")!;
  ids.push("later");
  commit();
  expect(archiveItems).toHaveBeenCalledWith(reader, "source");
  expect(archiveSeen).toHaveBeenCalledWith(reader, "source", ["original"]);
  expect(seen).not.toHaveBeenCalled();
  const stale = prepareArchiveRead(auth, "source")!;
  revision = "manual-unread";
  stale();
  expect(archiveSeen).toHaveBeenCalledTimes(1);
});

it("binds the snapshot to the archive and ignores a manual unread before commit", () => {
  const { journal, invalidate, commit, patchTask, seen } = fixture();
  expect(commit.archiveReadId).toBe("generation");
  expect(journal.prepare).toHaveBeenCalledWith({
    threadId: "task", newest: "report", cursor: "report",
    target: { kind: "bot", id: "bot" }, viewer: { kind: "sole", items: ["original"] },
  });
  invalidate();
  commit();
  expect(patchTask).not.toHaveBeenCalled();
  expect(seen).not.toHaveBeenCalled();
  expect(journal.finish).toHaveBeenCalledWith("generation");
});

it("keeps the snapshot when inbox persistence fails", () => {
  const { journal, commit, seen } = fixture();
  seen.mockImplementation(() => { throw new Error("storage"); });
  expect(commit).not.toThrow();
  expect(seen).toHaveBeenCalledWith("task", ["original"]);
  expect(journal.prepare).toHaveBeenCalledOnce();
  expect(journal.finish).not.toHaveBeenCalled();
});
