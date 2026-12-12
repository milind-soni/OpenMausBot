import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const reads = vi.hoisted(() => ({ maximum: Number.POSITIVE_INFINITY }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const readSync = ((fd: number, buffer: Buffer, offset: number, length: number, position: number) =>
    fs.readSync(fd, buffer, offset, Math.min(length, reads.maximum), position)) as typeof fs.readSync;
  return { ...fs, readSync };
});

import { readThreadEvents } from "./thread-events.ts";

const directories: string[] = [];
afterEach(() => {
  reads.maximum = Number.POSITIVE_INFINITY;
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "omb-inspector-short-reads-"));
  directories.push(directory);
  return { eventsDir: directory, nativeDir: join(directory, "native"), threadId: "fixture" };
}

const event = (index: number, text: string) => ({ eventId: `e${index}`, provider: "test", threadId: "fixture", createdAt: String(index), type: "content.delta", streamKind: "assistant_text", delta: text });
const line = (value: unknown) => `${JSON.stringify(value)}\n`;

it.each([1, 7, 101])("reads complete recent events when filesystem reads return at most %i bytes", (maximum) => {
  const input = fixture();
  const events = [event(1, "Earlier"), event(2, "报告🐭"), event(3, "Latest")];
  writeFileSync(join(input.eventsDir, "fixture.ndjson"), events.map(line).join(""));
  reads.maximum = maximum;
  const page = readThreadEvents({ ...input, limit: 2 });
  expect(page.entries.map(entry => entry.data)).toEqual(events.slice(-2));
  expect(page.total.runtime).toBe(3);
});

it("joins short reads across tail chunks and keeps the next appended event", () => {
  const input = fixture();
  const file = join(input.eventsDir, "fixture.ndjson");
  const first = event(1, "报告🐭".repeat(9_000));
  const second = event(2, "Latest");
  writeFileSync(file, line(first) + line(second) + "{broken}\n");
  reads.maximum = 211;
  expect(readThreadEvents({ ...input, limit: 2 }).entries.map(entry => entry.data)).toEqual([first, second]);
  const third = event(3, "Appended");
  appendFileSync(file, line(third));
  const page = readThreadEvents({ ...input, limit: 2 });
  expect(page.entries.map(entry => entry.data)).toEqual([second, third]);
  expect(page.total.runtime).toBe(4);
});

it("reads a final record without a newline and stops at an empty file", () => {
  const input = fixture();
  const file = join(input.eventsDir, "fixture.ndjson");
  const last = event(1, "No newline");
  writeFileSync(file, JSON.stringify(last));
  reads.maximum = 3;
  expect(readThreadEvents(input).entries.map(entry => entry.data)).toEqual([last]);
  writeFileSync(file, "");
  expect(readThreadEvents(input)).toEqual({ entries: [], total: { runtime: 0, native: 0 } });
});
