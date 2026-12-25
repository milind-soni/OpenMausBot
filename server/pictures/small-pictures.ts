import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";

import type { SmallPictureSide } from "../../shared/small-picture.ts";
import { nativeRequire } from "../data/engine.ts";
import { isPngOrJpeg } from "./picture-facts.ts";

const KEPT_MAX_BYTES = 32 * 1024 * 1024;
const KEPT_MAX = 2_000;
const WAITING_MAX = 32;
const HELD_MAX_BYTES = 64 * 1024 * 1024;
const SEND_ORIGINAL_AFTER_MS = 4_000;
const JOB_MAX_MS = 30_000;
const IDLE_MS = 30_000;
const SMALL_ALREADY_BYTES: Record<SmallPictureSide, number> = { 288: 40 * 1024, 768: 200 * 1024 };

interface Job { key: string; bytes: Buffer; side: SmallPictureSide; done: (small: Buffer | null) => void }

/** Small copies of stored pictures, drawn one at a time in a thread and kept in memory only: nothing is written to disk,
 * and a copy is found by its picture's own bytes, so it can never answer for a picture that changed or is gone. */
export class SmallPictures {
  private readonly kept = new Map<string, Buffer | null>();
  private keptBytes = 0;
  private heldBytes = 0;
  private readonly making = new Map<string, Promise<Buffer | null>>();
  private readonly waiting: Job[] = [];
  private current: { job: Job; timer: ReturnType<typeof setTimeout> } | null = null;
  private worker: Worker | null = null;
  private idle: ReturnType<typeof setTimeout> | undefined;
  private readonly sendOriginalAfterMs: number;

  constructor(sendOriginalAfterMs = SEND_ORIGINAL_AFTER_MS) {
    this.sendOriginalAfterMs = sendOriginalAfterMs;
  }

  /** The JPEG to send in place of a picture of `size` bytes, or null to send the picture itself. With no room to hold
   * the picture it is not even read. */
  async of(size: number, read: () => Promise<Buffer | null>, side: SmallPictureSide): Promise<Buffer | null> {
    if (size < SMALL_ALREADY_BYTES[side] || this.heldBytes + size > HELD_MAX_BYTES) return null;
    this.heldBytes += size;
    const bytes = await read().catch(() => null);
    const copy = bytes && isPngOrJpeg(bytes) ? this.copyOf(bytes, side) : Promise.resolve(null);
    void copy.then(() => { this.heldBytes -= size; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const impatient = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), this.sendOriginalAfterMs); });
    return Promise.race([copy, impatient]).finally(() => clearTimeout(timer));
  }

  private copyOf(bytes: Buffer, side: SmallPictureSide): Promise<Buffer | null> {
    const key = `${side}:${createHash("sha256").update(bytes).digest("hex")}`;
    const kept = this.kept.get(key);
    if (kept !== undefined) {
      this.kept.delete(key);
      this.kept.set(key, kept);
      return Promise.resolve(kept);
    }
    let making = this.making.get(key);
    if (!making) {
      if (this.waiting.length >= WAITING_MAX) return Promise.resolve(null);
      making = new Promise<Buffer | null>((done) => { this.waiting.push({ key, bytes, side, done }); }).finally(() => this.making.delete(key));
      this.making.set(key, making);
      this.next();
    }
    return making;
  }

  async close(): Promise<void> {
    clearTimeout(this.idle);
    const worker = this.worker;
    this.worker = null;
    this.finish(null, false);
    for (const job of this.waiting.splice(0)) job.done(null);
    await worker?.terminate();
  }

  private next(): void {
    if (this.current) return;
    clearTimeout(this.idle);
    const job = this.waiting.shift();
    if (!job) {
      this.idle = setTimeout(() => void this.close(), IDLE_MS);
      this.idle.unref();
      return;
    }
    const timer = setTimeout(() => this.lost(this.worker), JOB_MAX_MS);
    timer.unref();
    this.current = { job, timer };
    try {
      (this.worker ??= this.start()).postMessage({ bytes: job.bytes, side: job.side });
    } catch {
      this.lost(this.worker);
    }
  }

  private start(): Worker {
    const source = new URL("./small-picture.worker.ts", import.meta.url);
    const worker = new Worker(existsSync(source) ? source : new URL("./pictures/small-picture.worker.js", import.meta.url), {
      workerData: { resvg: nativeRequire().resolve("@resvg/resvg-js") },
      execArgv: [],
    });
    worker.unref();
    worker.on("message", ({ small }: { small: Uint8Array | null }) => {
      if (worker !== this.worker) return;
      this.finish(small && Buffer.from(small.buffer, small.byteOffset, small.byteLength), true);
      this.next();
    });
    worker.on("error", () => this.lost(worker));
    worker.on("exit", () => this.lost(worker));
    return worker;
  }

  private lost(worker: Worker | null): void {
    if (worker !== this.worker) return;
    this.worker = null;
    void worker?.terminate();
    this.finish(null, true);
    this.next();
  }

  private finish(small: Buffer | null, keep: boolean): void {
    if (!this.current) return;
    const { job, timer } = this.current;
    this.current = null;
    clearTimeout(timer);
    if (keep) this.keep(job.key, small);
    job.done(small);
  }

  private keep(key: string, small: Buffer | null): void {
    this.kept.set(key, small);
    this.keptBytes += small?.length ?? 0;
    for (const [oldest, copy] of this.kept) {
      if (this.keptBytes <= KEPT_MAX_BYTES && this.kept.size <= KEPT_MAX) break;
      this.kept.delete(oldest);
      this.keptBytes -= copy?.length ?? 0;
    }
  }
}

export const smallPictures = new SmallPictures();
