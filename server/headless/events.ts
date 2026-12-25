// --until-settled ends when the job does, with the job's exit code.
import { EXIT, flag, usageError } from "./args.ts";
import { readJob } from "./client.ts";
import type { VerbContext, VerbOutcome } from "./context.ts";
import { follow, type Frame } from "./follow.ts";
import { redactDeep } from "./output.ts";

export const DEFAULT_EVENT_KINDS = ["message", "message.patch", "thread", "bot", "group"];
const FINAL = new Set(["needs-input", "completed", "failed", "stalled", "idle"]);

export function frameThreads(frame: Frame): string[] {
  const own = (record: Frame | undefined) => [record?.threadId, ...(Array.isArray(record?.tasks) ? record.tasks.map((task: Frame) => task.threadId) : [])];
  switch (frame.kind) {
    case "message": case "message.patch": case "thread": case "screen": return [frame.threadId];
    case "runtime": return [frame.event?.threadId];
    case "bot": return own(frame.bot);
    case "group": return own(frame.group);
    default: return [];
  }
}

export function wantFrame(frame: Frame, kinds: ReadonlySet<string>, threads: ReadonlySet<string> | null): boolean {
  if (frame.kind === "hello") return true;
  if (frame.kind === "ping" || !kinds.has(frame.kind)) return false;
  return !threads || frameThreads(frame).some((thread) => typeof thread === "string" && threads.has(thread));
}

const jobExit = (state: string) => state === "needs-input" ? EXIT.needsInput : state === "failed" || state === "stalled" ? EXIT.failed : EXIT.done;

export async function eventsVerb(ctx: VerbContext): Promise<VerbOutcome> {
  const job = flag(ctx.flags, "job")?.trim();
  const untilSettled = ctx.flags["until-settled"] === true;
  if (untilSettled && !job) throw usageError("--until-settled needs --job THREAD_ID");
  const screens = ctx.flags.screens === true;
  const kinds = new Set(flag(ctx.flags, "kind") ? flag(ctx.flags, "kind")!.split(",").map((kind) => kind.trim()).filter(Boolean) : DEFAULT_EVENT_KINDS);
  if (screens) kinds.add("screen");
  const named = (ctx.flags.thread as string[] | undefined) ?? [];
  const threads = named.length || job ? new Set([...named, ...(job ? [job] : [])]) : null;
  let cursor = flag(ctx.flags, "since")?.trim();
  const client = await ctx.client();

  let since: number | undefined;
  let settled: string | undefined;
  let refreshing: Promise<void> | undefined;
  let again = false;
  const stop = new AbortController();
  const signal = AbortSignal.any([ctx.signal, stop.signal]);
  const refresh = async () => {
    const view = await readJob(client, job!, since === undefined ? {} : { since: String(since) });
    since ??= Number(view.since);
    for (const node of view.nodes ?? []) threads!.add(node.threadId);
    if (untilSettled && FINAL.has(view.state)) {
      settled = view.state;
      ctx.io.out(JSON.stringify(redactDeep({ kind: "job", threadId: job, state: view.state, reason: view.reason, counts: view.counts })));
      stop.abort();
    }
  };
  if (job) await refresh();
  // The last change of a job can land without a frame of its own, or while a read is already under way.
  const schedule = () => {
    if (refreshing) { again = true; return; }
    refreshing = new Promise<void>((done) => setTimeout(done, 300)).then(refresh).catch(() => undefined).finally(() => {
      refreshing = undefined;
      if (again && !signal.aborted) { again = false; schedule(); }
    });
  };

  const frames = follow(client, { query: { screens: screens ? "on" : "off" }, since: cursor, signal,
    onDrop: (inMs, at) => ctx.output.progress({ event: "reconnecting", inMs, ...(at ? { cursor: at } : {}) }) });
  for await (const { frame, cursor: at } of frames) {
    cursor = at;
    if (wantFrame(frame, kinds, threads)) ctx.io.out(JSON.stringify(redactDeep(frame)));
    if (job && ["bot", "group", "message", "hello", "ping"].includes(frame.kind)) schedule();
  }
  await refreshing;
  if (!settled && ctx.signal.aborted) return { result: { ok: true, cursor }, exitCode: EXIT.interrupted, human: [], printed: true };
  return { result: { ok: true, cursor, ...(settled ? { state: settled } : {}) }, exitCode: settled ? jobExit(settled) : EXIT.done, human: [], printed: true };
}
