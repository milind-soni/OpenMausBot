import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fault = vi.hoisted(() => ({ maxBytes: Infinity, stopAfter: Infinity, closed: 0, noLinks: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, link: async (...args: Parameters<typeof fs.link>) => {
    if (fault.noLinks) throw Object.assign(new Error("operation not supported"), { code: "ENOTSUP" });
    return fs.link(...args);
  }, open: async (...args: Parameters<typeof fs.open>) => {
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
  Object.assign(fault, { maxBytes: Infinity, stopAfter: Infinity, closed: 0, noLinks: false });
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

async function send(whole: Buffer, offset: number, bytes: Buffer, more: { mode?: string; expect?: string } = {}, movedTo?: { at: number }) {
  let answer: { status: number; body: unknown } | undefined;
  const query = new URLSearchParams({ path, size: String(whole.length), sha256: createHash("sha256").update(whole).digest("hex"), offset: String(offset), mode: "new", ...more });
  await moveFilesRoute({ dataDir, bots: () => [{ id: "b1", ...(movedTo ? { movedTo } : {}) }], owner: () => ({ person: "p_owner", name: "Amit" }) }, {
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

it("never leaves the place of a file it set aside empty, as on a disk without hard links", async () => {
  const kept = Buffer.from("the bot left with this"), newer = Buffer.from("newer"), back = { team: { id: "team-1", name: "Cloud" }, state: "moving", back: true, at: 7 };
  const from = (offset: number) => send(newer, offset, newer.subarray(offset), { mode: "replace", expect: createHash("sha256").update(kept).digest("hex") }, back);
  mkdirSync(join(dataDir, "workspaces", "b1"), { recursive: true });
  writeFileSync(join(dataDir, path), kept);
  fault.noLinks = true;
  await expect(from(0)).rejects.toThrow("operation not supported");
  expect(readFileSync(join(dataDir, path))).toEqual(kept);
  expect(existsSync(join(dataDir, "move-back-kept", "b1-7", path)), "it is in one place").toBe(false);
  fault.noLinks = false;
  expect(await from(newer.length), "all of it is there from the try before").toEqual({ status: 201, body: { stored: true, setAside: true } });
  expect([readFileSync(join(dataDir, path)), readFileSync(join(dataDir, "move-back-kept", "b1-7", path))]).toEqual([newer, kept]);
});
