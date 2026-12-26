import { expect, it, vi } from "vitest";
import type { Store } from "../store.ts";
import { createArchiveRead } from "./archive-read.ts";

function fixture() {
  let latest = "report";
  const seen = vi.fn(), pending = vi.fn(() => false), patchTask = vi.fn();
  const store = {
    newestMessageId: () => latest,
    activePath: () => [{ id: latest }],
    groupByThread: () => undefined,
    botByThread: () => ({ id: "bot" }),
    taskByThread: () => ({ archivedAt: 123 }),
    patchTask,
  } as unknown as Store;
  const { prepareArchiveRead } = createArchiveRead({
    store, pending, seen, personRooms: {}, team: false, live: () => true,
    soleViewer: () => true, privateTo: () => null,
  });
  const commit = prepareArchiveRead({ kind: "loopback", desktopViewer: true, scopes: [] }, "task")!;
  return { commit, pending, patchTask, seen, reply: () => { latest = "reply"; } };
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
