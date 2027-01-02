import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { SmallPictureSide } from "../../shared/small-picture.ts";
import { nativeRequire } from "../data/engine.ts";
import { spawnBotWork } from "../oom-score.ts";
import { isPngOrJpeg } from "./picture-facts.ts";

const KEPT_MAX_BYTES = 32 * 1024 * 1024;
const KEPT_MAX = 2_000;
const WAITING_MAX = 32;
const HELD_MAX_BYTES = 64 * 1024 * 1024;
const SEND_ORIGINAL_AFTER_MS = 4_000;
const JOB_MAX_MS = 15_000;
const IDLE_MS = 10_000;
const SMALL_ALREADY_BYTES: Record<SmallPictureSide, number> = { 288: 40 * 1024, 768: 200 * 1024 };

interface Job { key: string; bytes: Buffer; side: SmallPictureSide; done: (small: Buffer | null) => void }

/** Small copies of stored pictures, drawn one at a time and kept in memory only: nothing is written to disk, and a copy is
 * found by its picture's own bytes, so it can never answer for a picture that changed or is gone.
 * Security invariant: people's pictures are decoded in a process of their own, never in a thread. Node cannot stop a
 * thread inside native code, and a decoder that crashes or runs out of memory there ends the server. */
export class SmallPictures {
  private readonly kept = new Map<string, Buffer | null>();
  private keptBytes = 0;
  private heldBytes = 0;
  private readonly making = new Map<string, Promise<Buffer | null>>();
  private readonly waiting: Job[] = [];
  private current: { job: Job; timer: ReturnType<typeof setTimeout> } | null = null;
  private drawer: ChildProcess | null = null;
  private idle: ReturnType<typeof setTimeout> | undefined;
  private readonly sendOriginalAfterMs: number;
  private readonly jobMaxMs: number;

  constructor(sendOriginalAfterMs = SEND_ORIGINAL_AFTER_MS, jobMaxMs = JOB_MAX_MS) {
    this.sendOriginalAfterMs = sendOriginalAfterMs;
    this.jobMaxMs = jobMaxMs;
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
    const drawer = this.drawer;
    this.drawer = null;
    this.finish(null, false);
    for (const job of this.waiting.splice(0)) job.done(null);
    if (drawer?.kill("SIGKILL")) await once(drawer, "exit");
  }

  stopDrawing(): void {
    this.drawer?.kill("SIGKILL");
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
    const timer = setTimeout(() => this.lost(this.drawer), this.jobMaxMs);
    timer.unref();
    this.current = { job, timer };
    let drawer: ChildProcess;
    try {
      drawer = this.drawer ??= this.start();
    } catch {
      this.finish(null, false);
      for (const queued of this.waiting.splice(0)) queued.done(null);
      return;
    }
    try {
      drawer.send({ bytes: job.bytes, side: job.side });
    } catch {
      this.lost(drawer, false);
    }
  }

  private start(): ChildProcess {
    const source = new URL("./small-picture-process.ts", import.meta.url);
    const file = existsSync(source) ? source : new URL("./pictures/small-picture-process.js", import.meta.url);
    const drawer = spawnBotWork(() => spawn(process.execPath, ["--expose-gc", fileURLToPath(file), nativeRequire().resolve("@resvg/resvg-js")], {
      env: { ELECTRON_RUN_AS_NODE: "1" },
      serialization: "advanced",
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
    }));
    drawer.unref();
    drawer.channel?.unref();
    drawer.on("message", ({ small }: { small: Uint8Array | null }) => {
      if (drawer !== this.drawer) return;
      this.finish(small && Buffer.from(small.buffer, small.byteOffset, small.byteLength), true);
      this.next();
    });
    drawer.on("error", () => this.lost(drawer));
    drawer.on("exit", () => this.lost(drawer));
    return drawer;
  }

  private lost(drawer: ChildProcess | null, keep = true): void {
    if (drawer !== this.drawer) return;
    this.drawer = null;
    drawer?.kill("SIGKILL");
    this.finish(null, keep);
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
process.once("exit", () => smallPictures.stopDrawing());
