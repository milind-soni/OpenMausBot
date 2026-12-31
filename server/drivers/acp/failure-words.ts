import type { ServerText } from "../../../shared/server-text.ts";
import { runtimeErrorText } from "../runtime-notice-error.ts";
import { noticeFailure } from "../../chat-notices.ts";
import { engineFailure, engineFailureKind, refusalResetsAt, stopFailure } from "../engine-errors.ts";

export function acpStopFailure(result: { error?: unknown; message?: unknown; stopReason?: string | null }, provider: string) {
  const message = typeof result?.error === "string" && result.error ? result.error
    : typeof result?.message === "string" && result.message ? result.message : undefined;
  if (message) return engineFailure(provider, message) ?? { message };
  const failure = stopFailure(result?.stopReason, provider) ?? noticeFailure("chat.notice.acpNoReason", { provider });
  return engineFailure(provider, failure.message) ?? failure;
}

/** DeepSeek Harness (dsh) words for an MCP server that failed to connect or sync its tools while the
 * session started. The whole error must be that failure (after an optional JSON-RPC message and before
 * an optional request context), so an earlier MCP failure quoted in other diagnostics keeps its text. */
const MCP_START_FAILED = /^(?:[^:\n]*: )?mcp-client\(([^)\n]+)\): initial connection or tool synchronization failed(?: \([^)\n]*\))?$/;

function mcpStartFailure(message: string, provider: string) {
  const server = MCP_START_FAILED.exec(message)?.[1];
  if (!server) return null;
  return server === "composio" ? noticeFailure("chat.notice.acpMcpAppsFailed", { provider }) : noticeFailure("chat.notice.acpMcpServerFailed", { server, provider });
}

/** An agent's refusal of the model it was asked to run, as OpenCode 1.19.6 and 2.4.5 answer it. An id that is no plain
 * word (DeepSeek Harness' JSON pair) is left out of the sentence. */
const MODEL_NOT_FOUND = /^Invalid params: model not found\b(?:: ([\w.:@+/-]+)(?=\s|$))?/;

function modelRefusal(error: unknown, message: string, provider: string) {
  const refused = (error as { code?: unknown } | null)?.code === -32602 && MODEL_NOT_FOUND.exec(message);
  if (!refused) return null;
  return refused[1] ? noticeFailure("chat.notice.modelNoRoute", { provider, model: refused[1] }) : noticeFailure("chat.notice.modelNoRouteUnnamed", { provider });
}

interface ReportedFacts { message: string; text?: ServerText; limitResetsAt?: number; shared?: { message: string; text: ServerText } }

/** A failure the agent reported as an ordinary reply, already in the words the person reads. */
export class AcpReportedFailure extends Error {
  readonly facts: ReportedFacts;
  readonly acpUsageLimit: boolean;

  constructor(facts: ReportedFacts, usageLimit: boolean) {
    super(facts.message);
    this.facts = facts;
    this.acpUsageLimit = usageLimit;
  }
}

/** Whether a failed turn was refused by a usage limit, whatever code its driver classified it with: the driver's own
 * flag, the refusal's words, or the engine's quota code with the words that name a limit. */
export function acpUsageLimit(error: unknown, message: string, code?: string, words?: RegExp): boolean {
  return (error as { acpUsageLimit?: unknown } | null)?.acpUsageLimit === true || engineFailureKind(message) === "usage_limit"
    || (code === "quota_or_region_restriction" && words?.test(message) === true);
}

/** The limit facts a failed turn carries: how far the refusal reaches (the driver says) and when it resets (its words
 * say). Null for any other failure, so nothing is held by it. */
export function acpLimitFacts(input: {
  error: unknown;
  message: string;
  code?: string;
  words?: RegExp;
  /** The driver's own reach for the model the turn runs on, as its session model controls resolve it. */
  scope: (resolve: (model: string | undefined) => { limit: "engine" | "model"; limitModels?: string[] }) => { limit: "engine" | "model"; limitModels?: string[] };
  limitFacts?: (text: string, model?: string) => { limit: "engine" | "model"; limitModels?: string[] } | null;
  sessionModel?: string;
}): { limit: "engine" | "model"; limitModels?: string[]; limitResetsAt?: number } | null {
  if (!acpUsageLimit(input.error, input.message, input.code, input.words)) return null;
  const error = input.error as { acpUsageLimitModel?: string; facts?: { limitResetsAt?: number } } | null;
  const facts = input.scope((sessionModel) => input.limitFacts?.(input.message, error?.acpUsageLimitModel ?? sessionModel) ?? { limit: "engine" });
  const resetsAt = error?.facts?.limitResetsAt ?? refusalResetsAt(input.message);
  return { ...facts, ...(resetsAt ? { limitResetsAt: resetsAt } : {}) };
}

export function acpRuntimeFailure(error: unknown, provider: string, account?: { message?: string; text?: ServerText }): {
  message: string; text?: ServerText; limit?: "engine"; limitResetsAt?: number; shared?: { message: string; text: ServerText };
} {
  if (account?.message !== undefined) return { message: account.message, text: account.text };
  if (error instanceof AcpReportedFailure) return error.facts;
  const message = error instanceof Error ? error.message : String(error);
  // Account wording, when given, wins over these two.
  const known = account?.text ? null : mcpStartFailure(message, provider) ?? modelRefusal(error, message, provider);
  if (known) return known;
  // A refusal that names its wait (omp's `retry-after-ms=…`) resets then: the sentence says so and the hold uses it.
  const resetsAt = refusalResetsAt(message);
  const failure = engineFailure(provider, message, resetsAt ? { resetsAt } : {}) ?? { message };
  const text = account?.text ?? runtimeErrorText(error) ?? failure.text;
  // A usage limit the engine reported as a failed turn holds the engine, whatever the driver declared: without this, no
  // later turn goes to a backup and no reset is scheduled.
  const limit = engineFailureKind(message) === "usage_limit"
    ? { limit: "engine" as const, ...(resetsAt ? { limitResetsAt: resetsAt } : {}) } : {};
  return { ...failure, ...limit, ...(text ? { text } : {}) };
}
