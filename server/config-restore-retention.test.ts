import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import * as atomic from "./atomic.ts";
import { CONFIG_BACKUP_KEEP, listConfigBackups, writeConfigBackup } from "./config-backup.ts";
import { runConfigCli } from "./config-cli.ts";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "omb-restore-retention-"));
  dirs.push(dir);
  const path = join(dir, "config.json");
  const wanted = JSON.stringify({ language: "zh", computerName: "before" }, null, 2);
  const current = JSON.stringify({ language: "en", computerName: "current" });
  const names = Array.from({ length: CONFIG_BACKUP_KEEP }, (_, index) => writeConfigBackup(
    path, index === 0 ? wanted : JSON.stringify({ computerName: `saved-${index}` }), new Date(Date.UTC(2020, 0, 1, 0, 0, index)),
  )!);
  writeFileSync(path, current);
  const io = { log: vi.fn<(line: string) => void>(), error: vi.fn<(line: string) => void>() };
  const restore = () => runConfigCli(["restore", names[0]!, "--data-dir", dir, "--json"], io);
  return { dir, path, wanted, current, names, io, restore };
}

describe("config restore at the backup retention limit", () => {
  it("keeps both the selected source and the rollback copy at capacity", () => {
    const { dir, path, wanted, current, names, io, restore } = fixture();
    expect(restore()).toBe(0);
    expect(readFileSync(path, "utf8")).toBe(wanted);
    expect(existsSync(join(dir, names[0]!))).toBe(true);
    expect(readFileSync(join(dir, names[0]!), "utf8")).toBe(wanted);
    const result = JSON.parse(io.log.mock.calls[0]![0]) as { kept: string };
    expect(readFileSync(result.kept, "utf8")).toBe(current);
    expect(listConfigBackups(dir)).toHaveLength(CONFIG_BACKUP_KEEP);
    expect(existsSync(join(dir, names[1]!))).toBe(false);
  });

  it("can retry the same selected source after the target write fails", () => {
    const { dir, path, wanted, current, names, restore } = fixture();
    const write = atomic.writeFileAtomic;
    const failure = new Error("fixture target write failed");
    const injected = vi.spyOn(atomic, "writeFileAtomic").mockImplementation((target, data, options) => {
      if (target === path) throw failure;
      write(target, data, options);
    });
    expect(restore).toThrow(failure);
    expect(readFileSync(path, "utf8")).toBe(current);
    expect(existsSync(join(dir, names[0]!))).toBe(true);
    expect(readFileSync(join(dir, names[0]!), "utf8")).toBe(wanted);
    expect(listConfigBackups(dir)).toHaveLength(CONFIG_BACKUP_KEEP);

    injected.mockRestore();
    expect(restore()).toBe(0);
    expect(readFileSync(path, "utf8")).toBe(wanted);
    expect(readFileSync(join(dir, names[0]!), "utf8")).toBe(wanted);
    expect(listConfigBackups(dir)).toHaveLength(CONFIG_BACKUP_KEEP);
  });
});
