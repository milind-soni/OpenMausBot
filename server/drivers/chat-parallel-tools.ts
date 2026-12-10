// Consecutive read-only tool-call batching for the Chat Completions runtime (borrowing Pi's concurrent read execution):
// when a model emits multiple validated, auto-allowed, read-only tool calls in one round (e.g. parallel searches,
// queries, or file/page reads), executes them concurrently via Promise.all while preserving exact original ordering for
// item.started, item.completed, and role:"tool" messages. Any mutating call, ask_user, approval-gated call, or invalid
// call executes strictly sequentially in order.
import { ASK_USER_TOOL } from "../../shared/ask-question.ts";
import type { ChatToolResult, ChatToolSession } from "./chat-mcp-tools.ts";
import { ChatToolSessionError } from "./chat-mcp-tools.ts";
import type { ChatToolCall } from "./openai-chat-protocol.ts";
import { toolArguments } from "./openai-chat-protocol.ts";

export interface PreparedReadOnlyCall {
  call: ChatToolCall;
  args: Record<string, unknown>;
  title: string;
  inputPreview?: string;
}

export type ToolBatchGroup =
  | { kind: "parallel"; calls: PreparedReadOnlyCall[] }
  | { kind: "sequential"; call: ChatToolCall };

/** Partitions a round's tool calls into maximal consecutive runs of `>= 2` auto-allowed read-only calls (`parallel`)
 * and single `sequential` calls. */
export function partitionToolBatch(
  toolCalls: readonly ChatToolCall[],
  prepareReadOnly: (call: ChatToolCall) => PreparedReadOnlyCall | null,
): ToolBatchGroup[] {
  if (toolCalls.length <= 1) {
    return toolCalls.map((call) => ({ kind: "sequential", call }));
  }
  const groups: ToolBatchGroup[] = [];
  let run: PreparedReadOnlyCall[] = [];
  const flushRun = () => {
    if (run.length >= 2) {
      groups.push({ kind: "parallel", calls: run });
    } else if (run.length === 1) {
      groups.push({ kind: "sequential", call: run[0]!.call });
    }
    run = [];
  };
  for (const call of toolCalls) {
    const prepared = prepareReadOnly(call);
    if (prepared) {
      run.push(prepared);
    } else {
      flushRun();
      groups.push({ kind: "sequential", call });
    }
  }
  flushRun();
  return groups;
}

export interface ParallelReadOnlyContext {
  tools: ChatToolSession;
  signal: AbortSignal;
  safeText: (text: string) => string;
  preview: (value: unknown) => string | undefined;
  isFullAccess: () => boolean;
  isFloored: (shown: ReturnType<ChatToolSession["view"]>, summary?: string) => boolean;
  isRepeatRefused: (name: string, rawArgs: string) => boolean;
  onStart: (item: PreparedReadOnlyCall) => void;
  onImages: (result: ChatToolResult) => ChatToolResult;
  onComplete: (item: PreparedReadOnlyCall, result: ChatToolResult, fatal?: Error) => void;
}

/** Runs `toolCalls`, executing maximal consecutive runs of validated auto-allowed read-only calls concurrently via
 * Promise.all while delegating every other call to `runSequential` in exact original order. */
export async function dispatchToolBatch(
  toolCalls: readonly ChatToolCall[],
  ctx: ParallelReadOnlyContext,
  runSequential: (call: ChatToolCall) => Promise<void>,
): Promise<void> {
  const groups = partitionToolBatch(toolCalls, (call) => {
    if (call.function.name === ASK_USER_TOOL) return null;
    if (ctx.isRepeatRefused(call.function.name, call.function.arguments)) return null;
    let args: Record<string, unknown>;
    try {
      args = toolArguments(call.function.arguments, ctx.safeText);
      ctx.tools.validate(call.function.name, args);
    } catch {
      return null;
    }
    if (!ctx.tools.isReadOnly(call.function.name, args)) return null;
    const shown = ctx.tools.view(call.function.name, args);
    const inputPreview = ctx.preview(args);
    const shownPreview = shown.input === args ? inputPreview : ctx.preview(shown.input);
    const full = ctx.isFullAccess();
    if (ctx.isFloored(shown, shownPreview)) return null;
    if (!full && shown.ask) return null;
    return { call, args, title: shown.title, ...(shownPreview ? { inputPreview: shownPreview } : {}) };
  });

  for (const group of groups) {
    ctx.signal.throwIfAborted();
    if (group.kind === "sequential") {
      await runSequential(group.call);
      continue;
    }
    for (const item of group.calls) ctx.onStart(item);
    const outcomes = await Promise.all(
      group.calls.map(async (item): Promise<{ item: PreparedReadOnlyCall; result: ChatToolResult; fatal?: Error }> => {
        try {
          const raw = await ctx.tools.execute(item.call.function.name, item.args, ctx.signal);
          return { item, result: ctx.onImages(raw) };
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error));
          return {
            item,
            fatal: err instanceof ChatToolSessionError ? err : undefined,
            result: {
              ok: false,
              text: ctx.signal.aborted
                ? "Tool interrupted; an operation already dispatched may have taken effect. Verify its state before retrying."
                : ctx.safeText(err.message).slice(0, 2_000),
            },
          };
        }
      }),
    );
    for (const { item, result, fatal } of outcomes) {
      ctx.onComplete(item, result, fatal);
    }
  }
}
