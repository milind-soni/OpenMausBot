import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  decompressZstdFrames,
  readZstdFrameEdgeLines,
  splitZstdFrames,
} from "./agent-sessions/zstd-frames.ts";

let root: string;

function makeSkippableFrame(payload: Buffer, nibble = 0): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32LE((0x184d2a50 | (nibble & 0x0f)) >>> 0, 0);
  header.writeUInt32LE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omb-zstd-frames-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("zstd-frames", () => {
  it("splits and decompresses a single-frame zstd buffer", () => {
    const text = '{"type":"session","id":"s1"}\n';
    const compressed = zstdCompressSync(Buffer.from(text, "utf8"));
    const frames = splitZstdFrames(compressed);
    expect(frames).toHaveLength(1);

    const decoded = decompressZstdFrames(compressed, 1024 * 1024);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) expect(decoded.buffer.toString("utf8")).toBe(text);
  });

  it("splits and decompresses concatenated multi-frame zstd streams cleanly", () => {
    const parts = Array.from({ length: 120 }, (_, i) => `${JSON.stringify({ seq: i, text: `line-${i}` })}\n`);
    const concatenated = Buffer.concat(parts.map((part) => zstdCompressSync(Buffer.from(part, "utf8"))));

    const frames = splitZstdFrames(concatenated);
    expect(frames).toHaveLength(120);

    const decoded = decompressZstdFrames(concatenated, 4 * 1024 * 1024);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(decoded.buffer.toString("utf8")).toBe(parts.join(""));
    }
  });

  it("ignores RFC 8878 skippable frames interleaved between data frames", () => {
    const f1 = zstdCompressSync(Buffer.from("alpha\n", "utf8"));
    const skip = makeSkippableFrame(Buffer.from("metadata-skip", "utf8"), 3);
    const f2 = zstdCompressSync(Buffer.from("beta\n", "utf8"));
    const combined = Buffer.concat([f1, skip, f2]);

    const frames = splitZstdFrames(combined);
    expect(frames).toHaveLength(2);

    const decoded = decompressZstdFrames(combined, 1024 * 1024);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) expect(decoded.buffer.toString("utf8")).toBe("alpha\nbeta\n");
  });

  it("enforces maxTotalBytes to guard against oversized decompressed streams", () => {
    const bigChunk = "A".repeat(4096);
    const concatenated = Buffer.concat([
      zstdCompressSync(Buffer.from(bigChunk)),
      zstdCompressSync(Buffer.from(bigChunk)),
    ]);
    const decoded = decompressZstdFrames(concatenated, 4096);
    expect(decoded).toEqual({ ok: false, reason: "oversized" });
  });

  it("rejects non-zstd or truncated frame headers cleanly", () => {
    expect(splitZstdFrames(Buffer.from("not zstd"))).toBeNull();
    expect(decompressZstdFrames(Buffer.from("not zstd"), 1024)).toEqual({ ok: false, reason: "unreadable" });

    const valid = zstdCompressSync(Buffer.from("hello world", "utf8"));
    const truncated = valid.subarray(0, Math.max(1, valid.length - 4));
    expect(splitZstdFrames(truncated)).toBeNull();
  });

  it("reads only edge frames on long streams and marks short streams as wholeFile", () => {
    const shortFile = join(root, "short.zstd");
    const shortFrames = Array.from({ length: 4 }, (_, i) => zstdCompressSync(Buffer.from(`{"n":${i}}\n`)));
    writeFileSync(shortFile, Buffer.concat(shortFrames));
    const shortEdges = readZstdFrameEdgeLines(shortFile, { headFrames: 16, tailFrames: 16 });
    expect(shortEdges.wholeFile).toBe(true);
    expect(shortEdges.headLines).toEqual(['{"n":0}', '{"n":1}', '{"n":2}', '{"n":3}']);
    expect(shortEdges.tailLines).toEqual([]);

    const longFile = join(root, "long.zstd");
    const longFrames = Array.from({ length: 40 }, (_, i) => zstdCompressSync(Buffer.from(`{"n":${i}}\n`)));
    writeFileSync(longFile, Buffer.concat(longFrames));
    const longEdges = readZstdFrameEdgeLines(longFile, { headFrames: 3, tailFrames: 3 });
    expect(longEdges.wholeFile).toBe(false);
    expect(longEdges.headLines).toEqual(['{"n":0}', '{"n":1}', '{"n":2}']);
    expect(longEdges.tailLines).toEqual(['{"n":37}', '{"n":38}', '{"n":39}']);
  });
});
