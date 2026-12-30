// RFC 8878 exact zstd frame boundary scanner and bounded multi-frame decompressor.
// Node.js's built-in `zlib.zstdDecompressSync` / `createZstdDecompress` stops after the first zstd frame, so
// multi-frame append logs (such as DeepSeek Harness's `session.v4.jsonl.zstd`) must be split along real frame
// boundaries rather than heuristic magic-byte scanning.
import { closeSync, lstatSync, openSync, readSync } from "node:fs";
import { zstdDecompressSync } from "node:zlib";

import { forEachNonEmptyLine, type EdgeLinesResult } from "./io.ts";
import { AGENT_SESSION_MAX_BYTES } from "./types.ts";

const ZSTD_MAGIC = 0xfd2fb528;
const ZSTD_MAGIC_BYTES = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const SKIPPABLE_MAGIC_MIN = 0x184d2a50;
const SKIPPABLE_MAGIC_MAX = 0x184d2a5f;
const SMALL_ARCHIVE_BYTES = 96 * 1024;
const HEAD_PROBE_INIT_BYTES = 32 * 1024;
const TAIL_PROBE_INIT_BYTES = 64 * 1024;
const PROBE_MAX_BYTES = 256 * 1024;

/** Parses one RFC 8878 frame starting at `pos`; returns next offset (or -1 if truncated/invalid) and whether it's data. */
function stepZstdFrame(buffer: Buffer, pos: number): { next: number; isData: boolean } | null {
  if (pos + 4 > buffer.length) return null;
  const magic = buffer.readUInt32LE(pos);
  if (magic >= SKIPPABLE_MAGIC_MIN && magic <= SKIPPABLE_MAGIC_MAX) {
    if (pos + 8 > buffer.length) return null;
    const skipLen = buffer.readUInt32LE(pos + 4);
    const next = pos + 8 + skipLen;
    return next <= buffer.length ? { next, isData: false } : null;
  }
  if (magic !== ZSTD_MAGIC) return null;
  pos += 4;
  if (pos >= buffer.length) return null;
  const fhd = buffer[pos++]!;
  const fcsFlag = (fhd >>> 6) & 3;
  const singleSegment = (fhd >>> 5) & 1;
  const contentChecksum = (fhd >>> 2) & 1;
  const dictIdFlag = fhd & 3;
  if (!singleSegment) pos += 1;
  pos += dictIdFlag === 0 ? 0 : dictIdFlag === 1 ? 1 : dictIdFlag === 2 ? 2 : 4;
  pos += fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8;
  if (pos > buffer.length) return null;

  let lastBlock = 0;
  while (!lastBlock) {
    if (pos + 3 > buffer.length) return null;
    const header = buffer[pos]! | (buffer[pos + 1]! << 8) | (buffer[pos + 2]! << 16);
    pos += 3;
    lastBlock = header & 1;
    const blockType = (header >>> 1) & 3;
    const blockSize = header >>> 3;
    if (blockType === 1) pos += 1;
    else if (blockType === 0 || blockType === 2) pos += blockSize;
    else return null;
    if (pos > buffer.length) return null;
  }
  if (contentChecksum) {
    pos += 4;
    if (pos > buffer.length) return null;
  }
  return { next: pos, isData: true };
}

/** Splits a concatenated zstd stream into its individual standard frames (skipping skippable frames). */
export function splitZstdFrames(buffer: Buffer): Buffer[] | null {
  const frames: Buffer[] = [];
  let pos = 0;
  while (pos < buffer.length) {
    const step = stepZstdFrame(buffer, pos);
    if (!step) return null;
    if (step.isData) frames.push(buffer.subarray(pos, step.next));
    pos = step.next;
  }
  return frames;
}

/** Extracts up to `maxFrames` complete standard frames from the front of a partial prefix buffer. */
function scanLeadingZstdFrames(buffer: Buffer, maxFrames: number): { frames: Buffer[]; bytesConsumed: number; hitEof: boolean } {
  const frames: Buffer[] = [];
  let pos = 0;
  while (pos < buffer.length && frames.length < maxFrames) {
    const step = stepZstdFrame(buffer, pos);
    if (!step) break;
    if (step.isData) frames.push(buffer.subarray(pos, step.next));
    pos = step.next;
  }
  return { frames, bytesConsumed: pos, hitEof: pos === buffer.length };
}

/**
 * Finds the longest valid RFC 8878 frame chain inside `tailBuf` that lands exactly on EOF.
 * Any spurious magic-byte match inside compressed payload fails exact block-header walking to EOF.
 */
function scanTrailingZstdFrames(tailBuf: Buffer): { frames: Buffer[]; startOffsetInTail: number } | null {
  let searchFrom = 0;
  while (searchFrom < tailBuf.length) {
    const at = tailBuf.indexOf(ZSTD_MAGIC_BYTES, searchFrom);
    if (at === -1) return null;
    const frames = splitZstdFrames(tailBuf.subarray(at));
    if (frames && frames.length > 0) return { frames, startOffsetInTail: at };
    searchFrom = at + 1;
  }
  return null;
}

/** Decompresses every concatenated zstd frame while strictly capping total decompressed bytes. */
export function decompressZstdFrames(
  raw: Buffer,
  maxOutputBytes = AGENT_SESSION_MAX_BYTES,
): { ok: true; buffer: Buffer } | { ok: false; reason: "oversized" | "unreadable" } {
  const frames = splitZstdFrames(raw);
  if (!frames) return { ok: false, reason: "unreadable" };
  if (frames.length === 0) return { ok: true, buffer: Buffer.alloc(0) };
  const chunks: Buffer[] = [];
  let total = 0;
  for (const frame of frames) {
    const remaining = maxOutputBytes - total;
    if (remaining <= 0) return { ok: false, reason: "oversized" };
    try {
      const part = zstdDecompressSync(frame, { maxOutputLength: remaining });
      if (part.length > remaining) return { ok: false, reason: "oversized" };
      total += part.length;
      chunks.push(part);
    } catch (error) {
      return {
        ok: false,
        reason: (error as NodeJS.ErrnoException)?.code === "ERR_BUFFER_TOO_LARGE" ? "oversized" : "unreadable",
      };
    }
  }
  return { ok: true, buffer: chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total) };
}

function decompressFrameSlice(frames: readonly Buffer[], maxBytes: number): string[] {
  const lines: string[] = [];
  let total = 0;
  for (const frame of frames) {
    const remaining = maxBytes - total;
    if (remaining <= 0) break;
    try {
      const part = zstdDecompressSync(frame, { maxOutputLength: remaining });
      total += part.length;
      forEachNonEmptyLine(part.toString("utf8"), (line) => { lines.push(line); });
    } catch {
      break;
    }
  }
  return lines;
}

function readRangeSync(fd: number, offset: number, length: number): Buffer {
  const buf = Buffer.allocUnsafe(length);
  const read = readSync(fd, buf, 0, length, offset);
  return read === length ? buf : buf.subarray(0, read);
}

/**
 * Reads only the leading and trailing zstd frames of a multi-frame JSONL archive in O(1) disk I/O
 * relative to file size, without reading or decompressing intermediate megabytes.
 */
export function readZstdFrameEdgeLines(
  file: string,
  options: {
    headFrames?: number;
    tailFrames?: number;
    maxCompressedBytes?: number;
    maxEdgeOutputBytes?: number;
    shouldSkipTail?: (headLines: readonly string[]) => boolean;
  } = {},
): EdgeLinesResult {
  const headCount = options.headFrames ?? 16;
  const tailCount = options.tailFrames ?? 20;
  const maxCompressed = options.maxCompressedBytes ?? AGENT_SESSION_MAX_BYTES;
  const maxEdgeOutput = options.maxEdgeOutputBytes ?? 1024 * 1024;
  let size: number;
  try {
    const stats = lstatSync(file);
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size === 0 || stats.size > maxCompressed) {
      return { headLines: [], tailLines: [], wholeFile: false };
    }
    size = stats.size;
  } catch {
    return { headLines: [], tailLines: [], wholeFile: false };
  }

  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return { headLines: [], tailLines: [], wholeFile: false };
  }

  try {
    if (options.shouldSkipTail) {
      const probeLen = Math.min(size, 4096);
      const probeBuf = readRangeSync(fd, 0, probeLen);
      const first = scanLeadingZstdFrames(probeBuf, 1);
      if (first.frames.length === 1) {
        const firstLines = decompressFrameSlice(first.frames, 64 * 1024);
        if (options.shouldSkipTail(firstLines)) {
          return { headLines: firstLines, tailLines: [], wholeFile: first.bytesConsumed >= size };
        }
      }
    }

    if (size <= SMALL_ARCHIVE_BYTES) {
      const raw = readRangeSync(fd, 0, size);
      const frames = splitZstdFrames(raw);
      if (!frames || frames.length === 0) return { headLines: [], tailLines: [], wholeFile: false };
      if (frames.length <= headCount + tailCount) {
        const headLines = decompressFrameSlice(frames, maxEdgeOutput);
        return { headLines, tailLines: [], wholeFile: true };
      }
      const headLines = decompressFrameSlice(frames.slice(0, headCount), maxEdgeOutput);
      if (options.shouldSkipTail?.(headLines)) return { headLines, tailLines: [], wholeFile: false };
      const tailLines = decompressFrameSlice(frames.slice(-tailCount), maxEdgeOutput);
      return { headLines, tailLines, wholeFile: false };
    }

    // Read leading frames from a bounded prefix window (32 KB -> 256 KB).
    let headLen = Math.min(size, HEAD_PROBE_INIT_BYTES);
    let headScan = { frames: [] as Buffer[], bytesConsumed: 0, hitEof: false };
    while (headLen <= Math.min(size, PROBE_MAX_BYTES)) {
      const headBuf = readRangeSync(fd, 0, headLen);
      headScan = scanLeadingZstdFrames(headBuf, headCount);
      if (headScan.frames.length >= headCount || headScan.hitEof || headLen >= PROBE_MAX_BYTES) break;
      headLen = Math.min(size, PROBE_MAX_BYTES, headLen * 2);
    }

    if (headScan.frames.length === 0) {
      // Oversized first frame (>256 KB): fall back to whole-file scan.
      const raw = readRangeSync(fd, 0, size);
      const frames = splitZstdFrames(raw);
      if (!frames || frames.length === 0) return { headLines: [], tailLines: [], wholeFile: false };
      if (frames.length <= headCount + tailCount) {
        return { headLines: decompressFrameSlice(frames, maxEdgeOutput), tailLines: [], wholeFile: true };
      }
      const headLines = decompressFrameSlice(frames.slice(0, headCount), maxEdgeOutput);
      if (options.shouldSkipTail?.(headLines)) return { headLines, tailLines: [], wholeFile: false };
      return { headLines, tailLines: decompressFrameSlice(frames.slice(-tailCount), maxEdgeOutput), wholeFile: false };
    }

    const headLines = decompressFrameSlice(headScan.frames, maxEdgeOutput);
    if (headScan.bytesConsumed >= size) {
      return { headLines, tailLines: [], wholeFile: true };
    }
    if (options.shouldSkipTail?.(headLines)) {
      return { headLines, tailLines: [], wholeFile: false };
    }

    // Read trailing frames from a bounded suffix window (64 KB -> 256 KB) without touching middle bytes.
    let tailLen = Math.min(size - headScan.bytesConsumed, TAIL_PROBE_INIT_BYTES);
    let tailFrames: Buffer[] | null = null;
    while (tailLen > 0) {
      const tailOffset = size - tailLen;
      const tailBuf = readRangeSync(fd, tailOffset, tailLen);
      const found = scanTrailingZstdFrames(tailBuf);
      if (found && (found.frames.length >= tailCount || tailOffset <= headScan.bytesConsumed || tailLen >= PROBE_MAX_BYTES)) {
        // Drop any leading tail frames that overlap bytes already covered by headScan.
        const overlap = Math.max(0, headScan.bytesConsumed - (tailOffset + found.startOffsetInTail));
        let skipped = 0;
        let keepFrom = 0;
        while (keepFrom < found.frames.length && skipped < overlap) {
          skipped += found.frames[keepFrom]!.length;
          keepFrom += 1;
        }
        const nonOverlapping = found.frames.slice(keepFrom);
        tailFrames = nonOverlapping.length > tailCount ? nonOverlapping.slice(-tailCount) : nonOverlapping;
        break;
      }
      if (tailOffset <= headScan.bytesConsumed || tailLen >= PROBE_MAX_BYTES) break;
      tailLen = Math.min(size - headScan.bytesConsumed, PROBE_MAX_BYTES, tailLen * 2);
    }

    if (!tailFrames) {
      const raw = readRangeSync(fd, 0, size);
      const frames = splitZstdFrames(raw);
      if (!frames) return { headLines, tailLines: [], wholeFile: false };
      if (frames.length <= headCount + tailCount) {
        return { headLines: decompressFrameSlice(frames, maxEdgeOutput), tailLines: [], wholeFile: true };
      }
      return { headLines, tailLines: decompressFrameSlice(frames.slice(-tailCount), maxEdgeOutput), wholeFile: false };
    }

    return {
      headLines,
      tailLines: decompressFrameSlice(tailFrames, maxEdgeOutput),
      wholeFile: false,
    };
  } catch {
    return { headLines: [], tailLines: [], wholeFile: false };
  } finally {
    closeSync(fd);
  }
}
