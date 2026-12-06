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
  let opened = 0;
  const route = createBoardToolRoutes({
    board, on: () => true, requireActive: () => {}, botId: () => "echo", threadId: () => "mkt-thread", readBody: async () => body,
    botName: (id) => ({ echo: "Echo", quill: "Quill" } as Record<string, string>)[id],
    rooms: () => [room], roomOf: () => room,
    openThread: () => { const threadId = `piece-${++opened}`; threads.add(threadId); return threadId; },
    ask: () => ({ ok: true, text: "asked" }),
    departments: () => ["Marketing", "Engineering"],
    person: (raw) => raw.toLowerCase() === "theo" ? { key: "p_theo", name: "Theo" }
      : raw.toLowerCase() === "dana" ? { error: "Dana can't see this room, so the piece can't be theirs." } : { error: `Nobody called "${raw}" is in Acme.` },
    tell: (_botId, threadId, to, title) => { told.push({ threadId, to: to.key, title }); },
    tooManyLaters: () => "stopped",
  });
  let body: unknown;
  const add = async (items: unknown[]) => {
    body = { items };
    return callRoute(route, { method: "POST", path: "/api/internal/board/add", auth: {} as RequestAuth });
  };
  return { board, add, told };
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
});
