import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fault = vi.hoisted(() => ({ maxBytes: Infinity, stopAfter: Infinity, closed: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, open: async (...args: Parameters<typeof fs.open>) => {
    const handle = await fs.open(...args);
    if (String(args[0]).endsWith(".partial") && args[1] === "a") {
      const write = handle.write.bind(handle), close = handle.close.bind(handle);
      let calls = 0;
      handle.write = (async (buffer: Uint8Array, offset = 0, length = buffer.byteLength, position: number | null = null) => {
        if (calls++ >= fault.stopAfter) return { bytesWritten: 0, buffer };
        return write(buffer, offset, Math.min(length, fault.maxBytes), position);
      }) as typeof handle.write;
      handle.close = async () => { await close(); fault.closed += 1; };
    }
    return handle;
  } };
});

import { moveFilesRoute } from "./cloud-send-files.ts";

let dataDir: string;
const path = "workspaces/b1/report.csv";
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "omb-move-writes-"));
  Object.assign(fault, { maxBytes: Infinity, stopAfter: Infinity, closed: 0 });
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

async function send(whole: Buffer, offset: number, bytes: Buffer) {
  let answer: { status: number; body: unknown } | undefined;
  const query = new URLSearchParams({ path, size: String(whole.length), sha256: createHash("sha256").update(whole).digest("hex"), offset: String(offset), mode: "new" });
  await moveFilesRoute({ dataDir, bots: () => [{ id: "b1" }], owner: () => ({ person: "p_owner", name: "Amit" }) }, {
    path: "/api/cloud-send/files", method: "POST", url: new URL(`http://127.0.0.1/api/cloud-send/files?${query}`), auth: {} as never,
    req: Readable.from([bytes]) as never, res: { setHeader() {} } as never,
    json: ((_res: unknown, status: number, body: unknown) => { answer = { status, body }; }) as never,
    readBody: (async () => null) as never,
  });
  return answer;
}

const partials = () => readdirSync(join(dataDir, "tmp", "move-files")).filter((name) => name.endsWith(".partial"));

it.each([1, 7, 101])("acknowledges complete file parts when writes accept at most %s bytes", async (maxBytes) => {
  fault.maxBytes = maxBytes;
  const first = Buffer.from("first 🐭 rows\n".repeat(20)), second = Buffer.from("第二部分\n".repeat(20));
  const whole = Buffer.concat([first, second]);
  expect(await send(whole, 0, first)).toEqual({ status: 200, body: { received: first.length } });
  expect(partials()).toHaveLength(1);
  expect(readFileSync(join(dataDir, "tmp", "move-files", partials()[0]!))).toEqual(first);
  expect(await send(whole, first.length - 1, second)).toEqual({ status: 409, body: { received: first.length } });
  expect(await send(whole, first.length, second)).toEqual({ status: 201, body: { stored: true } });
  expect(readFileSync(join(dataDir, path))).toEqual(whole);
  expect(partials()).toEqual([]);
  expect(fault.closed).toBe(2);
});

it.each([0, 1])("resumes from bytes on disk after a write stalls on call %s", async (stopAfter) => {
  Object.assign(fault, { maxBytes: 7, stopAfter });
  const whole = Buffer.from("complete file contents that will be resumed");
  await expect(send(whole, 0, whole.subarray(0, 20))).rejects.toThrow("file write made no progress");
  expect(existsSync(join(dataDir, path))).toBe(false);
  expect(fault.closed).toBe(1);
  const partial = join(dataDir, "tmp", "move-files", partials()[0]!);
  const received = statSync(partial).size;
  expect(received).toBe(stopAfter * 7);
  expect(readFileSync(partial)).toEqual(whole.subarray(0, received));

  fault.stopAfter = Infinity;
  expect(await send(whole, 20, whole.subarray(20))).toEqual({ status: 409, body: { received } });
  expect(await send(whole, received, whole.subarray(received))).toEqual({ status: 201, body: { stored: true } });
  expect(readFileSync(join(dataDir, path))).toEqual(whole);
  expect(partials()).toEqual([]);
});

it("still creates an empty moved file without attempting a write", async () => {
  fault.stopAfter = 0;
  expect(await send(Buffer.alloc(0), 0, Buffer.alloc(0))).toEqual({ status: 201, body: { stored: true } });
  expect(readFileSync(join(dataDir, path))).toHaveLength(0);
  expect(fault.closed).toBe(1);
});
