import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";

import { captureCliTree, killCliTree } from "../procs.ts";

const TERM_GRACE_MS = 5_000;
/** A server that leaves this soon after SIGTERM is not deaf to it. */
const END_OF_INPUT_AFTER_TERM_MS = 100;
/** One stop is no proof: a computer that sleeps through it uses up the grace of a server that would have left. */
const DEAF_STOPS = 2;
const REMEMBERED_SERVERS = 200;

export interface StdioServerCommand { command: string; args: string[]; env: Record<string, string> }

/** Ends tool servers that talk over stdio. MCP 2026-07-28 (stdio, Shutdown) closes the input before any signal, but a server
 * that saves on SIGTERM then leaves without saving. So the signal goes first, and the input is closed early only for a
 * server that did nothing with the signal before, as one run as process 1 of a container (`docker run -i`) does. */
export class StdioServerStops {
  /** Stops in a row that a server sat out, by its command. */
  private readonly satOut = new Map<string, number>();
  private readonly underWay = new Set<{ key: string; counts: boolean }>();
  private readonly termGraceMs: number;
  private readonly endOfInputMs: number;

  constructor(termGraceMs = TERM_GRACE_MS, endOfInputMs = END_OF_INPUT_AFTER_TERM_MS) {
    this.termGraceMs = termGraceMs;
    this.endOfInputMs = endOfInputMs;
  }

  /** Whether the server's whole tree is confirmed gone. */
  async stop(child: ChildProcess, { command, args, env }: StdioServerCommand): Promise<boolean> {
    // Windows reaps the tree via taskkill /T, which can exceed shorter budgets on a loaded machine;
    // elsewhere the budget is the TERM grace before KILL, not a verdict race, so it stays short.
    if (process.platform === "win32") return killCliTree(child, 15_000).catch(() => false);
    const key = createHash("sha256").update(JSON.stringify([command, args, env])).digest("base64");
    const before = this.satOut.get(key) ?? 0;
    const thisStop = { key, counts: true };
    this.underWay.add(thisStop);
    let inputClosed = false;
    const endOfInput = before < DEAF_STOPS ? undefined : setTimeout(() => {
      inputClosed = true;
      // Its helpers can be found only while it runs, and this is what ends it.
      captureCliTree(child);
      // destroy, not end: a request still being written is dropped, where end would wait for the server to read it.
      child.stdin?.destroy();
    }, this.endOfInputMs).unref();
    const started = performance.now();
    const stopped = await killCliTree(child, this.termGraceMs).catch(() => false);
    clearTimeout(endOfInput);
    this.underWay.delete(thisStop);
    if (inputClosed) return stopped;
    if (child.signalCode === "SIGKILL" && performance.now() - started >= this.termGraceMs) {
      if (thisStop.counts) this.remember(key, before + 1);
    } else if (stopped) {
      this.discountUnderWay(key);
      this.satOut.delete(key);
    }
    return stopped;
  }

  /** The stops of one server that overlap give one answer: the first to end. */
  private discountUnderWay(key: string): void {
    for (const stop of this.underWay) if (stop.key === key) stop.counts = false;
  }

  private remember(key: string, stops: number): void {
    this.discountUnderWay(key);
    this.satOut.delete(key);
    this.satOut.set(key, stops);
    if (this.satOut.size > REMEMBERED_SERVERS) this.satOut.delete(this.satOut.keys().next().value!);
  }
}

export const stdioServerStops = new StdioServerStops();
