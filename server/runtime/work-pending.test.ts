import { afterEach, describe, expect, it, vi } from "vitest";

import { view } from "../runtime-coordinator.ts";
import { openRuntimeStore, type RuntimeStore } from "./store.ts";
import { terminal, type Assignment, type Status } from "./types.ts";
import { pendingWork } from "./work-pending.ts";

const stores: RuntimeStore[] = [];
const open = () => { const store = openRuntimeStore(":memory:"); stores.push(store); return store; };
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

const row = (id: string, threadId: string, patch: Partial<Assignment> = {}): Assignment => ({
  id, rootId: id, depth: 0, origin: { kind: "person", source: "chat" }, requester: { kind: "person" },
  assignee: { botId: "bot", destination: { kind: "standing_thread", threadId } }, mode: "work", reply: "resume", brief: "Ask", status: "running",
  level: "ask", levelSource: "own", executions: 1, restarts: 0, createdAt: 1_000, startedAt: 1_000, lastActivityAt: 1_000, result: "", rework: false, version: 1, ...patch,
});
const THREADS = ["a", "b", "c", "d"];
const answers = (pending: () => ReadonlySet<string>) => THREADS.filter((threadId) => pending().has(threadId));

/** What was asked of one conversation at a time before. */
function asked(store: RuntimeStore, threadId: string): boolean {
  if (store.all({ nonTerminal: true, assigneeThreadId: threadId }).some((parent) => store.children(parent.id).some((child) => !terminal(child.status) && child.reply !== "none"))) return true;
  return store.all({ nonTerminal: true }).map((one) => view(one)).some((root) => !root.parentId && !root.groupId && root.threadId === threadId
    && (root.status === "waiting" || root.status === "resume"
      || ((root.status === "source" || root.status === "running")
        && store.children(root.id).some((child) => child.reply !== "none" && child.createdAt >= (root.startedAt ?? 0)))));
}

describe("the conversations that wait on work the runtime holds", () => {
  it("are the ones that asking each on its own gave, whatever the rows and after every change", () => {
    let seed = 20_261_226;
    const random = (below: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return Math.floor((seed / 2_147_483_648) * below); };
    const pick = <T,>(from: readonly T[]): T => from[random(from.length)]!;
    const status = () => pick<Status>(["queued", "running", "running", "needs_input", "waiting", "resume", "completed", "failed", "cancelled"]);
    const seen = { yes: 0, no: 0 };
    for (let round = 0; round < 250; round++) {
      const store = open(), pending = pendingWork(store), rows: Assignment[] = [];
      const check = () => {
        const wanted = THREADS.filter((threadId) => asked(store, threadId));
        expect(answers(pending), JSON.stringify(rows.map((one) => [one.id, one.parentId, one.status, one.reply, one.assignee.destination, one.createdAt, one.startedAt]))).toEqual(wanted);
        seen.yes += wanted.length;
        seen.no += THREADS.length - wanted.length;
      };
      for (let at = 0; at < 1 + random(7); at++) {
        const parent = rows.length && random(3) ? pick(rows) : undefined, threadId = pick(THREADS), startedAt = random(4) ? 1_000 + random(5) : undefined;
        const made = row(`w-${at}`, threadId, {
          status: status(), reply: pick(["resume", "resume", "poll", "none"]), createdAt: 1_000 + random(5), executions: 1 + random(2),
          assignee: { botId: "bot", destination: { kind: "standing_thread", threadId, ...(random(5) ? {} : { groupId: "room" }) } },
          ...(parent ? { parentId: parent.id, rootId: parent.rootId, depth: parent.depth + 1 } : {}), ...(startedAt === undefined ? { startedAt: undefined } : { startedAt }),
        });
        rows.push(made);
        store.insert(made, { kind: "enqueued" });
        check();
      }
      for (let change = 0; change < 3; change++) {
        const changed = pick(rows);
        changed.status = status();
        store.update(changed);
        check();
      }
    }
    expect(Math.min(seen.yes, seen.no)).toBeGreaterThan(500);
  });

  it("are read once however many conversations are asked about, and again only after a write", () => {
    const store = open(), all = vi.fn(store.all), pending = pendingWork({ ...store, all });
    store.insert(row("a1", "a"), { kind: "enqueued" });
    for (let run = 0; run < 2_000; run++) expect(pending().has(`run-${run}`)).toBe(false);
    expect(all).toHaveBeenCalledTimes(1);

    const child = row("b1", "b", { parentId: "a1", rootId: "a1", depth: 1, status: "queued" });
    const undone = () => store.transaction(() => {
      store.insert(child, { kind: "enqueued" });
      expect(answers(pending)).toEqual(["a"]);
      throw new Error("undone");
    });
    expect(undone).toThrow("undone");
    expect(answers(pending)).toEqual([]);
    store.transaction(() => {
      expect(undone).toThrow("undone");
      expect(answers(pending)).toEqual([]);
    });
    store.insert(child, { kind: "enqueued" });
    expect(answers(pending)).toEqual(["a"]);
    store.update({ ...child, status: "completed", outcome: "done", finishedAt: 2_000 });
    store.update({ ...row("a1", "a"), status: "completed", outcome: "done", finishedAt: 2_000 });
    expect(answers(pending)).toEqual([]);
    const reads = all.mock.calls.length;
    store.get("a1");
    store.events("a1");
    expect(answers(pending)).toEqual([]);
    expect(all).toHaveBeenCalledTimes(reads);
    expect(store.prune(3_000)).toBe(2);
    expect(answers(pending)).toEqual([]);
    expect(all).toHaveBeenCalledTimes(reads + 1);
  });
});
