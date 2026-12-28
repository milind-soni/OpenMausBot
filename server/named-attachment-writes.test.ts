import { readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fault = vi.hoisted(() => ({ maxWrite: Infinity, stopAfter: Infinity, calls: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, open: async (...args: Parameters<typeof fs.open>) => {
    const handle = await fs.open(...args);
    const write = handle.write.bind(handle);
    handle.write = (async (buffer: Uint8Array, offset = 0, length = buffer.byteLength, position: number | null = null) => {
      if (fault.calls++ >= fault.stopAfter) return { bytesWritten: 0, buffer };
      return write(buffer, offset, Math.min(length, fault.maxWrite), position);
    }) as typeof handle.write;
    return handle;
  } };
});

import { ATTACHMENTS_DIR, __resetAttachmentAccountingForTests, attachmentStorageUsage, saveNamedAttachment } from "./attachments.ts";

const reset = () => {
  rmSync(ATTACHMENTS_DIR, { recursive: true, force: true });
  __resetAttachmentAccountingForTests();
};
beforeEach(() => {
  reset();
  Object.assign(fault, { maxWrite: Infinity, stopAfter: Infinity, calls: 0 });
});
afterEach(reset);

async function* chunks(...parts: Uint8Array[]) { yield* parts; }

it.each([1, 7, 101])("finishes each transferred attachment chunk when writes stop after %s bytes", async (maxWrite) => {
  fault.maxWrite = maxWrite;
  const first = Buffer.from("迁移🐭".repeat(20));
  const backing = new TextEncoder().encode("ignored" + "second part".repeat(15) + "ignored");
  const second = backing.subarray(7, backing.length - 7);
  const expected = Buffer.concat([first, second]);
  await expect(saveNamedAttachment("moved.txt", chunks(first, new Uint8Array(), second), expected.length)).resolves.toEqual({ stored: true });
  expect(readFileSync(join(ATTACHMENTS_DIR, "moved.txt"))).toEqual(expected);
  expect(attachmentStorageUsage().usedBytes).toBe(expected.length);
  expect(readdirSync(ATTACHMENTS_DIR)).toEqual(["moved.txt"]);
});

it.each([0, 1])("removes an incomplete attachment when writes stop making progress after %s calls", async (stopAfter) => {
  Object.assign(fault, { maxWrite: 7, stopAfter });
  const contents = Buffer.from("retained attachment contents");
  await expect(saveNamedAttachment("retry.txt", chunks(contents), contents.length)).rejects.toThrow("file write made no progress");
  expect(readdirSync(ATTACHMENTS_DIR)).toEqual([]);
  expect(attachmentStorageUsage().usedBytes).toBe(0);
  fault.stopAfter = Infinity;
  await expect(saveNamedAttachment("retry.txt", chunks(contents), contents.length)).resolves.toEqual({ stored: true });
  expect(readFileSync(join(ATTACHMENTS_DIR, "retry.txt"))).toEqual(contents);
});

it("keeps empty transferred files valid", async () => {
  await expect(saveNamedAttachment("empty.txt", chunks(new Uint8Array()), 0)).resolves.toEqual({ stored: true });
  expect(readFileSync(join(ATTACHMENTS_DIR, "empty.txt"))).toHaveLength(0);
});
