import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { withAttachmentContents } from "./attachment-contents.ts";

const reads = vi.hoisted(() => ({ limit: Infinity, bytes: 0 }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number | null) {
      const count = fs.readSync(fd, buffer, offset, Math.min(length, reads.limit), position);
      reads.bytes += count;
      return count;
    },
  };
});

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "attachment-short-read-"));
  reads.limit = Infinity;
  reads.bytes = 0;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function contents(text: string, chunk: number): { text?: string; truncated?: boolean; error?: string } {
  const file = join(root, "11111111-2222-4333-8444-555555555555.txt");
  writeFileSync(file, text);
  reads.limit = chunk;
  const prompt = withAttachmentContents(`<attached-file path="${file}" />`, true, root);
  const envelope = /<attachment-contents>(.*?)<\/attachment-contents>/s.exec(prompt);
  expect(envelope).not.toBeNull();
  return JSON.parse(envelope![1]!);
}

it.each(["The final line matters.\nAll of this must reach the turn.", "你好，世界。\nAprès le café."])("finishes short reads before decoding %j", (text) => {
  const result = contents(text, 2);
  expect(result.text).toBe(text);
  expect(result.error).toBeUndefined();
  expect(result.truncated).toBeUndefined();
  expect(reads.bytes).toBe(Buffer.byteLength(text));
});

it("still stops at the inline budget and marks a long short-read upload truncated", () => {
  const result = contents("é".repeat(40_000), 4_093);
  expect(result.text).toBe("é".repeat(32_768));
  expect(result.truncated).toBe(true);
  expect(result.error).toBeUndefined();
  expect(reads.bytes).toBe(64 * 1024 + 1);
});
