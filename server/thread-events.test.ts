import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const readSync = vi.hoisted(() => ({ at: [] as number[] }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readSync: (fd: number, buffer: Buffer, offset: number, length: number, position: number | null) => {
      readSync.at.push(typeof position === "number" ? position : fd);
      return actual.readSync(fd, buffer, offset, length, position);
    },
  };
});

import { MAX_TAIL_BYTES, readRecentLines, readThreadEvents } from "./thread-events.ts";

const dirs: string[] = [];
function tmp() {
  const d = mkdtempSync(join(tmpdir(), "omb-thread-events-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const line = (o: unknown) => JSON.stringify(o) + "\n";
const runtime = (event: Record<string, unknown>) => ({ provider: "test", threadId: "t1", ...event });

describe("readThreadEvents", () => {
  it("returns an empty page when neither log exists", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    expect(readThreadEvents({ eventsDir, nativeDir, threadId: "t1" })).toEqual({
      entries: [],
      total: { runtime: 0, native: 0 },
    });
  });

  it("merges runtime and native lines by time, tagging their source", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    writeFileSync(
      join(eventsDir, "t1.ndjson"),
      line(runtime({ eventId: "e1", type: "turn.started", createdAt: "2026-08-17T10:00:00.000Z" })) +
        line(runtime({ eventId: "e2", type: "turn.completed", createdAt: "2026-08-17T10:00:02.000Z", ok: true })),
    );
    writeFileSync(
      join(nativeDir, "t1.ndjson"),
      line({ at: "2026-08-17T10:00:01.000Z", dir: "out", source: "claude.sdk.message", msg: { type: "user" } }),
    );
    const page = readThreadEvents({ eventsDir, nativeDir, threadId: "t1" });
    expect(page.total).toEqual({ runtime: 2, native: 1 });
    expect(page.entries.map((e) => [e.kind, e.at])).toEqual([
      ["runtime", "2026-08-17T10:00:00.000Z"],
      ["native", "2026-08-17T10:00:01.000Z"],
      ["runtime", "2026-08-17T10:00:02.000Z"],
    ]);
    expect(page.entries[1]).toMatchObject({ kind: "native", data: { dir: "out", msg: { type: "user" } } });
    expect(page.entries[0]).toMatchObject({ kind: "runtime", data: { eventId: "e1" } });
  });

  it("keeps a runtime notice, which reports without failing the turn", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    writeFileSync(
      join(eventsDir, "t1.ndjson"),
      line(runtime({ eventId: "e1", type: "runtime.notice", createdAt: "2026-08-17T10:00:00.000Z", message: "OpenCode no longer offers x" })) +
        line(runtime({ eventId: "e2", type: "runtime.notice", createdAt: "2026-08-17T10:00:01.000Z" })),
    );
    const page = readThreadEvents({ eventsDir, nativeDir, threadId: "t1" });
    expect(page.entries.map((entry) => (entry.data as { eventId: string }).eventId)).toEqual(["e1"]);
  });

  it("keeps budget exhaustion and its handoff while rejecting malformed cap events", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    const cap = runtime({ eventId: "cap", type: "cap.exhausted", createdAt: "2026-08-17T10:00:00.000Z", handoffPath: resolve("/fixture/handoff.json"), reason: "cap" });
    writeFileSync(join(eventsDir, "t1.ndjson"), [
      cap,
      { ...cap, eventId: "missing-path", handoffPath: undefined },
      { ...cap, eventId: "bad-path", handoffPath: 42 },
      { ...cap, eventId: "empty-path", handoffPath: "" },
      { ...cap, eventId: "blank-path", handoffPath: "   " },
      { ...cap, eventId: "missing-reason", reason: undefined },
      { ...cap, eventId: "bad-reason", reason: "timeout" },
    ].map(line).join(""));

    const page = readThreadEvents({ eventsDir, nativeDir, threadId: "t1" });

    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]).toMatchObject({ kind: "runtime", data: cap });
  });

  it("replays legacy relative handoff paths as absolute paths without dropping the event", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    const handoffPath = "legacy-data/handoffs/cap-old.md";
    const cap = runtime({ eventId: "legacy-cap", type: "cap.exhausted", createdAt: "1", handoffPath, reason: "cap" });
    writeFileSync(join(eventsDir, "t1.ndjson"), line(cap));
    const page = readThreadEvents({ eventsDir, nativeDir, threadId: "t1" });
    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]).toMatchObject({ kind: "runtime", data: { ...cap, handoffPath: resolve(handoffPath) } });
  });

  it("caps each log to its most recent `limit` lines and reports what it skipped", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    let body = "";
    for (let i = 0; i < 10; i++) {
      body += line(runtime({ eventId: `e${i}`, type: "content.delta", createdAt: `2026-08-17T10:00:${String(i).padStart(2, "0")}.000Z`, streamKind: "assistant_text", delta: String(i) }));
    }
    writeFileSync(join(eventsDir, "t1.ndjson"), body);
    const page = readThreadEvents({ eventsDir, nativeDir, threadId: "t1", limit: 3 });
    expect(page.entries.map((e) => (e.data as { eventId: string }).eventId)).toEqual(["e7", "e8", "e9"]);
    expect(page.total.runtime).toBe(10);
  });

  it("skips a corrupt line rather than failing the whole read", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    writeFileSync(
      join(eventsDir, "t1.ndjson"),
      line(runtime({ eventId: "e1", type: "turn.started", createdAt: "2026-08-17T10:00:00.000Z" })) +
        "{not json\n" +
        line(runtime({ eventId: "e2", type: "turn.completed", createdAt: "2026-08-17T10:00:02.000Z", ok: true })),
    );
    const page = readThreadEvents({ eventsDir, nativeDir, threadId: "t1" });
    expect(page.entries).toHaveLength(2);
    expect(page.total.runtime).toBe(3);
  });

  it("discards JSON-valid records that do not satisfy the inspector wire contract", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    writeFileSync(
      join(eventsDir, "t1.ndjson"),
      line(null) +
        line({ eventId: "incomplete", provider: "claude", threadId: "t1", createdAt: "1", type: "content.delta", streamKind: "assistant_text" }) +
        line({ eventId: "valid", provider: "claude", threadId: "t1", createdAt: "2", type: "content.delta", streamKind: "assistant_text", delta: "ok" }),
    );
    writeFileSync(join(nativeDir, "t1.ndjson"), line(null) + line({ at: "2", dir: "in", source: "claude", msg: {} }));
    const page = readThreadEvents({ eventsDir, nativeDir, threadId: "t1" });
    expect(page.entries.map((entry) => [entry.kind, (entry.data as { eventId?: string }).eventId])).toEqual([
      ["runtime", "valid"],
      ["native", undefined],
    ]);
    expect(page.total).toEqual({ runtime: 3, native: 2 });
  });

  it("validates subagent entries and usage, keeping an agentId-only heartbeat", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    const base = { provider: "claude", threadId: "t1", createdAt: "1", type: "subagent.updated", agentId: "agent" };
    writeFileSync(join(eventsDir, "t1.ndjson"),
      line({ ...base, eventId: "bad-entries", entries: [null] }) +
      line({ ...base, eventId: "bad-usage", usage: { input: "bad", output: 1 } }) +
      line({ ...base, eventId: "heartbeat" }));
    const page = readThreadEvents({ eventsDir, nativeDir, threadId: "t1" });
    expect(page.entries.map((entry) => (entry.data as { eventId?: string }).eventId)).toEqual(["heartbeat"]);
  });

  it("keeps a structured ask's questions and drops a malformed one", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    const base = {
      provider: "claude",
      threadId: "t1",
      type: "request.opened",
      requestType: "question",
      tool: "AskUserQuestion",
      summary: "Which framework?",
    };
    const question = { question: "Which framework?", header: "Stack", options: [{ label: "React" }] };
    writeFileSync(
      join(eventsDir, "t1.ndjson"),
      line({ ...base, eventId: "rich", createdAt: "1", questions: [question] }) +
        line({ ...base, eventId: "bad-option", createdAt: "2", questions: [{ question: "q", options: [{ hint: "x" }] }] }) +
        line({ ...base, eventId: "bad-question", createdAt: "3", questions: ["Which framework?"] }),
    );
    writeFileSync(join(nativeDir, "t1.ndjson"), "");
    const page = readThreadEvents({ eventsDir, nativeDir, threadId: "t1" });
    expect(page.entries.map((entry) => (entry.data as { eventId?: string }).eventId)).toEqual(["rich"]);
    expect(page.entries[0]!.data).toMatchObject({ questions: [question] });
  });

  it("replays an ask's origin and keeps events recorded before it existed", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    const base = {
      provider: "boatagent",
      threadId: "t1",
      type: "request.opened",
      requestType: "question",
      tool: "omb-ask",
      summary: "Which framework?",
    };
    writeFileSync(
      join(eventsDir, "t1.ndjson"),
      line({ ...base, eventId: "from-tool", createdAt: "1", origin: "tool" }) +
        line({ ...base, eventId: "from-output", createdAt: "2", origin: "output" }) +
        line({ ...base, eventId: "pre-origin", createdAt: "3" }) +
        line({ ...base, eventId: "bad-origin", createdAt: "4", origin: "elsewhere" }),
    );
    writeFileSync(join(nativeDir, "t1.ndjson"), "");
    const page = readThreadEvents({ eventsDir, nativeDir, threadId: "t1" });
    expect(page.entries.map((entry) => (entry.data as { eventId?: string }).eventId)).toEqual([
      "from-tool",
      "from-output",
      "pre-origin",
    ]);
  });

  it("rejects malformed retry telemetry while retaining a valid retry event", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    const retry = (eventId: string, attempt: unknown, delayMs: unknown, reason: unknown) =>
      runtime({ eventId, createdAt: eventId, type: "turn.retrying", attempt, delayMs, reason });
    writeFileSync(
      join(eventsDir, "t1.ndjson"),
      line(retry("fractional", 1.5, 1_000, "overloaded")) +
        line(retry("negative-attempt", -1, 1_000, "overloaded")) +
        line(retry("negative-delay", 1, -1, "overloaded")) +
        line(retry("infinite-delay", 1, Number.POSITIVE_INFINITY, "overloaded")) +
        line(retry("missing-reason", 1, 1_000, undefined)) +
        line(retry("valid-retry", 1, 1_000, "overloaded")),
    );

    const page = readThreadEvents({ eventsDir, nativeDir, threadId: "t1" });
    expect(page.entries.map((entry) => (entry.data as { eventId: string }).eventId)).toEqual(["valid-retry"]);
  });

  it("keeps walking backward when a corrupt tail record would otherwise consume the limit", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    const body = Array.from({ length: 20 }, (_, i) =>
      line(runtime({ eventId: `e${i}`, type: "content.delta", createdAt: `2026-08-17T10:00:${String(i).padStart(2, "0")}.000Z`, streamKind: "assistant_text", delta: String(i) })),
    ).join("");
    writeFileSync(join(eventsDir, "t1.ndjson"), body + "{broken}\n");
    const page = readThreadEvents({ eventsDir, nativeDir, threadId: "t1", limit: 3 });
    expect(page.entries.map((e) => (e.data as { eventId: string }).eventId)).toEqual(["e17", "e18", "e19"]);
    expect(page.total.runtime).toBe(21);
  });

  it("normalizes non-finite and fractional limits at the helper boundary", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    writeFileSync(join(eventsDir, "t1.ndjson"), line(runtime({ eventId: "e1", createdAt: "1", type: "turn.started" })) + line(runtime({ eventId: "e2", createdAt: "2", type: "turn.started" })));
    expect(readThreadEvents({ eventsDir, nativeDir, threadId: "t1", limit: Number.NaN }).entries).toHaveLength(2);
    expect(readThreadEvents({ eventsDir, nativeDir, threadId: "t1", limit: 1.9 }).entries).toHaveLength(1);
  });

  it("updates cached totals from appended bytes and preserves multibyte records across read chunks", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    const file = join(eventsDir, "t1.ndjson");
    writeFileSync(file, line(runtime({ eventId: "large", createdAt: "1", type: "turn.started", text: "🐭".repeat(40_000) })));
    expect(readThreadEvents({ eventsDir, nativeDir, threadId: "t1", limit: 2 }).total.runtime).toBe(1);

    appendFileSync(file, line(runtime({ eventId: "latest", createdAt: "2", type: "turn.started" })));
    const page = readThreadEvents({ eventsDir, nativeDir, threadId: "t1", limit: 2 });
    expect(page.total.runtime).toBe(2);
    expect(page.entries.map((entry) => (entry.data as { eventId: string }).eventId)).toEqual(["large", "latest"]);
    expect((page.entries[0]!.data as { text: string }).text.startsWith("🐭🐭")).toBe(true);
  });

  it("refuses a thread id that could escape the log directory", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    expect(() => readThreadEvents({ eventsDir, nativeDir, threadId: "../bots" })).toThrow(/thread id/);
  });
});

describe("readRecentLines", () => {
  /** A 9 MB log: beyond MAX_TAIL_BYTES, so a tail-only read never reaches position 0, but the whole-file
   * count scan does. */
  const bigLog = () => {
    const pad = "x".repeat(6_000);
    const rows = Array.from({ length: 1_500 }, (_, i) =>
      line(runtime({ eventId: `e${i}`, createdAt: "2026-08-17T10:00:00.000Z", type: "turn.started", text: pad })));
    rows.push(line(runtime({ eventId: "latest", createdAt: "2026-08-17T10:00:01.000Z", type: "turn.started" })));
    return rows.join("");
  };

  it("reads just the tail for a caller that wants no totals", () => {
    const eventsDir = tmp();
    const file = join(eventsDir, "t1.ndjson");
    writeFileSync(file, bigLog());
    readSync.at.length = 0;
    const wanted = readRecentLines(file, 300, (value): value is Record<string, unknown> => typeof value === "object" && value !== null, { total: false });
    expect(wanted.total).toBe(0);
    expect(wanted.lines.at(-1)).toMatchObject({ eventId: "latest" });
    expect(wanted.lines).toHaveLength(300);
    // Every read stayed inside the tail budget: the whole-file count scan never ran.
    expect(readSync.at.every((position) => position >= 0 && readSync.at.length > 0)).toBe(true);
    expect(readSync.at).not.toContain(0);
  });

  it("keeps exact totals for a caller that asks for them", () => {
    const eventsDir = tmp();
    const file = join(eventsDir, "t1.ndjson");
    writeFileSync(file, bigLog());
    readSync.at.length = 0;
    const wanted = readRecentLines(file, 300, (value): value is Record<string, unknown> => typeof value === "object" && value !== null);
    expect(wanted.total).toBe(1_501);
    expect(wanted.lines.at(-1)).toMatchObject({ eventId: "latest" });
    // The count scan reads the whole file, position 0 included.
    expect(readSync.at).toContain(0);
  });

  const isRow = (value: unknown): value is { id: number; text: string } => typeof value === "object" && value !== null;

  it.each([
    { cut: "at the start of a row", lastRowBytes: 65_536, firstId: 2 },
    { cut: "on the newline before a row", lastRowBytes: 65_535, firstId: 1 },
  ])("keeps every whole row of the last 8 MB, cut $cut, when the limit is never met", ({ lastRowBytes, firstId }) => {
    const file = join(tmp(), "t1.ndjson");
    const row = (id: number, bytes: number) => ({ id, text: "x".repeat(bytes - line({ id, text: "" }).length) });
    const rows = Array.from({ length: 129 }, (_, id) => row(id, id === 128 ? lastRowBytes : 65_536));
    const log = rows.map(line).join("");
    expect(log.length).toBeGreaterThan(MAX_TAIL_BYTES);
    writeFileSync(file, log);

    const { lines } = readRecentLines(file, 2_000, isRow, { total: false });

    expect(lines.map((entry) => entry.id)).toEqual(rows.slice(firstId).map((entry) => entry.id));
    expect(lines.every((entry) => entry.text === rows[entry.id]!.text)).toBe(true);
  });

  it.each([{ limit: 20, reachesStart: false }, { limit: 100, reachesStart: true }])(
    "keeps characters whose bytes fall in two chunks, for the last $limit rows",
    ({ limit, reachesStart }) => {
      const file = join(tmp(), "t1.ndjson");
      const rows = Array.from({ length: 40 }, (_, id) => ({ id, text: "报告🐭é".repeat(1_000 + id) }));
      const log = Buffer.from(rows.map(line).join(""));
      writeFileSync(file, log);
      readSync.at.length = 0;

      const { lines } = readRecentLines(file, limit, isRow, { total: false });

      expect(lines).toEqual(rows.slice(-limit));
      expect(readSync.at.includes(0)).toBe(reachesStart);
      expect(readSync.at.some((position) => (log[position]! & 0xc0) === 0x80)).toBe(true);
    },
  );

  it("accepts valid session.commands events and rejects malformed ones", () => {
    const eventsDir = tmp();
    const nativeDir = tmp();
    writeFileSync(
      join(eventsDir, "t1.ndjson"),
      line(runtime({
        eventId: "e-ok",
        type: "session.commands",
        createdAt: "2026-12-19T21:00:00.000Z",
        commands: [
          { name: "boost", description: "Deep mode", input: { hint: "task" } },
          { name: "plan", description: "Plan steps" },
        ],
      })) +
        line(runtime({
          eventId: "e-bad-list",
          type: "session.commands",
          createdAt: "2026-12-19T21:00:01.000Z",
          commands: "not-an-array",
        })) +
        line(runtime({
          eventId: "e-bad-hint",
          type: "session.commands",
          createdAt: "2026-12-19T21:00:02.000Z",
          commands: [{ name: "boost", description: "Deep", input: { hint: 42 } }],
        })),
    );
    const page = readThreadEvents({ eventsDir, nativeDir, threadId: "t1" });
    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]).toMatchObject({ kind: "runtime", data: { eventId: "e-ok", type: "session.commands" } });
  });
});
