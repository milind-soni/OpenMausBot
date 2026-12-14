// Shared helpers for the runtime store engines.
// Parsing, memoisation, and schema validation live here so SQLite and
// PostgreSQL engines share the same logic.
import { z } from "zod";

import { APPROVAL_MODES } from "../../shared/approval-mode.ts";
import type { Assignment, AssignmentEvent, EventKind, InboxItem } from "./types.ts";

export const evidenceSchema = z.object({
  commands: z.number().int().nonnegative().optional(),
  filesChanged: z.array(z.string()).optional(),
  toolCalls: z.number().int().nonnegative().optional(),
  summary: z.string().optional(),
  okToolCalls: z.number().int().nonnegative().optional(),
  errors: z.array(z.string()).optional(),
  outward: z.array(z.string()).optional(),
});

export const assignmentSchema = z.object({
  id: z.string().min(1),
  rootId: z.string().min(1),
  parentId: z.string().min(1).optional(),
  depth: z.number().int().nonnegative(),
  origin: z.object({
    kind: z.enum(["person", "routine", "outside"]),
    source: z.enum(["chat", "routine", "webhook", "relay", "external_runtime", "guest", "peer", "api"]),
    ref: z.string().optional(),
    personalGrantId: z.string().regex(/^(?:routine|webhook):[\w-]+$/).optional(),
    quote: z.string().optional(),
    onBehalfOf: z.string().optional(),
  }),
  requester: z.object({
    kind: z.enum(["person", "bot_turn", "routine_run", "external_runtime"]),
    botId: z.string().optional(),
    threadId: z.string().optional(),
    runId: z.string().optional(),
    chief: z.boolean().optional(),
  }),
  assignee: z.object({
    botId: z.string().min(1),
    destination: z.object({
      kind: z.enum(["work_thread", "standing_thread", "room_thread"]),
      threadId: z.string(),
      groupId: z.string().optional(),
    }).refine(d => d.threadId.length > 0 || d.kind === "standing_thread", { message: "threadId must not be empty" }),
  }),
  mode: z.enum(["work", "consult", "notify"]),
  reply: z.enum(["resume", "poll", "none"]),
  brief: z.string(),
  doneWhen: z.string().optional(),
  goalRunId: z.string().optional(),
  status: z.enum(["queued", "running", "needs_input", "waiting", "resume", "completed", "failed", "cancelled"]),
  outcome: z.enum(["done", "needs_input", "cap_continued", "stalled", "interrupted", "budget", "provider_error", "denied",
    "expired", "stopped", "refused", "duplicate"]).optional(),
  outcomeDetail: z.string().optional(),
  fault: z.enum(["process_start", "out_of_room", "disk_full", "tool_server", "signed_out", "bot_memory"]).optional(),
  level: z.enum(APPROVAL_MODES),
  levelSource: z.enum(["own", "chief", "engine_cap"]),
  executions: z.number().int().nonnegative(),
  restarts: z.number().int().nonnegative(),
  restart: z.enum(["rerun", "cut", "teammates"]).optional(),
  createdAt: z.number(),
  startedAt: z.number().optional(),
  lastActivityAt: z.number(),
  finishedAt: z.number().optional(),
  result: z.string(),
  evidence: evidenceSchema.optional(),
  statusOnly: z.boolean().optional(),
  reportedAt: z.number().optional(),
  rework: z.boolean(),
  question: z.string().optional(),
  remindedAt: z.number().optional(),
  decide: z.object({ default: z.string().optional() }).optional(),
  answer: z.string().optional(),
  answeredBy: z.discriminatedUnion("kind", [z.object({ kind: z.literal("bot"), botId: z.string().min(1) }), z.object({ kind: z.literal("default") })]).optional(),
  budgets: z.object({ since: z.number(), requests: z.number(), executions: z.number(), wakes: z.number(), total: z.number().optional(), failed: z.number().optional() }).optional(),
  cards: z.array(z.string()).optional(),
  continuation: z.object({ note: z.string(), handoffPath: z.string().optional(), count: z.number().int().nonnegative() }).optional(),
  guard: z.object({ stale: z.number().int().nonnegative(), errors: z.array(z.string()) }).optional(),
  carrying: z.array(z.string()).optional(),
  approved: z.boolean().optional(),
  batchKey: z.string().optional(),
  fanOut: z.string().optional(),
  version: z.literal(1),
});

type Row = Record<string, unknown>;

export const ASSIGNMENT_MEMO_LIMIT = 8_192;
export const ASSIGNMENT_MEMO_CHARS = 8_000_000;
export const assignmentMemo = new Map<string, Assignment>();
export let assignmentMemoChars = 0;

export function readAssignment(row: Row): Assignment {
  const memoKey = String(row.json);
  const memo = assignmentMemo.get(memoKey);
  if (memo !== undefined) {
    assignmentMemo.delete(memoKey);
    assignmentMemo.set(memoKey, memo);
    return structuredClone(memo);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(memoKey);
  } catch (error) {
    throw new Error(`runtime.db: assignment ${String(row.id)} holds invalid JSON (${String(error)})`);
  }
  const result = assignmentSchema.safeParse(parsed);
  if (!result.success) throw new Error(`runtime.db: assignment ${String(row.id)} does not match the record schema: ${result.error.message}`);
  if (memoKey.length > ASSIGNMENT_MEMO_CHARS / 64) return result.data;
  assignmentMemo.set(memoKey, structuredClone(result.data));
  assignmentMemoChars += memoKey.length;
  for (const oldest of assignmentMemo.keys()) {
    if (assignmentMemo.size <= ASSIGNMENT_MEMO_LIMIT && assignmentMemoChars <= ASSIGNMENT_MEMO_CHARS) break;
    assignmentMemo.delete(oldest);
    assignmentMemoChars -= oldest.length;
  }
  return result.data;
}

export function toJson(a: Assignment): string {
  return JSON.stringify(a);
}

export function readInbox(row: Row): InboxItem {
  const item: InboxItem = {
    id: String(row.id), assignmentId: String(row.assignment_id),
    kind: row.kind as InboxItem["kind"], createdAt: Number(row.created_at),
  };
  if (row.owner_bot_id != null) item.ownerBotId = String(row.owner_bot_id);
  if (row.owner_thread_id != null) item.ownerThreadId = String(row.owner_thread_id);
  if (row.owner_run_id != null) item.ownerRunId = String(row.owner_run_id);
  if (row.delivered_at != null) item.deliveredAt = Number(row.delivered_at);
  return item;
}

export function readEvent(row: Row): AssignmentEvent {
  const event: AssignmentEvent = {
    id: Number(row.id), assignmentId: String(row.assignment_id), at: Number(row.at), kind: row.kind as EventKind,
  };
  if (row.detail != null) event.detail = String(row.detail);
  return event;
}