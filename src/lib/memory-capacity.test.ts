import { expect, it, vi } from "vitest";

vi.mock("@/state/store", () => ({
  ApiError: class ApiError extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  },
  api: vi.fn(),
}));
vi.mock("./relay-server", () => ({ serverFetch: vi.fn() }));

import { api } from "@/state/store";
import { deleteMemoryDoc, saveMemoryDoc, subscribeMemoryCapacity, type MemoryCapacity } from "./memory";
import { serverFetch } from "./relay-server";

const capacity: MemoryCapacity = {
  lines: 260,
  bytes: 28_000,
  maxLines: 200,
  maxBytes: 24_000,
  loadedLines: 200,
  loadedBytes: 24_000,
  truncated: true,
  hash: "h",
};
const overview = { botId: "b1", workspacePath: "/w", index: capacity, topics: [], logs: [] };

function reply(status: number, body: unknown): Response {
  return { status, ok: status >= 200 && status < 300, statusText: "", json: () => Promise.resolve(body) } as Response;
}

it("publishes the capacity returned by a successful memory save, and nothing on conflict or error", async () => {
  const seen: number[] = [];
  const unsubscribe = subscribeMemoryCapacity((_botId, index) => seen.push(index.lines));
  vi.mocked(serverFetch).mockResolvedValueOnce(reply(200, { path: "MEMORY.md", text: "x", hash: "h2", exists: true, overview }));
  const saved = await saveMemoryDoc("b1", "MEMORY.md", "x", "h");
  expect(saved.ok).toBe(true);
  expect(seen).toEqual([260]);

  vi.mocked(serverFetch).mockResolvedValueOnce(reply(409, { current: "other", currentHash: "other-hash" }));
  const conflict = await saveMemoryDoc("b1", "MEMORY.md", "x", "h");
  expect(conflict.ok).toBe(false);
  vi.mocked(serverFetch).mockResolvedValueOnce(reply(500, { error: "broken" }));
  await expect(saveMemoryDoc("b1", "MEMORY.md", "x", "h")).rejects.toMatchObject({ status: 500 });
  expect(seen).toEqual([260]);
  unsubscribe();
});

it("keeps a mutation successful when its response has no publishable capacity", async () => {
  const seen: number[] = [];
  const unsubscribe = subscribeMemoryCapacity((_botId, index) => seen.push(index.lines));
  vi.mocked(serverFetch).mockResolvedValueOnce(reply(200, { path: "MEMORY.md", text: "x", hash: "h2", exists: true, overview: {} }));
  await expect(saveMemoryDoc("b1", "MEMORY.md", "x", "h")).resolves.toMatchObject({ ok: true });
  vi.mocked(api).mockResolvedValueOnce({ overview: {} });
  await expect(deleteMemoryDoc("b1", "memory/grok-bot-handover.md")).resolves.toEqual({ overview: {} });
  expect(seen).toEqual([]);
  unsubscribe();
});


it("publishes an older successful mutation when the newer attempted mutation fails", async () => {
  const botId = "b-order-failure";
  const seen: number[] = [];
  const unsubscribe = subscribeMemoryCapacity((_botId, index) => seen.push(index.lines));
  const deferred = <T,>() => {
    let resolve!: (value: T) => void, reject!: (error: unknown) => void;
    const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
  };
  const older = deferred<Response>();
  const newer = deferred<never>();
  vi.mocked(serverFetch).mockReturnValueOnce(older.promise);
  vi.mocked(api).mockReturnValueOnce(newer.promise);
  const olderSave = saveMemoryDoc(botId, "MEMORY.md", "old", "h");
  const newerDelete = deleteMemoryDoc(botId, "memory/grok-bot-handover.md");
  newer.reject(new Error("delete failed"));
  await expect(newerDelete).rejects.toThrow("delete failed");
  older.resolve(reply(200, { path: "MEMORY.md", text: "old", hash: "h2", exists: true, overview }));
  await expect(olderSave).resolves.toMatchObject({ ok: true });
  expect(seen).toEqual([260]);
  unsubscribe();
});

it("does not let an older mutation overwrite the capacity of a newer successful mutation", async () => {
  const seen: number[] = [];
  const unsubscribe = subscribeMemoryCapacity((_botId, index) => seen.push(index.lines));
  const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
  };
  const older = deferred<Response>();
  const newer = deferred<Response>();
  vi.mocked(serverFetch).mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
  const olderSave = saveMemoryDoc("b-order-success", "MEMORY.md", "old", "h");
  const newerSave = saveMemoryDoc("b-order-success", "MEMORY.md", "new", "h");
  newer.resolve(reply(200, { path: "MEMORY.md", text: "new", hash: "h3", exists: true, overview: { ...overview, index: { ...capacity, lines: 100 } } }));
  await expect(newerSave).resolves.toMatchObject({ ok: true });
  older.resolve(reply(200, { path: "MEMORY.md", text: "old", hash: "h2", exists: true, overview }));
  await expect(olderSave).resolves.toMatchObject({ ok: true });
  expect(seen).toEqual([100]);
  unsubscribe();
});
