// The status line's words for each running tool call, whatever the engine: what the call works on (its step), how a
// long one is doing (its last output, or what its processes show), and a running command's last lines of output.
import { stripVTControlCharacters } from "node:util";

import { classifyQuiet, quietNoticeMs, quietTickMs, sampleProcessTree, type ProcessSample } from "../drivers/acp/quiet-status.ts";
import { redactSecretsInPrefix } from "../../shared/redact.ts";
import { toolStep } from "../step-summary.ts";
import { newId, type RuntimeEvent } from "../contracts.ts";
import type { StepQuiet } from "../../shared/turn-progress.ts";
import type { ProgressEvent } from "./progress-gate.ts";

type OutputEvent = Extract<RuntimeEvent, { type: "item.output" }>;

/** The least time between two frames that change only a call's output. */
export const TAIL_FRAME_MS = 1_000;
const TAIL_LINES = 2;
const TAIL_LINE_MAX = 160;
const OUTPUT_KEPT = 8 * 1024;
const OUTPUT_MAX = OUTPUT_KEPT * 2;
const PEM_CARRY_MAX = 64;
const PEM_BEGIN_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PEM_END_RE = /-----END [A-Z ]*PRIVATE KEY-----/g;

function trimCut(output: string): { cut: number; midLine: boolean } {
  const target = output.length - OUTPUT_KEPT;
  if (target <= 0) return { cut: 0, midLine: false };
  const prevNl = output.lastIndexOf("\n", target);
  if (prevNl >= 0 && output.length - (prevNl + 1) <= OUTPUT_MAX) return { cut: prevNl + 1, midLine: false };
  if (prevNl < 0 && output.length <= OUTPUT_MAX) return { cut: 0, midLine: false };
  const nextNl = output.indexOf("\n", target);
  if (nextNl >= 0) return { cut: nextNl + 1, midLine: false };
  const prevCr = output.lastIndexOf("\r", target);
  if (prevCr >= 0 && output.length - (prevCr + 1) <= OUTPUT_MAX) return { cut: prevCr + 1, midLine: false };
  const nextCr = output.indexOf("\r", target);
  if (nextCr >= 0) return { cut: nextCr + 1, midLine: false };
  // Security: cutting mid-line must never leave a credential's trailing bytes without its prefix.
  const ws = output.slice(target).search(/\s/);
  if (ws < 0) return { cut: output.length, midLine: true };
  let cut = target + ws + 1;
  while (cut < output.length && (output[cut] === " " || output[cut] === "\t")) cut += 1;
  return { cut, midLine: true };
}

function skipContextRedactedToken(output: string, cut: number, botId?: string): { cut: number; exhausted: boolean } {
  if (cut >= output.length) return { cut: output.length, exhausted: true };
  const nextWs = output.slice(cut).search(/\s/);
  const tokenEnd = nextWs < 0 ? output.length : cut + nextWs;
  const before = stripVTControlCharacters(output.slice(Math.max(0, cut - 128), cut));
  const token = stripVTControlCharacters(output.slice(cut, tokenEnd));
  if (!token || redactSecretsInPrefix(before + token, botId) === redactSecretsInPrefix(before, botId) + redactSecretsInPrefix(token, botId)) {
    return { cut, exhausted: false };
  }
  if (nextWs < 0) return { cut: output.length, exhausted: true };
  let next = tokenEnd + 1;
  while (next < output.length && (output[next] === " " || output[next] === "\t")) next += 1;
  return { cut: next, exhausted: false };
}

function trackOpenEnv(current: string | null, dropped: string, midLine: boolean): string | null {
  const lastNl = dropped.lastIndexOf("\n");
  const base = lastNl >= 0 ? null : current;
  if (!midLine) return null;
  if (base) return base;
  const line = stripVTControlCharacters(lastNl >= 0 ? dropped.slice(lastNl + 1) : dropped);
  const afterCr = line.includes("\r") ? line.slice(line.lastIndexOf("\r") + 1) : line;
  return ENV_LINE.exec(afterCr.trimStart())?.[1] ?? null;
}

function trackOpenPem(current: string | null, carry: string, dropped: string): { open: string | null; carry: string } {
  const clean = carry + stripVTControlCharacters(dropped);
  let open = current;
  let pos = 0;
  while (pos < clean.length) {
    if (open === null) {
      PEM_BEGIN_RE.lastIndex = pos;
      const match = PEM_BEGIN_RE.exec(clean);
      if (!match) break;
      open = match[0];
      pos = PEM_BEGIN_RE.lastIndex;
    } else {
      PEM_END_RE.lastIndex = pos;
      const match = PEM_END_RE.exec(clean);
      if (!match) break;
      open = null;
      pos = PEM_END_RE.lastIndex;
    }
  }
  const tail = clean.slice(pos);
  return { open, carry: tail.length > PEM_CARRY_MAX ? tail.slice(-PEM_CARRY_MAX) : tail };
}

function bridgePemPrefix(openPemHeader: string | null, pemCarry: string, cleanOutput: string): string {
  if (!pemCarry || !cleanOutput) return "";
  const window = pemCarry + cleanOutput.slice(0, PEM_CARRY_MAX);
  const re = openPemHeader === null ? PEM_BEGIN_RE : PEM_END_RE;
  re.lastIndex = 0;
  for (let match: RegExpExecArray | null; (match = re.exec(window)); ) {
    if (match.index < pemCarry.length && match.index + match[0].length > pemCarry.length) {
      return pemCarry.slice(match.index);
    }
    if (match.index >= pemCarry.length) break;
  }
  return "";
}

interface Call {
  frame: ProgressEvent;
  startedAt: number;
  output: string;
  openPemHeader: string | null;
  pemCarry: string;
  openEnvPrefix: string | null;
  discardMidToken: boolean;
  outputAt: number | null;
  quiet?: StepQuiet;
  tail?: string[];
  sample: ProcessSample | null;
  sampledAt: number;
  sampling: boolean;
  tailSentAt: number;
  tailTimer: ReturnType<typeof setTimeout> | null;
}

export interface LiveStepsOptions {
  offer(event: ProgressEvent): void;
  botForThread?(threadId: string): string | undefined;
  /** The local process running the engine of this event's turn, when the engine has one. */
  enginePid(event: Pick<RuntimeEvent, "threadId" | "providerInstanceId">): number | undefined;
  sample?: (pid: number, since: number) => Promise<ProcessSample>;
  now?: () => number;
  noticeMs?: () => number;
  tickMs?: () => number;
}

// Security: a line that sets an environment variable (`env`, `export -p`, a printed .env) keeps the name, never the value.
const ENV_LINE = /^((?:export |declare -x |set )?[A-Za-z_][A-Za-z0-9_]*=).+$/;

/** The last lines a command printed, as a person would read them: no escape codes, a progress bar at its latest state. */
export function outputTail(output: string, botId?: string): string[] {
  let inPem: string | null = null;
  const lines = stripVTControlCharacters(output).split(/\r?\n/)
    .map((line) => (line.split("\r").filter((part) => part.trim()).pop() ?? "").replace(/\p{Cc}/gu, "").trim())
    .map((line) => {
      if (inPem === null) {
        const env = ENV_LINE.exec(line);
        if (env) {
          const pem = trackOpenPem(null, "", line);
          inPem = pem.open;
          return pem.open ? `${env[1]}…\n${pem.open}` : `${env[1]}…`;
        }
      }
      inPem = trackOpenPem(inPem, "", line).open;
      return line;
    });
  return redactSecretsInPrefix(lines.join("\n"), botId).split("\n")
    .filter(Boolean)
    .slice(-TAIL_LINES)
    .map((line) => {
      const safe = line.replace(ENV_LINE, "$1…");
      return safe.length > TAIL_LINE_MAX ? `${safe.slice(0, TAIL_LINE_MAX - 1)}…` : safe;
    });
}

function quietOf(call: Call, previous: ProcessSample | null, sinceMs: number, sample: ProcessSample): StepQuiet | undefined {
  const state = classifyQuiet({ logged: null, context: null, sample, previous, sinceMs });
  if (state.kind === "waiting-model") return { kind: "network" };
  if (state.kind === "busy") return { kind: "busy" };
  if (state.kind === "no-signs") return { kind: "idle" };
  return call.quiet;
}

const sameQuiet = (a: StepQuiet | undefined, b: StepQuiet | undefined) =>
  a?.kind === b?.kind && (a?.kind !== "output" || a.at === (b as { at?: number } | undefined)?.at);

export class LiveSteps {
  private readonly threads = new Map<string, Map<string, Call>>();
  private readonly opts: LiveStepsOptions;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: LiveStepsOptions) {
    this.opts = opts;
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  /** A tool call starting gets its step, if it has one; a call's end, or its turn's, forgets it. */
  observe(event: RuntimeEvent, terminal: boolean): RuntimeEvent {
    if (terminal) {
      for (const call of this.threads.get(event.threadId)?.values() ?? []) this.drop(call);
      this.threads.delete(event.threadId);
      this.idleCheck();
      return event;
    }
    if (event.type === "item.completed" && event.itemType === "tool" && event.itemId) {
      const calls = this.threads.get(event.threadId);
      const call = calls?.get(event.itemId);
      if (call) this.drop(call);
      calls?.delete(event.itemId);
      if (calls?.size === 0) this.threads.delete(event.threadId);
      this.idleCheck();
      return event;
    }
    if ((event.type !== "item.started" && event.type !== "item.updated") || event.itemType !== "tool" || !event.itemId) return event;
    const step = toolStep(event, this.opts.botForThread?.(event.threadId));
    if (!step) return event;
    let calls = this.threads.get(event.threadId);
    if (!calls) this.threads.set(event.threadId, (calls = new Map()));
    const frame: ProgressEvent = {
      eventId: newId(), provider: event.provider, providerInstanceId: event.providerInstanceId, threadId: event.threadId,
      createdAt: event.createdAt, turnId: event.turnId, itemId: event.itemId, type: "turn.progress", ...step,
    };
    const existing = calls.get(event.itemId);
    if (event.type === "item.updated" && existing) {
      existing.frame = frame;
    } else {
      if (existing) this.drop(existing);
      calls.set(event.itemId, {
        frame, startedAt: this.now(), output: "", openPemHeader: null, pemCarry: "", openEnvPrefix: null, discardMidToken: false, outputAt: null, sample: null, sampledAt: 0, sampling: false, tailSentAt: 0, tailTimer: null,
      });
      this.timer ??= setInterval(() => void this.tick(), this.opts.tickMs?.() ?? quietTickMs());
      this.timer.unref?.();
    }
    return { ...event, step };
  }

  /** The status-line frame of a call that just started or refined its step, sent after the call's own event. */
  announce(event: RuntimeEvent): void {
    const call = event.itemId ? this.threads.get(event.threadId)?.get(event.itemId) : undefined;
    if (call && (event.type === "item.started" || (event.type === "item.updated" && event.itemType === "tool" && event.step))) this.send(call);
  }

  /** An engine's own report about a call carries the call's step, how it is doing and its output too. */
  progress(event: ProgressEvent): ProgressEvent {
    const call = event.itemId ? this.threads.get(event.threadId)?.get(event.itemId) : undefined;
    if (!call) return event;
    const { tool: _tool, ...rest } = event;
    return { ...rest, ...this.words(call) };
  }

  output(event: OutputEvent): void {
    const call = event.itemId ? this.threads.get(event.threadId)?.get(event.itemId) : undefined;
    if (!call || !event.text || call.frame.activity !== "command") return;
    if (event.whole) {
      call.openPemHeader = null;
      call.pemCarry = "";
      call.openEnvPrefix = null;
      call.discardMidToken = false;
    }
    let incoming = event.text;
    if (!event.whole && call.discardMidToken) {
      const ws = incoming.search(/\s/);
      if (ws < 0) {
        const pem = trackOpenPem(call.openPemHeader, call.pemCarry, incoming);
        call.openPemHeader = pem.open;
        call.pemCarry = pem.carry;
        call.outputAt = this.now();
        this.scheduleTail(call);
        return;
      }
      let skip = ws + 1;
      if (incoming[ws] === "\r" && incoming[skip] === "\n") skip += 1;
      while (skip < incoming.length && (incoming[skip] === " " || incoming[skip] === "\t")) skip += 1;
      const skipped = incoming.slice(0, skip);
      const pem = trackOpenPem(call.openPemHeader, call.pemCarry, skipped);
      call.openPemHeader = pem.open;
      call.pemCarry = pem.carry;
      if (skipped.includes("\n") || skipped.includes("\r")) call.openEnvPrefix = null;
      call.discardMidToken = false;
      incoming = incoming.slice(skip);
    }
    const output = event.whole ? incoming : call.output + incoming;
    const trimmed = trimCut(output);
    if (trimmed.cut > 0) {
      let cut = trimmed.cut;
      let exhausted = cut >= output.length;
      if (trimmed.midLine && !exhausted) {
        const adjusted = skipContextRedactedToken(output, cut, this.opts.botForThread?.(call.frame.threadId));
        cut = adjusted.cut;
        exhausted = adjusted.exhausted;
      }
      const dropped = output.slice(0, cut);
      const pem = trackOpenPem(call.openPemHeader, call.pemCarry, dropped);
      call.openPemHeader = pem.open;
      call.pemCarry = pem.carry;
      call.openEnvPrefix = trackOpenEnv(call.openEnvPrefix, dropped, trimmed.midLine);
      call.discardMidToken = trimmed.midLine && exhausted;
      call.output = output.slice(cut);
    } else {
      call.output = output;
    }
    call.outputAt = this.now();
    this.scheduleTail(call);
  }

  private scheduleTail(call: Call): void {
    if (call.tailTimer) return;
    const wait = call.tailSentAt + TAIL_FRAME_MS - this.now();
    if (wait <= 0) {
      this.sendTail(call);
      return;
    }
    call.tailTimer = setTimeout(() => {
      call.tailTimer = null;
      this.sendTail(call);
    }, wait);
    call.tailTimer.unref?.();
  }

  private sendTail(call: Call): void {
    if (!this.tracked(call)) return;
    call.tailSentAt = this.now();
    const cleanOutput = stripVTControlCharacters(call.output);
    const bridged = bridgePemPrefix(call.openPemHeader, call.pemCarry, cleanOutput);
    const withBridge = bridged ? `${bridged}${cleanOutput}` : call.output;
    const base = call.openEnvPrefix && withBridge ? `${call.openEnvPrefix}${withBridge}` : withBridge;
    const raw = call.openPemHeader ? `${call.openPemHeader}\n${base}` : base;
    const tail = outputTail(raw, this.opts.botForThread?.(call.frame.threadId));
    const noticed = this.now() - call.startedAt >= (this.opts.noticeMs?.() ?? quietNoticeMs());
    const quiet: StepQuiet | undefined = noticed && call.outputAt !== null ? { kind: "output", at: call.outputAt } : call.quiet;
    if (tail.join("\n") === call.tail?.join("\n") && sameQuiet(quiet, call.quiet)) return;
    call.tail = tail;
    call.quiet = quiet;
    this.send(call);
  }

  private words(call: Call): Partial<ProgressEvent> {
    const { activity, target, detail } = call.frame;
    return { activity, target, ...(detail ? { detail } : {}), ...(call.quiet ? { quiet: call.quiet } : {}), ...(call.tail?.length ? { tail: call.tail } : {}) };
  }

  private send(call: Call): void {
    this.opts.offer({ ...call.frame, eventId: newId(), createdAt: new Date(this.now()).toISOString(), ...this.words(call) });
  }

  private tracked(call: Call): boolean {
    return this.threads.get(call.frame.threadId)?.get(call.frame.itemId ?? "") === call;
  }

  private drop(call: Call): void {
    if (call.tailTimer) clearTimeout(call.tailTimer);
    call.tailTimer = null;
  }

  private idleCheck(): void {
    if (this.threads.size > 0 || !this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  /** Each call that has run past the quiet notice gets its sign of life: its last output, else its processes' state. */
  async tick(): Promise<void> {
    const now = this.now();
    const noticeMs = this.opts.noticeMs?.() ?? quietNoticeMs();
    for (const calls of Array.from(this.threads.values())) {
      for (const call of Array.from(calls.values())) {
        if (now - call.startedAt < noticeMs || call.sampling) continue;
        const quiet = call.outputAt !== null ? { kind: "output" as const, at: call.outputAt } : await this.processQuiet(call, now);
        if (!this.tracked(call) || sameQuiet(quiet, call.quiet)) continue;
        call.quiet = quiet;
        this.send(call);
      }
    }
  }

  private async processQuiet(call: Call, now: number): Promise<StepQuiet | undefined> {
    const pid = this.opts.enginePid(call.frame);
    if (pid === undefined) return call.quiet;
    call.sampling = true;
    try {
      const sample = await (this.opts.sample ?? sampleProcessTree)(pid, call.startedAt);
      const previous = call.sample;
      const sinceMs = previous ? now - call.sampledAt : 0;
      call.sample = sample;
      call.sampledAt = now;
      return quietOf(call, previous, sinceMs, sample);
    } finally {
      call.sampling = false;
    }
  }

  /** Tests only. */
  stop(): void {
    for (const calls of this.threads.values()) for (const call of calls.values()) this.drop(call);
    this.threads.clear();
    this.idleCheck();
  }
}
