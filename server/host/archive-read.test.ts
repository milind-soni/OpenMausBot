import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRoomReads } from "./room-reads.ts";
import type { WireGroup } from "../../shared/wire.ts";
import type { RequestAuth } from "../request-auth.ts";
import { personKey } from "../person-key.ts";
import { expect, it, vi } from "vitest";
import type { Store } from "../store.ts";
import { createArchiveRead } from "./archive-read.ts";

function fixture() {
  const journal = {
    prepare: vi.fn((_value: import("./archive-journal.ts").ArchiveSnapshot) => "generation"), finish: vi.fn(),
    recover(apply: (id: string, value: import("./archive-journal.ts").ArchiveSnapshot) => void) {
      apply("generation", this.prepare.mock.calls[0]![0]);
      return 0;
    },
  };
  const recoverOwner = vi.fn(() => true);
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
  const { prepareArchiveRead, recover } = createArchiveRead({
    journal, recoverOwner, teamViewer: () => false, shared: () => false, archiveRecipient: () => undefined, inbox: { archiveItems: () => [], archiveSeen: vi.fn() },
    store, pending, place: { ownerArchiveItems: () => ["original"], archiveItems: () => ["original"], archiveSeen: seen }, personRooms: { reads: null, broadcastRead: vi.fn() }, team: false, live: () => true,
    soleViewer: () => true, privateTo: () => null,
  });
  const commit = prepareArchiveRead({ kind: "loopback", desktopViewer: true, scopes: [] }, "task")!;
  return { recover, recoverOwner, journal, invalidate: () => { archiveReadId = undefined; }, commit, pending, patchTask, seen, reply: () => { latest = "reply"; } };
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

function teamFixture(reads: ReturnType<typeof createRoomReads>) {
  const reader = personKey({ id: "reader", email: "reader@example.invalid" });
  const ids = ["original"];
  const archiveItems = vi.fn(() => [...ids]), archiveSeen = vi.fn(), seen = vi.fn();
  const auth = { kind: "session", session: { id: "reader", email: "reader@example.invalid" } } as RequestAuth;
  const store = {
    newestMessageId: () => "report",
    activePath: () => [{ id: "report" }],
    groupByThread: () => ({ id: "room" }),
    groupTaskByThread: () => ({ archivedAt: 123, archiveReadId: "room-generation" }),
  } as unknown as Store;
  const prepare = vi.fn(() => "room-generation"), broadcastRead = vi.fn();
  const { prepareArchiveRead, prepareAutomationRead } = createArchiveRead({
    journal: { prepare, finish: vi.fn(), recover: () => 0 }, recoverOwner: () => false, teamViewer: () => true, shared: () => true, archiveRecipient: () => reader, store, pending: () => false, place: { ownerArchiveItems: () => ["original"], archiveItems: () => [], archiveSeen: seen }, inbox: { archiveItems, archiveSeen },
    personRooms: { reads, broadcastRead, personMarkRoom: vi.fn(() => ({}) as WireGroup), personMarkThread: () => false },
    team: true, live: () => true, soleViewer: () => false, privateTo: () => null,
  });
  return { prepareArchiveRead, prepareAutomationRead, auth, ids, archiveItems, archiveSeen, seen, reader, prepare, broadcastRead };
}

it("allows a manual archive without a read update if the room file cannot load", () => {
  const dir = mkdtempSync(join(tmpdir(), "archive-read-"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const file = join(dir, "room-reads.json");
    const original = JSON.stringify({ version: 2, reads: {} });
    writeFileSync(file, original);
    const { prepareArchiveRead, auth, prepare, archiveSeen } = teamFixture(createRoomReads(dir));
    expect(prepareArchiveRead(auth, "source")).toBeUndefined();
    expect(warn).toHaveBeenCalledWith("Skipping archive read update: room reads unavailable");
    expect(prepare).not.toHaveBeenCalled();
    expect(archiveSeen).not.toHaveBeenCalled();
    expect(readFileSync(file, "utf8")).toBe(original);
  } finally {
    warn.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("marks only the archiver's room copies present before the archive save", () => {
  let revision = "original";
  const { prepareArchiveRead, auth, ids, archiveItems, archiveSeen, seen, reader } =
    teamFixture({ unreadRevision: () => revision } as never);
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

it("recovers a saved archive only while the owner and message still match", () => {
  const { recover, recoverOwner, patchTask, seen, reply } = fixture();
  recoverOwner.mockReturnValueOnce(false);
  recover();
  expect(patchTask).not.toHaveBeenCalled();
  recover();
  expect(patchTask).toHaveBeenCalledTimes(1);
  expect(seen).toHaveBeenCalledWith("task", ["original"]);
  reply();
  recover();
  expect(patchTask).toHaveBeenCalledTimes(1);
  expect(seen).toHaveBeenCalledOnce();
});

it("marks only the verified automation reader and skips a newer line", () => {
  const markRead = vi.fn();
  const { reader, prepareAutomationRead, archiveSeen, broadcastRead } = teamFixture({ unreadRevision: () => undefined, markRead } as never);
  expect(prepareAutomationRead(reader, "source", "earlier")).toBeUndefined();
  expect(markRead).not.toHaveBeenCalled();
  const commit = prepareAutomationRead(reader, "source", "report")!;
  expect(commit.archiveReadId).toBe("room-generation");
  commit();
  expect(broadcastRead).toHaveBeenCalledExactlyOnceWith(reader, "source", { id: "room" });
  expect(markRead).toHaveBeenCalledExactlyOnceWith("room", reader, "source", "report");
  expect(archiveSeen).toHaveBeenCalledExactlyOnceWith(reader, "source", ["original"]);
});
