import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createBoard } from "../board/host.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createBoardToolRoutes } from "./board-tools.ts";
import { callRoute } from "./call-route.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function tools() {
  const dir = mkdtempSync(join(tmpdir(), "omb-board-tools-"));
  dirs.push(dir);
  const room = { id: "mkt", name: "Marketing", memberIds: ["echo", "quill"] };
  const threads = new Set(["mkt-thread"]);
  const board = createBoard({ dataDir: dir, log: () => {}, alive: (_groupId, threadId) => threads.has(threadId), roomBots: (groupId) => (groupId === room.id ? room.memberIds : null) });
  const told: Array<{ threadId: string; to: string; title: string }> = [];
  const doneCalls: Array<{ botId: string; threadId: string }> = [];
  let opened = 0;
  let currentThread = "mkt-thread";
  let currentEpoch: number | undefined;
  const route = createBoardToolRoutes({
    board, on: () => true, requireActive: () => {}, botId: () => "echo", threadId: () => currentThread, readBody: async () => body,
    botName: (id) => ({ echo: "Echo", quill: "Quill" } as Record<string, string>)[id],
    rooms: () => [room], roomOf: () => room,
    openThread: () => { const threadId = `piece-${++opened}`; threads.add(threadId); return threadId; },
    ask: () => ({ ok: true, text: "asked" }),
    departments: () => ["Marketing", "Engineering"],
    person: (raw) => raw.toLowerCase() === "theo" ? { key: "p_theo", name: "Theo" }
      : raw.toLowerCase() === "dana" ? { error: "Dana can't see this room, so the piece can't be theirs." } : { error: `Nobody called "${raw}" is in Acme.` },
    tell: (_botId, threadId, to, title) => { told.push({ threadId, to: to.key, title }); },
    tooManyLaters: () => "stopped",
    claimEpoch: () => currentEpoch,
    onDone: (botId, threadId) => { doneCalls.push({ botId, threadId }); },
  });
  let body: unknown;
  const add = async (items: unknown[]) => {
    body = { items };
    return callRoute(route, { method: "POST", path: "/api/internal/board/add", auth: {} as RequestAuth });
  };
  const list = async (args: Record<string, unknown> = {}) => {
    body = args;
    return callRoute(route, { method: "POST", path: "/api/internal/board/list", auth: {} as RequestAuth });
  };
  const update = async (args: Record<string, unknown>, opts: { threadId?: string; epoch?: number } = {}) => {
    currentThread = opts.threadId ?? "mkt-thread";
    currentEpoch = opts.epoch;
    body = args;
    return callRoute(route, { method: "POST", path: "/api/internal/board/update", auth: {} as RequestAuth });
  };
  return { board, add, list, update, told, doneCalls };
}

describe("board_add's for", () => {
  it("names a bot of the room, a department, or a person, who is told in their inbox", async () => {
    const { board, add, told } = tools();
    const added = await add([
      { key: "copy", title: "Write the copy", for: "Quill" },
      { key: "build", title: "Build the page", for: "@engineering" },
      { key: "ship", title: "Ship the page", for: "Theo" },
    ]);
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const [copy, build, ship] = board.list();
    expect(copy).toMatchObject({ title: "Write the copy", forBotId: "quill" });
    expect(build).toMatchObject({ title: "Build the page", forDepartment: "Engineering" });
    expect(build!.forBotId).toBeUndefined();
    expect(ship).toMatchObject({ title: "Ship the page", forPerson: { key: "p_theo", name: "Theo" } });
    expect(told).toEqual([{ threadId: ship!.threadId, to: "p_theo", title: "Ship the page" }]);
  });

  it("refuses, opening nothing, someone who can't see the room or a name that is nobody's", async () => {
    const { board, add } = tools();
    expect(await add([{ key: "a", title: "Launch email", for: "Dana" }])).toMatchObject({ status: 400, body: { error: expect.stringContaining("can't see this room") } });
    expect(await add([{ key: "a", title: "Launch email", for: "Zed" }])).toMatchObject({ status: 400, body: { error: expect.stringContaining("Nobody called") } });
    expect(board.list()).toEqual([]);
  });

  it("refuses adding an item that depends on an already failed or cancelled item, opening nothing", async () => {
    const { board, add } = tools();
    await add([{ key: "first", title: "First step" }]);
    const first = board.list()[0]!;
    board.move(first.threadId, { move: "cancel" }, { kind: "person", person: "p_mira" });
    const bad = await add([{ key: "second", title: "Second step", needs: [first.threadId] }]);
    expect(bad).toMatchObject({ status: 400, body: { error: expect.stringContaining("already cancelled") } });
    expect(board.list()).toHaveLength(1);
  });

  it("annotates blocked dependencies and set-aside notes in board_list", async () => {
    const { board, add, list } = tools();
    await add([
      { key: "a", title: "Draft copy" },
      { key: "b", title: "Publish copy", needs: ["a"] },
      { key: "c", title: "Watch deploy" },
    ]);
    const items = board.list();
    const a = items.find((one) => one.title === "Draft copy")!;
    const b = items.find((one) => one.title === "Publish copy")!;
    const c = items.find((one) => one.title === "Watch deploy")!;
    board.move(a.threadId, { move: "take", botId: "echo" }, { kind: "dispatcher" });
    board.move(a.threadId, { move: "failed", result: "No access" }, { kind: "bot", botId: "echo" });
    board.move(c.threadId, { move: "take", botId: "echo" }, { kind: "dispatcher" });
    board.move(c.threadId, { move: "later", at: Date.now() + 300_000, note: "Check CI status" }, { kind: "bot", botId: "echo" });
    const listed = await list();
    expect(listed.status).toBe(200);
    const text = (listed.body as { text: string }).text;
    expect(text).toContain(`${b.threadId} [waiting] Publish copy`);
    expect(text).toContain(`blocked by failed ${a.threadId}`);
    expect(text).toContain("set aside until ");
    expect(text).toContain("Check CI status");
  });

  it("rejects stale-epoch board_update and notifies onDone when completing own thread", async () => {
    const { board, add, update, doneCalls } = tools();
    await add([{ key: "a", title: "Draft copy" }]);
    const a = board.list()[0]!;
    const first = board.move(a.threadId, { move: "take", botId: "echo" }, { kind: "dispatcher" });
    board.move(a.threadId, { move: "release" }, { kind: "dispatcher" });
    const second = board.move(a.threadId, { move: "take", botId: "echo" }, { kind: "dispatcher" });
    const stale = await update({ move: "done", text: "Old turn" }, { threadId: a.threadId, epoch: first.holder!.epoch });
    expect(stale.status).toBe(409);
    expect(doneCalls).toEqual([]);
    const fresh = await update({ move: "done", text: "New turn" }, { threadId: a.threadId, epoch: second.holder!.epoch });
    expect(fresh.status).toBe(200);
    expect(doneCalls).toEqual([{ botId: "echo", threadId: a.threadId }]);
  });
});
