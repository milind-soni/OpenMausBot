import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";

import {
  INTEGRATION_API_PREFIX,
  type IntegrationAction,
  type IntegrationApproval,
  type IntegrationMessageReply,
  type IntegrationRoutine,
  type IntegrationRoutineRun,
  type IntegrationTranscriptPage,
} from "../shared/integration-api.ts";
import { BOT_API_UPGRADE, type BotApiReply } from "../shared/bot-api.ts";
import type { WireMessage } from "../shared/wire.ts";
import { appendAdminAction, type AdminActionRow } from "./admin-activity.ts";
import { BOT_API_MAX_MESSAGE_CHARS, withoutAttachmentTags } from "./bot-api.ts";
import type { BotApiCall, BotApiRunCall, BotApiThreadState } from "./bot-api-host.ts";
import { DATA_DIR } from "./config.ts";
import type { DecisionActor } from "./decision-log.ts";
import { json, readBody } from "./harness/http.ts";
import { pageMessage } from "./host/message-pages.ts";
import { authorizeIntegrationRequest, IntegrationTokenManager, type IntegrationAuthorization } from "./integration-tokens.ts";
import { openCardRows } from "./message-db.ts";
import type { RequestAuth } from "./request-auth.ts";
import { createIntegrationTokenRoutes } from "./routes/integration-tokens.ts";
import type { Routine, RoutineManager, RoutineRun } from "./routines.ts";
import { schemaIssue } from "./schema.ts";
import { SendSequencer } from "./send-idempotency.ts";
import type { Message, Store } from "./store.ts";

const THREAD_ID = /^[\w-]{1,128}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const MESSAGE_PAGE_DEFAULT = 50;
const MESSAGE_PAGE_MAX = 200;
const WAIT_MAX_SECONDS = 300;

const sendSchema = z.object({
  message: z.string().min(1).max(BOT_API_MAX_MESSAGE_CHARS).refine((value) => value.trim().length > 0, "Message cannot be empty"),
  threadId: z.string().regex(THREAD_ID).optional(),
  waitSeconds: z.number().min(0).max(WAIT_MAX_SECONDS).optional(),
  idempotencyKey: z.string().regex(IDEMPOTENCY_KEY).optional(),
}).strict();
const respondSchema = z.object({
  behavior: z.enum(["allow", "deny", "answer"]),
  message: z.string().max(BOT_API_MAX_MESSAGE_CHARS).optional(),
}).strict();
const routineRunSchema = z.object({ payload: z.unknown().optional() }).strict();

type IntegrationStore = Pick<Store, "bot" | "botByThread" | "tasks" | "taskByThread" | "messagesFor" | "activeLeaf" | "onChange">;

export interface IntegrationBotApi {
  runCall: BotApiRunCall;
  threadState: BotApiThreadState;
  canConfine?: (botId: string) => boolean;
  included?: () => boolean;
  claimRequest?: () => () => void;
}

export interface IntegrationAnswerCardInput {
  auth: RequestAuth;
  threadId: string;
  requestId: string;
  behavior: "allow" | "deny" | "answer";
  message?: string;
}

export type IntegrationAnswerCard = (
  input: IntegrationAnswerCardInput,
) => Promise<{ ok: true } | { ok: false; status: number; error: string }>;

export interface IntegrationTokenHostDeps {
  store?: IntegrationStore;
  manager?: IntegrationTokenManager;
  file?: string;
  now?: () => number;
  record?: (auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">) => void;
  botApi?: IntegrationBotApi;
  answerCard?: IntegrationAnswerCard;
  routines?: () => RoutineManager | null;
  openCards?: typeof openCardRows;
}

interface RouteResult {
  status: number;
  body: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function auditActor(auth: RequestAuth): DecisionActor {
  if (auth.kind === "loopback") return auth.trust === "service" ? { kind: "worker" } : { kind: "loopback" };
  const session = auth.session;
  return {
    kind: "session",
    sessionId: session.id,
    label: session.label,
    ...(session.email ? { email: session.email } : {}),
    ...(session.userId && !session.userId.startsWith("portal:") ? { userId: session.userId } : {}),
  };
}

function refuse(res: ServerResponse, auth: Extract<IntegrationAuthorization, { ok: false }>): true {
  if (auth.status === 401) res.setHeader("www-authenticate", 'Bearer realm="openmausbot"');
  if (auth.retryAfterSeconds !== undefined) res.setHeader("retry-after", String(auth.retryAfterSeconds));
  json(res, auth.status, { error: auth.error, code: auth.code });
  return true;
}

function apiError(status: number, message: string, code: string): Error {
  return Object.assign(new Error(message), { status, code });
}

function failureResult(error: unknown): { status: number; code: string; body: { error: string; code: string } } {
  if (error instanceof Error && error.message === "sendId already belongs to another message") {
    return {
      status: 409,
      code: "idempotency_conflict",
      body: { error: "Idempotency-Key was already used with a different request.", code: "idempotency_conflict" },
    };
  }
  if (error instanceof Error && error.message === "no such thread") {
    return { status: 404, code: "thread_not_found", body: { error: "No such thread.", code: "thread_not_found" } };
  }
  const parsed = z.object({
    status: z.number().int().min(100).max(599).optional(),
    code: z.string().min(1).max(80).optional(),
    forCaller: z.boolean().optional(),
  }).safeParse(error);
  const status = parsed.success && parsed.data.status ? parsed.data.status : 500;
  const code = parsed.success && parsed.data.code ? parsed.data.code
    : status === 400 ? "invalid_request"
      : status === 401 ? "unauthorized"
        : status === 403 ? "forbidden"
          : status === 404 ? "not_found"
            : status === 409 ? "conflict"
              : status === 413 ? "payload_too_large"
                : status === 415 ? "unsupported_media_type"
                  : status === 429 ? "rate_limited"
                    : status === 502 ? "upstream_failed"
                      : status === 503 ? "unavailable"
                        : "internal_error";
  const message = status >= 500
    ? parsed.success && parsed.data.forCaller && error instanceof Error ? error.message : "The request could not be completed."
    : error instanceof Error ? error.message : "Request failed";
  return { status, code, body: { error: message, code } };
}

function idempotencyHeader(req: IncomingMessage): string | undefined {
  const raw = headerValue(req.headers["idempotency-key"]);
  if (raw === undefined) return undefined;
  const key = raw.trim();
  if (!IDEMPOTENCY_KEY.test(key)) throw apiError(400, "Idempotency-Key must be 1-128 letters, digits, dot, colon, underscore or hyphen.", "invalid_idempotency_key");
  return key;
}

function sendIdFor(tokenId: string, key: string): string {
  return `int_${createHash("sha256").update(`${tokenId}\0${key}`).digest("base64url")}`;
}

function eventIdFor(tokenId: string, key: string): string {
  return `int-${createHash("sha256").update(`${tokenId}\0${key}`).digest("base64url").slice(0, 32)}`;
}

function replyResult(state: BotApiReply): RouteResult {
  if ("reply" in state) {
    return {
      status: 200,
      body: {
        threadId: state.thread,
        status: "completed",
        reply: state.reply,
        ...(state.attachments ? { attachments: state.attachments } : {}),
      } satisfies IntegrationMessageReply,
    };
  }
  return { status: 202, body: { threadId: state.thread, status: state.status } satisfies IntegrationMessageReply };
}

function runCallResult(result: { status: number; body: BotApiReply }): RouteResult {
  if ("reply" in result.body) return replyResult(result.body);
  return {
    status: result.status,
    body: {
      threadId: result.body.thread,
      status: result.body.status,
      ...(result.status === 409 ? { code: "thread_busy" } : {}),
    },
  };
}

function publicRoutine(routine: Routine): IntegrationRoutine {
  return {
    id: routine.id,
    name: routine.name,
    prompt: routine.prompt,
    target: routine.target,
    botId: routine.botId,
    ...(routine.botIds?.length ? { botIds: [...routine.botIds] } : {}),
    schedule: routine.schedule,
    enabled: routine.enabled,
    nextRunAt: routine.nextRunAt,
    createdAt: routine.createdAt,
    updatedAt: routine.updatedAt,
  };
}

function publicRun(run: RoutineRun): IntegrationRoutineRun {
  return {
    id: run.id,
    routineId: run.routineId,
    routineName: run.routineName,
    botId: run.botId,
    status: run.status,
    scheduledFor: run.scheduledFor,
    createdAt: run.createdAt,
    ...(run.startedAt === undefined ? {} : { startedAt: run.startedAt }),
    ...(run.finishedAt === undefined ? {} : { finishedAt: run.finishedAt }),
    ...(run.output === undefined ? {} : { output: run.output }),
    ...(run.error === undefined ? {} : { error: run.error }),
    ...(run.attention === undefined ? {} : { attention: run.attention }),
    ...(run.threadId === undefined ? {} : { threadId: run.threadId }),
    ...(run.resultsThreadId === undefined ? {} : { resultsThreadId: run.resultsThreadId }),
  };
}

type ParsedApprovalCard = { requestId: string; kind: "approval" | "question"; title: string; subtitle: string; options: string[]; tool?: string };
type OpenCard = ReturnType<typeof openCardRows>[number];

function parseCard(value: unknown): ParsedApprovalCard | undefined {
  let card = value;
  if (typeof value === "string") {
    try { card = JSON.parse(value); } catch { return undefined; }
  }
  if (!isRecord(card) || typeof card.requestId !== "string" || !card.requestId) return undefined;
  return {
    requestId: card.requestId,
    kind: card.requestType === "question" ? "question" : "approval",
    title: typeof card.title === "string" ? card.title : "",
    subtitle: typeof card.subtitle === "string" ? card.subtitle : "",
    options: Array.isArray(card.options) ? card.options.filter((option): option is string => typeof option === "string").slice(0, 50) : [],
    ...(typeof card.tool === "string" ? { tool: card.tool } : {}),
  };
}

function cardBelongsToBot(store: IntegrationStore, row: { threadId: string; fromBotId: string | null }, botId: string): boolean {
  return row.fromBotId === botId || store.botByThread(row.threadId)?.id === botId;
}

function pendingApprovalCards(store: IntegrationStore, botId: string, cards: readonly OpenCard[]): Array<{ row: OpenCard; card: ParsedApprovalCard }> {
  const byRequest = new Map<string, { row: OpenCard; card: ParsedApprovalCard }>();
  for (const row of cards) {
    if (!cardBelongsToBot(store, row, botId)) continue;
    const card = parseCard(row.card);
    if (!card) continue;
    const current = byRequest.get(card.requestId);
    if (!current || (Boolean(current.row.copyOf) && !row.copyOf)) byRequest.set(card.requestId, { row, card });
  }
  return [...byRequest.values()].sort((first, second) => first.row.at - second.row.at);
}

function integrationThread(store: IntegrationStore, botId: string, threadId: string) {
  const task = store.taskByThread(botId, threadId);
  return task?.botApi === true && task.botApiPlatform !== true && task.botApiAsOwner !== true ? task : undefined;
}

function apiTranscript(store: IntegrationStore, threadId: string): Message[] {
  const messages: Message[] = [];
  let own = false;
  for (const message of store.messagesFor(threadId)) {
    if (message.role === "user") own = message.via === "api";
    if (own) messages.push(message);
  }
  return messages;
}

function transcriptPage(store: IntegrationStore, threadId: string, before: string | undefined, limit: number): RouteResult {
  const all = apiTranscript(store, threadId);
  const end = before === undefined ? all.length : all.findIndex((message) => message.id === before);
  if (before !== undefined && end < 0) throw apiError(404, "No such transcript cursor.", "invalid_cursor");
  const start = Math.max(0, end - limit);
  const messages = all.slice(start, end).map((message) => pageMessage(message)) as WireMessage[];
  return {
    status: 200,
    body: {
      threadId,
      messages,
      hasMore: start > 0,
      nextBefore: start > 0 && all[start] ? all[start]!.id : null,
      activeLeafId: store.activeLeaf(threadId),
    } satisfies IntegrationTranscriptPage,
  };
}

export function createIntegrationTokenHost(deps: IntegrationTokenHostDeps = {}) {
  const store = deps.store;
  const clock = deps.now ?? Date.now;
  const manager = deps.manager ?? new IntegrationTokenManager({
    ...(deps.file ? { file: deps.file } : {}),
    now: clock,
  });
  const stopStore = store?.onChange((change) => {
    if (change.type !== "bot.deleted") return;
    try {
      manager.removeBot(change.botId);
    } catch (error) {
      console.warn("integration tokens: could not remove deleted bot scope:", error);
    }
  });
  const record = deps.record ?? ((auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">) => {
    appendAdminAction(DATA_DIR, { ...row, actor: auditActor(auth) });
  });
  const routes = createIntegrationTokenRoutes({
    manager,
    ...(store ? { botExists: (botId: string) => Boolean(store.bot(botId)) } : {}),
    record,
    now: clock,
  });
  const sequencer = new SendSequencer();
  const openCards = deps.openCards ?? openCardRows;
  const integrationCardAuth: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };

  function requireStore(): IntegrationStore {
    if (!store) throw apiError(503, "The integration API is unavailable.", "integration_api_unavailable");
    return store;
  }

  function requireBotApi(): IntegrationBotApi {
    if (!deps.botApi) throw apiError(503, "The integration API is unavailable.", "integration_api_unavailable");
    return deps.botApi;
  }

  function requireRoutines(): RoutineManager {
    const routines = deps.routines?.();
    if (!routines) throw apiError(503, "The integration API is unavailable.", "integration_api_unavailable");
    return routines;
  }

  async function readJson(req: IncomingMessage): Promise<unknown> {
    const type = headerValue(req.headers["content-type"]);
    if (type && type.split(";", 1)[0]!.trim().toLowerCase() !== "application/json") {
      throw apiError(415, "Send JSON: Content-Type: application/json.", "unsupported_media_type");
    }
    return readBody(req);
  }

  function requireBot(botId: string) {
    const bot = requireStore().bot(botId);
    if (!bot) throw apiError(404, "No bot with that id.", "bot_not_found");
    return bot;
  }

  function priorSend(botId: string, sendId: string, text: string, threadId: string | undefined): { threadId: string } | "conflict" | undefined {
    const data = requireStore();
    for (const task of data.tasks(botId)) {
      if (task.botApi !== true || task.botApiPlatform === true || task.botApiAsOwner === true) continue;
      const found = data.messagesFor(task.threadId).find((message) => message.sendId === sendId && message.role === "user");
      if (!found) continue;
      if (found.kind !== "text" || found.text !== text || (threadId !== undefined && threadId !== task.threadId)) return "conflict";
      return { threadId: task.threadId };
    }
    return undefined;
  }

  async function callBotApi(botId: string, call: BotApiCall, sendId?: string) {
    const api = requireBotApi();
    let release: (() => void) | undefined;
    const done = () => {
      release?.();
      release = undefined;
    };
    try {
      release = api.claimRequest?.();
      return await api.runCall(botId, call, done, false, undefined, sendId);
    } finally {
      done();
    }
  }

  async function sendMessage(botId: string, req: IncomingMessage, tokenId: string): Promise<RouteResult> {
    requireBot(botId);
    const api = requireBotApi();
    if (api.included && !api.included()) throw apiError(403, BOT_API_UPGRADE, "upgrade_required");
    if (api.canConfine && !api.canConfine(botId)) {
      throw apiError(403, "This bot's AI can't take integration API calls. Choose another AI for this bot.", "cannot_confine");
    }
    const parsed = sendSchema.safeParse(await readJson(req));
    if (!parsed.success) throw apiError(400, schemaIssue(parsed.error, "Send { message }"), "invalid_request");
    const headerKey = idempotencyHeader(req);
    const bodyKey = parsed.data.idempotencyKey;
    if (headerKey && bodyKey && headerKey !== bodyKey) throw apiError(400, "Idempotency-Key header and body must match.", "idempotency_key_mismatch");
    const key = headerKey ?? bodyKey;
    const message = withoutAttachmentTags(parsed.data.message);
    const call: BotApiCall = {
      message,
      ...(parsed.data.threadId === undefined ? {} : { thread: parsed.data.threadId }),
      ...(parsed.data.waitSeconds === undefined ? {} : { wait: parsed.data.waitSeconds }),
    };
    if (key) {
      const sendId = sendIdFor(tokenId, key);
      const prior = priorSend(botId, sendId, message, parsed.data.threadId);
      if (prior === "conflict") throw apiError(409, "Idempotency-Key was already used with a different request.", "idempotency_conflict");
      if (prior) return replyResult(api.threadState(botId, prior.threadId));
      const result = await sequencer.run(
        `${tokenId}:${key}`,
        JSON.stringify([botId, parsed.data.threadId ?? null, message]),
        async () => {
          const again = priorSend(botId, sendId, message, parsed.data.threadId);
          if (again === "conflict") throw apiError(409, "Idempotency-Key was already used with a different request.", "idempotency_conflict");
          if (again) return { reused: true as const, threadId: again.threadId };
          const called = await callBotApi(botId, call, sendId);
          return { reused: false as const, called };
        },
      );
      if (result.reused) return replyResult(api.threadState(botId, result.threadId));
      return runCallResult(result.called);
    }
    return runCallResult(await callBotApi(botId, call));
  }

  function threadReply(botId: string, threadId: string): RouteResult {
    const data = requireStore();
    requireBot(botId);
    if (!integrationThread(data, botId, threadId)) throw apiError(404, "No such integration API thread.", "thread_not_found");
    return replyResult(requireBotApi().threadState(botId, threadId));
  }

  function transcript(botId: string, threadId: string, url: URL): RouteResult {
    const data = requireStore();
    requireBot(botId);
    if (!integrationThread(data, botId, threadId)) throw apiError(404, "No such integration API thread.", "thread_not_found");
    const rawLimit = url.searchParams.get("limit");
    let limit = MESSAGE_PAGE_DEFAULT;
    if (rawLimit !== null) {
      if (!/^\d{1,3}$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > MESSAGE_PAGE_MAX) {
        throw apiError(400, `limit must be an integer from 1 to ${MESSAGE_PAGE_MAX}.`, "invalid_limit");
      }
      limit = Number(rawLimit);
    }
    const before = url.searchParams.get("before") ?? undefined;
    if (before !== undefined && !THREAD_ID.test(before)) throw apiError(400, "before must be a message id.", "invalid_cursor");
    return transcriptPage(data, threadId, before, limit);
  }

  function approvals(botId: string): RouteResult {
    const data = requireStore();
    requireBot(botId);
    const rows = pendingApprovalCards(data, botId, openCards()).map(({ row, card }): IntegrationApproval => ({
      id: row.id,
      threadId: row.threadId,
      requestId: card.requestId,
      kind: card.kind,
      title: card.title,
      subtitle: card.subtitle,
      options: card.options,
      ...(card.tool ? { tool: card.tool } : {}),
      createdAt: row.at,
    }));
    return { status: 200, body: { approvals: rows } };
  }

  async function respondApproval(botId: string, requestId: string, req: IncomingMessage): Promise<RouteResult> {
    const data = requireStore();
    requireBot(botId);
    if (!deps.answerCard) throw apiError(503, "The integration API is unavailable.", "integration_api_unavailable");
    const parsed = respondSchema.safeParse(await readJson(req));
    if (!parsed.success) throw apiError(400, schemaIssue(parsed.error, "Send { behavior }"), "invalid_request");
    const pending = pendingApprovalCards(data, botId, openCards()).find(({ card }) => card.requestId === requestId);
    if (!pending) throw apiError(404, "No open approval or question with that requestId.", "approval_not_found");
    const result = await deps.answerCard({
      auth: integrationCardAuth,
      threadId: pending.row.threadId,
      requestId,
      behavior: parsed.data.behavior,
      ...(parsed.data.message === undefined ? {} : { message: parsed.data.message }),
    });
    if (!result.ok) return { status: result.status, body: { error: result.error, code: "approval_failed" } };
    return { status: 200, body: { ok: true } };
  }

  function routineForBot(routine: Routine, botId: string): boolean {
    if (routine.botId !== botId || routine.target !== "bot") return false;
    const bots = routine.botIds?.length ? routine.botIds : [routine.botId];
    return bots.every((id) => id === botId);
  }

  function routines(botId: string): RouteResult {
    requireBot(botId);
    const manager = requireRoutines();
    return {
      status: 200,
      body: {
        routines: manager.listRoutines().filter((routine) => routineForBot(routine, botId)).map(publicRoutine),
      },
    };
  }

  async function triggerRoutine(botId: string, routineId: string, req: IncomingMessage, tokenId: string): Promise<RouteResult> {
    requireBot(botId);
    const manager = requireRoutines();
    const routine = manager.routineById(routineId);
    if (!routine || !routineForBot(routine, botId)) throw apiError(404, "No such routine for that bot.", "routine_not_found");
    const parsed = routineRunSchema.safeParse(await readJson(req));
    if (!parsed.success) throw apiError(400, schemaIssue(parsed.error, "Send {} or { payload }"), "invalid_request");
    const key = idempotencyHeader(req);
    if (routine.schedule.type === "event") {
      const payload = parsed.data.payload;
      const explicit = isRecord(payload) && (typeof payload.id === "string" || typeof payload.type === "string") ? payload : undefined;
      const id = key ? eventIdFor(tokenId, key) : explicit && typeof explicit.id === "string" ? explicit.id : randomUUID();
      const type = explicit && typeof explicit.type === "string" ? explicit.type : "integration.event";
      const data = explicit ? (Object.hasOwn(explicit, "data") ? explicit.data : undefined) : payload;
      const queued = manager.enqueueEvent(routine.id, { id, type, ...(data === undefined ? {} : { data }) });
      const run = manager.runById(queued.id);
      const queuedAt = clock();
      return {
        status: 202,
        body: {
          run: run ? publicRun(run) : {
            id: queued.id, routineId: routine.id, routineName: routine.name, botId: routine.botId,
            status: "queued", scheduledFor: queuedAt, createdAt: queuedAt,
          },
        },
      };
    }
    if (parsed.data.payload !== undefined) {
      throw apiError(400, "This routine does not accept a payload. Trigger an event routine or omit payload.", "payload_not_supported");
    }
    const run = manager.runNow(routine.id);
    if (!run) throw apiError(404, "No such routine for that bot.", "routine_not_found");
    return { status: 201, body: { run: publicRun(run) } };
  }

  function routineRun(botId: string, runId: string): RouteResult {
    requireBot(botId);
    const run = requireRoutines().runById(runId);
    if (!run || run.botId !== botId) throw apiError(404, "No such run for that bot.", "run_not_found");
    return { status: 200, body: { run: publicRun(run) } };
  }

  async function runAuthorized(
    req: IncomingMessage,
    res: ServerResponse,
    requirement: { botId?: string; action?: IntegrationAction },
    location: { method: string; path: string },
    work: (auth: Extract<IntegrationAuthorization, { ok: true }>) => Promise<RouteResult>,
  ): Promise<true> {
    const auth = authorizeIntegrationRequest(manager, req.headers.authorization, requirement, location);
    if (!auth.ok) {
      req.resume();
      return refuse(res, auth);
    }
    if (location.method === "GET") req.resume();
    try {
      const result = await work(auth);
      const code = isRecord(result.body) && typeof result.body.code === "string" ? result.body.code : undefined;
      auth.complete(result.status, code ? { reason: code } : undefined);
      json(res, result.status, result.body);
    } catch (error) {
      const failure = failureResult(error);
      req.resume();
      auth.complete(failure.status, { reason: failure.code });
      json(res, failure.status, failure.body);
    }
    return true;
  }

  function methodNotAllowed(req: IncomingMessage, res: ServerResponse, allow: string): true {
    req.resume();
    res.setHeader("allow", allow);
    json(res, 405, { error: "Method not allowed.", code: "method_not_allowed" });
    return true;
  }

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname !== INTEGRATION_API_PREFIX && !url.pathname.startsWith(`${INTEGRATION_API_PREFIX}/`)) return false;
    res.setHeader("cache-control", "no-store");
    const method = (req.method ?? "GET").toUpperCase();
    const path = url.pathname;
    if (path === `${INTEGRATION_API_PREFIX}/me`) {
      if (method !== "GET") return methodNotAllowed(req, res, "GET");
      req.resume();
      const auth = authorizeIntegrationRequest(manager, req.headers.authorization, {}, { method: "GET", path: url.pathname });
      if (!auth.ok) return refuse(res, auth);
      auth.complete(200);
      json(res, 200, { token: manager.list().find((token) => token.id === auth.token.id) ?? auth.token });
      return true;
    }
    const match = /^\/v1\/bots\/([\w-]{1,128})\/(messages|threads\/[\w-]{1,128}|threads\/[\w-]{1,128}\/messages|approvals|approvals\/[A-Za-z0-9_.:-]{1,128}\/respond|routines|routines\/[\w-]{1,128}\/run|routine-runs\/[\w-]{1,128})$/.exec(path);
    if (match) {
      const botId = match[1]!;
      const tail = match[2]!;
      if (tail === "messages") {
        if (method !== "POST") return methodNotAllowed(req, res, "POST");
        return runAuthorized(req, res, { botId, action: "send" }, { method, path }, (auth) => sendMessage(botId, req, auth.token.id));
      }
      if (/^threads\/[\w-]{1,128}$/.test(tail)) {
        if (method !== "GET") return methodNotAllowed(req, res, "GET");
        const threadId = tail.slice("threads/".length);
        return runAuthorized(req, res, { botId, action: "read" }, { method, path }, async () => threadReply(botId, threadId));
      }
      if (/^threads\/[\w-]{1,128}\/messages$/.test(tail)) {
        if (method !== "GET") return methodNotAllowed(req, res, "GET");
        const threadId = tail.slice("threads/".length, -"/messages".length);
        return runAuthorized(req, res, { botId, action: "read" }, { method, path }, async () => transcript(botId, threadId, url));
      }
      if (tail === "approvals") {
        if (method !== "GET") return methodNotAllowed(req, res, "GET");
        return runAuthorized(req, res, { botId, action: "approvals" }, { method, path }, async () => approvals(botId));
      }
      if (/^approvals\/[A-Za-z0-9_.:-]{1,128}\/respond$/.test(tail)) {
        if (method !== "POST") return methodNotAllowed(req, res, "POST");
        const requestId = tail.slice("approvals/".length, -"/respond".length);
        return runAuthorized(req, res, { botId, action: "approvals" }, { method, path }, async () => respondApproval(botId, requestId, req));
      }
      if (tail === "routines") {
        if (method !== "GET") return methodNotAllowed(req, res, "GET");
        return runAuthorized(req, res, { botId, action: "routines" }, { method, path }, async () => routines(botId));
      }
      if (/^routines\/[\w-]{1,128}\/run$/.test(tail)) {
        if (method !== "POST") return methodNotAllowed(req, res, "POST");
        const routineId = tail.slice("routines/".length, -"/run".length);
        return runAuthorized(req, res, { botId, action: "routines" }, { method, path }, (auth) => triggerRoutine(botId, routineId, req, auth.token.id));
      }
      if (/^routine-runs\/[\w-]{1,128}$/.test(tail)) {
        if (method !== "GET") return methodNotAllowed(req, res, "GET");
        const runId = tail.slice("routine-runs/".length);
        return runAuthorized(req, res, { botId, action: "routines" }, { method, path }, async () => routineRun(botId, runId));
      }
    }
    req.resume();
    json(res, 404, { error: "Not found.", code: "not_found" });
    return true;
  }

  return {
    manager,
    routes,
    handle,
    close() {
      stopStore?.();
      manager.close();
    },
  };
}
