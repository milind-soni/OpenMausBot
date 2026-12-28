import { createHash } from "node:crypto";
import { lstatSync, type BigIntStats } from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname, isAbsolute, normalize } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isClientCancellation } from "../../shared/client-cancel.ts";
import { narrowsNativeTools } from "../../shared/tool-scope.ts";
import type { RuntimeEvent, RuntimeEventListener } from "../contracts.ts";
import type { HostTurnResult } from "../coordinator.ts";
import type { Decider } from "../decider/index.ts";
import type { Assignment } from "../runtime/types.ts";
import type { Message, Store } from "../store.ts";
import { previewIsPartial } from "../tool-summary.ts";
import { trackedRequestCompletion } from "./direct-request-result.ts";

type Read = { key: string; file: string; value?: string };
type Context = { cwd?: string; scope: unknown; messages: Message[]; patch?: (id: string, fields: Partial<Message>) => Message | null };
type Tool = NonNullable<Message["tool"]>;

function readOf(tool: Tool, context: Context, source: Message): Read | undefined {
  const { name, input = "", output = "", ok } = tool;
  if (!tool.itemId || ok === undefined || previewIsPartial(input) || previewIsPartial(output)) return;
  const args = JSON.parse(input), result = JSON.parse(output);
  const command = /^\/bin\/(?:zsh|bash|sh) -lc '([^']+)'$/.exec(name)?.[1] ?? name;
  const [, program, file] = /^(cat|head|tail) (\/[\w./-]+)$/.exec(command) ?? [];
  const value = typeof result?.output === "string" && result.output.trim();
  if (!file || !isAbsolute(file) || normalize(file) !== file || dirname(file) !== context.cwd || !source.text?.split(/\s+/).includes(file) ||
      args?.command !== name || args.cwd !== context.cwd || !value || result.exitCode !== (ok ? 0 : 1)) return;
  if (!ok && value !== `${program}: ${file}: No such file or directory` &&
      (program === "cat" || value !== `${program}: cannot open '${file}' for reading: No such file or directory`)) return;
  const key = createHash("sha256").update(JSON.stringify([source.id, source.text, context.scope, context.cwd, command])).digest("hex");
  return { key, file, value: ok ? value : undefined };
}

export const READ_AGAIN = "Resume the original request once. Retry only the failed read with the same input. Use its result to answer the original question. Do not write, send, or delegate.";

export function checkedReadEvents(verify: (text: string, tool: Tool) => boolean) {
  return (publish: RuntimeEventListener): RuntimeEventListener => {
    const tools: RuntimeEvent[] = [], activity: RuntimeEvent[] = [];
    let reply: Extract<RuntimeEvent, { type: "item.completed"; itemType: "assistant_text" }> | undefined;
    let ended = false;
    return event => {
      if (ended) return;
      if (event.type === "turn.started") return publish(event);
      if ((event.type === "item.started" || event.type === "item.completed") && event.itemType === "tool" && tools.length < 3) tools.push(event);
      if (event.type === "item.completed" && event.itemType === "assistant_text") { reply = event; return; }
      if (event.type !== "turn.completed") {
        if (activity.length < 16 && (event.type === "session.started" || event.type === "runtime.notice" ||
            event.type === "context.compacted" || event.type === "thread.token-usage.updated")) activity.push(event);
        return;
      }
      ended = true;
      if (!event.ok) return publish(event.stopReason === "interrupted" ? event : { ...event, stopReason: "The read retry failed." });
      const [start, finish] = tools;
      let valid = false;
      try {
        valid = tools.length === 2 && start?.type === "item.started" && finish?.type === "item.completed" && finish.itemType === "tool" &&
          start.itemId === finish.itemId && !!reply && !isClientCancellation(reply.text) &&
          [start, finish, reply].every(row => row.threadId === event.threadId && row.turnId === event.turnId) &&
          verify(reply.text, { name: start.title ?? "", input: start.input, itemId: start.itemId, ok: finish.ok, output: finish.output });
      } catch {}
      if (!valid || !reply) return publish({ ...event, ok: false, stopReason: "The retry did not produce a verified read." });
      activity.forEach(publish);
      tools.forEach(publish);
      publish(reply);
      publish(event);
    };
  };
}

type Advisor = () => Pick<Decider, "choose"> | undefined;

function unchanged(path: string, before: BigIntStats) {
  const after = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return after?.dev === before.dev && after.ino === before.ino && after.ctimeNs === before.ctimeNs;
}

export function readRecovery(contextFor: (assignment: Assignment) => Context | undefined, advisor?: Advisor) {
  function inspect(assignment: Assignment, result: HostTurnResult, phase?: "first" | "retry", staged?: Tool, published = false) {
    const evidence = result.evidence;
    if (!result.ok || result.approvalAsk || result.stalled || result.cap || result.cards || result.question ||
        evidence?.filesChanged?.length || evidence?.outward?.length || !evidence?.toolCalls) return;
    try {
      const context = contextFor(assignment);
      const source = context?.messages.findLast(row => row.role === "user");
      if (!context || !source || source.id !== assignment.sourceMessageId || source.via || source.relayed || source.peerAsk ||
          source.requestCancelled || (!source.requestPending && !published) || source.peopleOnly || source.fromApp || source.attachments?.length) return;
      const since = assignment.startedAt ?? assignment.createdAt;
      const rows = context.messages.slice(context.messages.indexOf(source) + 1).filter(row => !phase || (phase === "retry" ? row.at >= since : row.at < since));
      if (rows.some(row => row.requestMessageId !== source.id || row.card || row.attachments?.length || row.from ||
          !(row.kind === "compaction" && row.engineCompaction) && !["activity", "text", "digest"].includes(row.kind))) return;
      const reads: Read[] = [];
      if (staged) {
        const read = readOf(staged, context, source);
        if (!read) return;
        reads.push(read);
      }
      for (const row of rows) {
        if (!row.tool) continue;
        if (!row.turnId && !row.tool.itemId && row.tool.ok && row.tool.name.startsWith("notice:") && !row.tool.input && !row.tool.output) continue;
        const read = readOf(row.tool, context, source);
        if (!read) return;
        reads.push(read);
      }
      if (reads.length === evidence.toolCalls) return reads;
    } catch { return; }
  }

  function candidate(assignment: Assignment, result: HostTurnResult) {
    const reads = inspect(assignment, result);
    const last = reads?.at(-1);
    if (!reads || !last || last.value || (reads.length > 1 && !advisor?.())) return;
    const earlier = reads.slice(0, -1);
    if (earlier.some(read => !read.value || read.file === last.file)) return;
    return { ...last, earlier };
  }

  return {
    candidate,
    async ready(assignment: Assignment, signal: AbortSignal) {
      const pending = assignment.evidence?.pendingRead;
      const current = () => candidate(assignment, { ok: true, text: assignment.result, evidence: assignment.evidence });
      const check = current();
      if (!pending || !check || check.key !== pending || signal.aborted) return false;
      if (check.earlier.length) {
        const state = { successfulReads: check.earlier.length, replyNamesMissingFile: assignment.result.includes(check.file),
          replyOmitsReadValues: check.earlier.some(read => !assignment.result.includes(read.value!)) };
        const decision = await advisor?.()?.choose("readRecovery", state, {
          instructions: "The user asked for literal file contents. Some reads succeeded but the last failed. Is there evidence that the user still needs a result?",
          options: { check: "The reply names the missing file or omits a previously read value.", abstain: "All available values were given without mentioning a missing file, or the evidence is unclear." },
        }, { signal, timeoutMs: 2500, careful: true }).catch(() => undefined);
        if (signal.aborted || !decision?.ok || decision.answers.choice !== "check" || decision.answers.pTop < 0.9 || decision.answers.margin < 0.6) return false;
      }
      for (let attempt = 0; ; attempt++) {
        const info = await lstat(check.file, { bigint: true }).catch(() => undefined);
        if (info && !info.isFile()) return false;
        if (info?.size) {
          const folder = dirname(check.file), directory = await lstat(folder, { bigint: true }).catch(() => undefined);
          if (!directory?.isDirectory() || signal.aborted || current()?.key !== check.key) return false;
          return () => unchanged(check.file, info) && unchanged(folder, directory);
        }
        if (attempt >= 15 || signal.aborted) return false;
        await delay(1000, undefined, { signal });
      }
    },
    verified(assignment: Assignment, result: HostTurnResult, staged?: Tool, published = false) {
      const reads = inspect(assignment, result, "retry", staged, published);
      const read = reads?.length === 1 && reads[0];
      if ((assignment.evidence?.toolCalls ?? 0) > 1) {
        const first = inspect(assignment, { ok: true, text: assignment.result, evidence: assignment.evidence }, "first", undefined, published);
        if (!first?.slice(0, -1).every(prior => prior.value && (assignment.result.includes(prior.value) || result.text.includes(prior.value)))) return false;
      }
      return !!read && !!read.value && read.key === assignment.evidence?.pendingRead &&
        result.text.trim() !== assignment.result.trim() && result.text.includes(read.value);
    },
    published(assignment: Assignment) {
      try {
        const context = contextFor(assignment);
        if (!context?.patch || !assignment.startedAt) return;
        const { messages, patch } = context;
        const rows = messages.filter(row => row.at >= assignment.startedAt! && row.requestMessageId === assignment.sourceMessageId);
        const reply = rows.findLast(row => row.role === "bot" && row.kind === "text");
        if (!reply?.turnId || !reply.text || reply.turnSucceeded === false || !rows.some(row => row.turnId === reply.turnId && row.tool?.ok && row.tool.itemId)) return;
        const result = { ok: true, text: reply.text, evidence: { toolCalls: 1, okToolCalls: 1 } };
        if (!this.verified(assignment, result, undefined, true)) return;
        const source = messages.find(row => row.id === assignment.sourceMessageId);
        if (source?.requestPending === false && reply.turnTerminal && reply.turnSucceeded) return result;
        const terminal = { turnTerminal: true, turnSucceeded: true, turnCompletedAt: reply.turnCompletedAt ?? reply.at };
        const path = messages.map(row => row === reply ? { ...row, ...terminal } : row);
        const receipt = trackedRequestCompletion(path, new Set(), { messageId: assignment.sourceMessageId, turnId: reply.turnId });
        if (receipt?.terminal.id !== reply.id || !patch(reply.id, terminal)) return;
        if (patch(receipt.source.id, { requestPending: false })) return result;
      } catch { return; }
    },
  };
}

export type ReadRecovery = ReturnType<typeof readRecovery>;

export function localReadRecovery(store: Store, isCodex: (instance: string) => boolean, advisor: Advisor) {
  const bots = new Set(process.env.OMB_RECOVER_READS?.split(",").filter(Boolean));
  if (!bots.size) return;
  return readRecovery(({ assignee: { botId, destination: { threadId } } }) => {
    if (!bots.has(botId)) return;
    const bot = store.projectBotForTask(botId, threadId);
    const task = store.taskByThread(botId, threadId);
    if (!bot || !task || bot.approvalMode === "custom" || bot.checkWork || task.archivedAt || (task.botApi && !task.botApiAsOwner) || task.outside ||
        task.closedBy || narrowsNativeTools(bot.toolScope) || !isCodex(bot.modelSelection.instanceId)) return;
    return { cwd: task.cwd ?? bot.cwd ?? undefined, messages: store.activePath(threadId), patch: (id, fields) => store.patchMessage(threadId, id, fields),
      scope: [botId, threadId, bot.modelSelection, bot.approvalMode, bot.toolScope, task.projectId, task.botApiAsOwner] };
  }, process.env.OMB_RECOVER_READS_ADVICE === "1" ? advisor : undefined);
}
