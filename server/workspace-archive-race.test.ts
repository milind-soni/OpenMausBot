import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { memoryMovedText } from "./drivers/memory-search-text.ts";

const between = vi.hoisted(() => ({ run: null as null | (() => void), failArchiveWrite: false }));

vi.mock("./atomic.ts", async (actual) => {
  const real = await actual<typeof import("./atomic.ts")>();
  return {
    ...real,
    // Windows refuses the final rename while another program holds the file open, past the retries.
    writeFileAtomic: (...args: Parameters<typeof real.writeFileAtomic>) => {
      if (between.failArchiveWrite && String(args[0]).endsWith("archive.md")) throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
      return real.writeFileAtomic(...args);
    },
  };
});

vi.mock("./message-db.ts", async (actual) => {
  const real = await actual<typeof import("./message-db.ts")>();
  return {
    ...real,
    // Indexing MEMORY.md runs between its write and the archive strike: another process can edit the archive then.
    indexMemoryFile: (...args: Parameters<typeof real.indexMemoryFile>) => {
      if (args[1] === "MEMORY.md" && between.run) {
        const run = between.run;
        between.run = null;
        run();
      }
      return real.indexMemoryFile(...args);
    },
  };
});

const { readMemoryFile, updateMemory, workspaceDir, writeMemoryFile, writeMemoryTopic } = await import("./workspace.ts");

const BOT = "bot-archive-race";
const later = { source: "chat", now: new Date(2026, 8, 25, 12) };
const archivePath = () => join(workspaceDir(BOT), "memory", "archive.md");

describe("supersede into the archive while another process edits it", () => {
  beforeEach(() => {
    rmSync(DATA_DIR, { recursive: true, force: true });
    between.run = null;
    between.failArchiveWrite = false;
    writeMemoryFile(BOT, "- 2026-09-20 · Office: Lisbon\n");
    writeMemoryTopic(BOT, "archive.md", "- 2026-09-01 · Desk: 4B · moved 2026-09-15\n- 2026-09-02 · Badge: 17 · moved 2026-09-15\n");
  });

  it("keeps what the other process appended, and still strikes the entry", () => {
    between.run = () => appendFileSync(archivePath(), "- 2026-09-03 · Locker: 9 · moved 2026-09-16\n");
    expect(updateMemory(BOT, { action: "supersede", oldText: "Desk: 4B", text: "Desk: 7C" }, later)).not.toHaveProperty("unstruck");
    expect(readFileSync(archivePath(), "utf8")).toBe(
      "- 2026-09-01 · ~~Desk: 4B~~ · superseded 2026-09-25\n- 2026-09-02 · Badge: 17 · moved 2026-09-15\n- 2026-09-03 · Locker: 9 · moved 2026-09-16\n");
  });

  it("finds the entry where it moved to", () => {
    between.run = () => writeFileSync(archivePath(), `- 2026-08-30 · Parking: level 2 · moved 2026-09-14\n${readFileSync(archivePath(), "utf8")}`);
    updateMemory(BOT, { action: "supersede", oldText: "Desk: 4B", text: "Desk: 7C" }, later);
    expect(readFileSync(archivePath(), "utf8")).toBe(
      "- 2026-08-30 · Parking: level 2 · moved 2026-09-14\n- 2026-09-01 · ~~Desk: 4B~~ · superseded 2026-09-25\n- 2026-09-02 · Badge: 17 · moved 2026-09-15\n");
  });

  it("strikes nothing when only the lines under the entry were edited meanwhile", () => {
    writeMemoryTopic(BOT, "archive.md", "- 2026-09-01 · Deploy steps:\n  make ship\n- 2026-09-02 · Badge: 17 · moved 2026-09-15\n");
    const edited = "- 2026-09-01 · Deploy steps:\n  make deploy\n- 2026-09-02 · Badge: 17 · moved 2026-09-15\n";
    between.run = () => writeFileSync(archivePath(), edited);
    expect(updateMemory(BOT, { action: "supersede", oldText: "make ship", text: "Deploy with make release" }, later)).toMatchObject({ ok: true, unstruck: "- 2026-09-01 · Deploy steps:" });
    expect(readFileSync(archivePath(), "utf8")).toBe(edited);
  });

  it("keeps the saved value and says so when the archive cannot be written", () => {
    between.run = () => { between.failArchiveWrite = true; };
    const result = updateMemory(BOT, { action: "supersede", oldText: "Desk: 4B", text: "Desk: 7C" }, later);
    expect(result).toMatchObject({ ok: true, unstruck: "- 2026-09-01 · Desk: 4B · moved 2026-09-15" });
    expect(readMemoryFile(BOT).text).toBe("- 2026-09-20 · Office: Lisbon\n- 2026-09-25 · from chat · Desk: 7C\n");
  });

  it("saves the new value once and tells the bot when the entry it replaces was edited meanwhile", () => {
    const edited = "- 2026-09-01 · Desk: 4B, by the window · moved 2026-09-15\n- 2026-09-02 · Badge: 17 · moved 2026-09-15\n";
    between.run = () => writeFileSync(archivePath(), edited);
    const result = updateMemory(BOT, { action: "supersede", oldText: "Desk: 4B", text: "Desk: 7C" }, later);
    expect(result).toMatchObject({ ok: true, unstruck: "- 2026-09-01 · Desk: 4B · moved 2026-09-15" });
    expect(readFileSync(archivePath(), "utf8")).toBe(edited);
    expect(readMemoryFile(BOT).text).toBe("- 2026-09-20 · Office: Lisbon\n- 2026-09-25 · from chat · Desk: 7C\n");
    expect(memoryMovedText(result as never)).toContain("changed before it could be struck through");
  });
});
