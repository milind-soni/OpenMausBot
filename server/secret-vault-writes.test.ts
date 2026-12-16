import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fault = vi.hoisted(() => ({ maxBytes: Infinity, stopAfter: Infinity, calls: 0, closed: 0, syncedSizes: [] as number[] }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    writeSync: (fd: number, value: string | Uint8Array, offset = 0, length = value.length, position: number | null = null) => {
      if (fault.calls++ >= fault.stopAfter) return 0;
      const buffer = typeof value === "string" ? Buffer.from(value) : value;
      return fs.writeSync(fd, buffer, typeof value === "string" ? 0 : offset,
        Math.min(typeof value === "string" ? buffer.byteLength : length, fault.maxBytes), position);
    },
    fsyncSync: (fd: number) => { fault.syncedSizes.push(fs.fstatSync(fd).size); fs.fsyncSync(fd); },
    closeSync: (fd: number) => { fs.closeSync(fd); fault.closed += 1; },
  };
});

import { HELD_SECRET_MASK } from "./redact.ts";
import { SECRET_FOLDER, SecretVault } from "./secret-vault.ts";

let root: string;
const owner = { botId: "atlas", threadId: "thread-1" };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omb-secret-writes-"));
  Object.assign(fault, { maxBytes: Infinity, stopAfter: Infinity, calls: 0, closed: 0, syncedSizes: [] });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe.each(["card", "vault"] as const)("%s secret files", (kind) => {
  const name = kind === "card" ? "card-1" : "vault-item-1";
  const save = (vault: SecretVault, value: string) => kind === "card"
    ? vault.saveFile(owner, "card-1", value, { host: root, shown: root })
    : vault.mintFile(owner, "item-1", value, { host: root, shown: root });

  it.each([1, 7, 101])("writes the complete UTF-8 value before syncing when writes accept at most %s bytes", (maxBytes) => {
    fault.maxBytes = maxBytes;
    const vault = new SecretVault();
    const value = "synthetic credential 🐭 测试\n".repeat(12);
    const file = save(vault, value);
    expect(file).toBe(join(root, SECRET_FOLDER, owner.threadId, name));
    expect(readFileSync(file)).toEqual(Buffer.from(value));
    expect(fault.syncedSizes).toEqual([Buffer.byteLength(value)]);
    expect(fault.closed).toBe(1);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    if (kind === "card") expect(vault.savedFor("card-1")).toEqual({ file });
    expect(vault.scrub(value, owner.botId)).toBe(HELD_SECRET_MASK);
  });

  it.each([0, 1])("removes an incomplete file and allows a retry when writes stall after %s calls", (stopAfter) => {
    Object.assign(fault, { maxBytes: 7, stopAfter });
    const vault = new SecretVault();
    const value = "synthetic credential for retry";
    expect(() => save(vault, value)).toThrow("file write made no progress");
    expect(existsSync(join(root, SECRET_FOLDER, owner.threadId, name))).toBe(false);
    expect(fault.syncedSizes).toEqual([]);
    expect(fault.closed).toBe(1);
    expect(vault.savedFor("card-1")).toBeNull();

    fault.stopAfter = Infinity;
    const file = save(vault, value);
    expect(readFileSync(file, "utf8")).toBe(value);
    expect(fault.closed).toBe(2);
  });
});
