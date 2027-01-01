import { errorTranscript } from "../shared/client-cancel.ts";
import { isOutboundTool } from "../shared/outbound.ts";
import type { RuntimeEvent } from "./contracts.ts";
import { buildTurnDigest, digestTools } from "./digest.ts";
import { httpStatusOf, stopCause } from "./drivers/engine-errors.ts";
import { classifyError } from "./drivers/retry.ts";
import type { TurnEvidence } from "./runtime/types.ts";
import type { Message } from "./store.ts";

const REASON_CHARS = 600;

type RuntimeError = RuntimeEvent & { type: "runtime.error" };

export interface TurnStop {
  turnId?: string;
  cause?: string;
  error?: string;
  /** The engine's own flags on that error (a setup or credit refusal, a stall, a usage limit and its reset). */
  flags?: Pick<RuntimeError, "setup" | "accountRefused" | "stalled" | "trialCredit" | "limitResetsAt" | "limit">;
  handoffPath?: string;
}

export class TurnStops {
  readonly #byThread = new Map<string, TurnStop>();

  note(event: RuntimeEvent): void {
    if (event.type === "turn.started") {
      this.#byThread.delete(event.threadId);
      return;
    }
    const error = event.type === "runtime.error" ? event.message
      : event.type === "item.completed" && event.itemType === "assistant_text" && event.synthetic ? event.text : undefined;
    if (event.type !== "cap.exhausted" && (error === undefined || errorTranscript(error).kind !== "error")) return;
    const stop = this.#turn(event.threadId, event.turnId);
    if (event.type === "cap.exhausted") stop.handoffPath = event.handoffPath;
    else stop.error = error;
    if (event.type === "runtime.error") {
      const { setup, accountRefused, stalled, trialCredit, limitResetsAt, limit } = event;
      if (setup || stalled || trialCredit || limitResetsAt || limit) stop.flags = { setup, accountRefused, stalled, trialCredit, limitResetsAt, limit };
    }
  }

  stopping(threadId: string, turnId: string | undefined, cause: string): void {
    this.#turn(threadId, turnId).cause = cause;
  }

  #turn(threadId: string, turnId: string | undefined): TurnStop {
    const held = this.#byThread.get(threadId);
    const stop: TurnStop = held && held.turnId === turnId ? held : { turnId };
    this.#byThread.set(threadId, stop);
    return stop;
  }

  read(threadId: string, turnId?: string): TurnStop | undefined {
    const stop = this.#byThread.get(threadId);
    return stop && (!turnId || !stop.turnId || stop.turnId === turnId) ? stop : undefined;
  }

  /** The turn's own last error, else the provider's stop reason in words; undefined for a turn that did not fail. */
  failureCause(event: { threadId: string; turnId?: string; ok: boolean; stopReason?: string | null }): string | undefined {
    if (event.ok) return undefined;
    return this.read(event.threadId, event.turnId)?.error ?? stopCause(event.stopReason);
  }

  forget(threadId: string): void {
    this.#byThread.delete(threadId);
  }
}

/** Cause first (a chip shows only the start), then the last message quoted as data, so a teammate's words never pass for the harness's. */
export function stoppedTurnOutcome(input: {
  reason: string;
  activities: readonly Message[];
  turnId?: string;
  said?: string;
}): string {
  const parts = [sentence(clip(input.reason, REASON_CHARS))];
  if (input.turnId) {
    const digest = buildTurnDigest({
      turnId: input.turnId, botId: "", threadId: "", at: 0, durationMs: 0,
      activities: input.activities, memory: [], reply: "", hookCoverage: "preview",
    });
    parts.push(digest.toolCalls
      ? `Before it stopped it made ${digest.toolCalls} tool call${digest.toolCalls === 1 ? "" : "s"}: ${digestTools(digest)}.`
      : "No tool calls were seen before it stopped.");
  }
  const said = input.said?.trim();
  return said ? `${parts.join(" ")}\nIts last message, quoted: ${JSON.stringify(said)}` : parts.join(" ");
}

const SHELL_TOOL = /^(?:mcp__[\w-]+?__)?(?:bash|shell|exec|run_command|execute_command|run_shell_command|run_terminal_cmd|terminal|COMPOSIO_REMOTE_BASH_TOOL)$/i;
const GIT_OUTWARD = /\bgit\s+(commit|push)\b/g;
const MONEY_OUTWARD = /\b(pay|payment|charge|refund|transfer)\b/gi;
const ERROR_CHARS = 200;
const ERRORS_KEPT = 3;

const toolRows = (rows: readonly Message[]) =>
  rows.filter((row) => row.role === "bot" && row.kind === "activity" && row.tool !== undefined);

/** The one outward-action classifier: the restart policy uses it so a cut turn that already acted never reruns. */
export function outwardActions(rows: readonly Message[]): string[] {
  const labels: string[] = [];
  const add = (label: string) => { if (!labels.includes(label)) labels.push(label); };
  for (const row of toolRows(rows)) {
    const tool = row.tool!;
    if (tool.ok === false) continue;
    if (isOutboundTool(tool.name)) { add(tool.name); continue; }
    if (!SHELL_TOOL.test(tool.name)) continue;
    const command = [tool.input, tool.summary].filter((text): text is string => typeof text === "string").join("\n");
    for (const git of command.matchAll(GIT_OUTWARD)) add(`git ${git[1]}`);
    for (const money of command.matchAll(MONEY_OUTWARD)) add(money[1]!.toLowerCase());
  }
  return labels;
}

export function noRecordedWork(rows: readonly Message[], since: number, stallNoticeId: string | undefined): boolean {
  if (!stallNoticeId || !rows.some(row => row.id === stallNoticeId && row.kind === "activity" && row.tool?.ok === false)) return false;
  return nothingRan(rows, since, undefined) && !rows.some(row => row.attachments?.length ||
    (row.role === "bot" && row.kind === "activity" && row.id !== stallNoticeId));
}

export function turnEvidence(rows: readonly Message[]): TurnEvidence {
  const tools = toolRows(rows);
  const errors = tools.filter((row) => row.tool!.ok === false).map((row) => {
    const tool = row.tool!;
    const output = tool.itemId && typeof tool.output === "string" ? tool.output.split("\n").find((line) => line.trim()) : undefined;
    return clip(output ? `${tool.name}: ${output}` : tool.name, ERROR_CHARS);
  }).slice(-ERRORS_KEPT);
  const okToolCalls = tools.filter((row) => row.tool!.ok !== false && row.tool!.itemId !== undefined).length;
  const outward = outwardActions(rows);
  return { toolCalls: tools.filter((row) => row.tool!.itemId !== undefined).length, okToolCalls, errors, ...(outward.length ? { outward } : {}) };
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function sentence(text: string): string {
  const capital = `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
  return /[.!?…"]$/.test(capital) ? capital : `${capital}.`;
}

/**
 * True when the failed turn left nothing behind: no tool call, no reply, no file. Its own failure row, the
 * engine's limit sentence (`stopError`, sometimes sent as reply text), a summary of the conversation's earlier context,
 * the screen captured as the turn settles and the hand-off's request card, written just before the turn (sometimes in
 * the same millisecond), do not count. With `replyText: false` a text row counts for its files, not its words. A voice note is
 * not one of them: the harness adds its own to a reply, and one the bot recorded already has its tool call.
 */
export function nothingRan(rows: readonly Message[], since: number, turnId: string | undefined, stopError?: string, { replyText = true } = {}): boolean {
  const said = stopError?.trim();
  // The turn's digest is written after it ends and only sums it up.
  return !rows.some((row) => row.at >= since && row.role === "bot" && row.kind !== "digest" && row.kind !== "compaction" && row.kind !== "screen" && row.roomRequest?.phase !== "request" && (!turnId || !row.turnId || row.turnId === turnId) && (
    row.kind === "activity" ? Boolean(row.tool?.itemId)
      : row.kind === "text" ? (replyText ? Boolean(row.text?.trim()) && row.text!.trim() !== said : Boolean(row.attachments?.some((file) => file.kind !== "audio")))
        : true));
}

/** Security invariant: the server log gets the failure's class and HTTP status, never the provider's words, which can name the account. */
export function logFailedTurn(event: { threadId: string; turnId?: string; message: string }): void {
  const status = httpStatusOf(event.message);
  let { reason } = classifyError({ text: event.message });
  if (reason === "unknown" && status === null) {
    if (/\bupstream model is rate limited\b/i.test(event.message)) reason = "rate_limited";
    else if (/\b(?:upstream model|provider|service) is temporarily unavailable\b/i.test(event.message)) reason = "server_error";
  }
  console.warn(`[omb-turn] thread=${event.threadId} turn=${event.turnId ?? "none"} failed: ${reason}${status ? ` HTTP ${status}` : ""}`);
}
