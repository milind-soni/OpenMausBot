import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ensureDirs, EVENTS_DIR, NATIVE_DIR } from "./config.ts";
import { appendThreadLog, bindThreadLogCapProvider, forgetThreadLogSize } from "./thread-log-rotation.ts";

const THREAD = "t-rotate-removed";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    // The thread's log is removed while the trim is committing its staged copy.
    rename: vi.fn(async (from: string, to: string) => {
      const { sweepThreadEventLogs } = await import("./thread-retention.ts");
      sweepThreadEventLogs(
        [
          {
            threadId: "t-rotate-removed",
            closedAt: Date.now() - 2 * 86_400_000,
            archivedAt: null,
            unread: false,
            busy: false,
            openDirectHandoff: false,
          },
        ],
        1,
      );
      return actual.rename(from, to);
    }),
  };
});

function writeLines(dir: string, count: number) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${THREAD}.ndjson`),
    Array.from(
      { length: count },
      (_, i) =>
        `${JSON.stringify({
          eventId: `ev-${i}`,
          provider: "fake",
          threadId: THREAD,
          createdAt: `2026-01-01T00:00:${String(i).padStart(4, "0")}.000Z`,
          type: "turn.started",
        })}\n`,
    ).join(""),
  );
}

describe("thread log rotation when the log is removed while it is trimmed", () => {
  beforeEach(() => {
    rmSync(EVENTS_DIR, { recursive: true, force: true });
    rmSync(NATIVE_DIR, { recursive: true, force: true });
    ensureDirs();
    forgetThreadLogSize(join(EVENTS_DIR, `${THREAD}.ndjson`));
    forgetThreadLogSize(join(NATIVE_DIR, `${THREAD}.ndjson`));
  });

  it("does not put the log back once it has been removed", async () => {
    writeLines(EVENTS_DIR, 80);
    const file = join(EVENTS_DIR, `${THREAD}.ndjson`);
    bindThreadLogCapProvider(() => 2000);
    await appendThreadLog(file, `${JSON.stringify({ eventId: "ev-80" })}\n`);
    expect(existsSync(file)).toBe(false);
    expect(readdirSync(EVENTS_DIR)).toEqual([]);
  });
});
