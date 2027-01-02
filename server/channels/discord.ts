import { WebSocket } from "ws";
import { z } from "zod";

import type {
  ChannelAdapter,
  ChannelFailure,
  ChannelIdentity,
  ChannelInboundMessage,
  ChannelListenInput,
  ChannelListener,
  ChannelResult,
  ChannelSendInput,
  ChannelSendResult,
  ChannelTiming,
} from "./adapter.ts";
import { channelFailure, escapeRegExp, integerOf, parseJson, sleep, stringOf, unexpectedChannelFailure } from "./util.ts";

export const DISCORD_API_BASE = "https://discord.com/api/v10";
export const DISCORD_MAX_MESSAGE_LENGTH = 2000;
export const DISCORD_GATEWAY_VERSION = 10;
/** GUILDS | GUILD_MESSAGES | DIRECT_MESSAGES | MESSAGE_CONTENT. */
export const DISCORD_DEFAULT_INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);
export const DISCORD_TOKEN_PATTERN = /^[A-Za-z0-9._-]{20,512}$/u;
export const DISCORD_REQUEST_TIMEOUT_MS = 15_000;
export const DISCORD_RECONNECT_MIN_MS = 1_000;
export const DISCORD_RECONNECT_MAX_MS = 30_000;

const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
const SESSION_RESET_CLOSE_CODES = new Set([4007, 4009]);

/** A loopback REST/Gateway stand-in is available only for tests; every other value keeps Discord's real address. */
export function discordApiBase(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.OMB_DISCORD_API_BASE?.trim() ?? "";
  if (!raw) return DISCORD_API_BASE;
  try {
    const url = new URL(raw);
    if (url.protocol === "http:" && url.hostname === "127.0.0.1" && !url.search && !url.hash && (url.pathname === "/" || url.pathname === "" || url.pathname === "/api/v10")) {
      return `${url.origin}/api/v10`;
    }
  } catch {}
  return DISCORD_API_BASE;
}

const userSchema = z.object({
  id: z.union([z.string().min(1), z.number()]),
  username: z.string().optional(),
  global_name: z.string().nullable().optional(),
  bot: z.boolean().optional(),
}).passthrough();

const meSchema = z.object({
  id: z.union([z.string().min(1), z.number()]),
  username: z.string().min(1),
  global_name: z.string().nullable().optional(),
}).passthrough();

const gatewaySchema = z.object({
  url: z.string().min(1),
  shards: z.number().int().optional(),
}).passthrough();

const messageSchema = z.object({
  id: z.union([z.string().min(1), z.number()]),
  channel_id: z.union([z.string().min(1), z.number()]),
  guild_id: z.union([z.string().min(1), z.number()]).nullable().optional(),
  author: userSchema,
  member: z.object({ nick: z.string().nullable().optional() }).passthrough().optional(),
  content: z.string().optional(),
  mentions: z.array(z.object({ id: z.union([z.string().min(1), z.number()]) }).passthrough()).optional(),
  message_reference: z.object({ message_id: z.union([z.string().min(1), z.number()]).optional() }).passthrough().optional(),
  referenced_message: z.object({ author: userSchema.optional() }).passthrough().nullable().optional(),
  type: z.number().int().optional(),
  timestamp: z.string().optional(),
  webhook_id: z.union([z.string(), z.number()]).optional(),
}).passthrough();

const frameSchema = z.object({
  op: z.number().int(),
  s: z.number().int().nullable().optional(),
  t: z.string().nullable().optional(),
  d: z.unknown().optional(),
}).passthrough();

const readySchema = z.object({
  session_id: z.string().min(1).max(200),
  resume_gateway_url: z.string().min(1).max(500).optional(),
  user: z.object({ id: z.union([z.string().min(1), z.number()]), username: z.string().optional() }).passthrough().optional(),
}).passthrough();

const helloSchema = z.object({ heartbeat_interval: z.number().finite().positive() }).passthrough();

interface DiscordCursor {
  sessionId?: string;
  sequence?: number;
  resumeGatewayUrl?: string;
}

function readCursor(cursor: unknown): DiscordCursor {
  if (!cursor || typeof cursor !== "object") return {};
  const record = cursor as Record<string, unknown>;
  const sessionId = stringOf(record.sessionId, 200);
  const sequence = integerOf(record.sequence);
  const resumeGatewayUrl = typeof record.resumeGatewayUrl === "string" && record.resumeGatewayUrl.length <= 500 ? record.resumeGatewayUrl : undefined;
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(sequence !== undefined && sequence >= 0 ? { sequence } : {}),
    ...(resumeGatewayUrl ? { resumeGatewayUrl } : {}),
  };
}

function cursorPayload(cursor: DiscordCursor): Record<string, unknown> {
  return {
    ...(cursor.sessionId ? { sessionId: cursor.sessionId } : {}),
    ...(cursor.sequence === undefined ? {} : { sequence: cursor.sequence }),
    ...(cursor.resumeGatewayUrl ? { resumeGatewayUrl: cursor.resumeGatewayUrl } : {}),
  };
}

function safeGatewayUrl(raw: string, apiBase: string): string {
  const url = new URL(raw);
  const loopbackApi = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/iu.test(apiBase);
  if (url.protocol === "wss:") {
    if (!loopbackApi && url.hostname !== "discord.gg" && !url.hostname.endsWith(".discord.gg")) throw new Error("unsafe gateway address");
  } else if (url.protocol === "ws:") {
    if (!loopbackApi || !["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname)) throw new Error("unsafe gateway address");
  } else {
    throw new Error("unsafe gateway address");
  }
  url.searchParams.set("v", String(DISCORD_GATEWAY_VERSION));
  url.searchParams.set("encoding", "json");
  return url.toString();
}

function fatalCloseFailure(code: number): ChannelFailure {
  switch (code) {
    case 4004:
      return channelFailure("Discord rejected the bot token.", { code, retryable: false });
    case 4010:
    case 4011:
      return channelFailure("Discord requires sharding for this bot; this adapter supports one shard.", { code, retryable: false });
    case 4012:
      return channelFailure("Discord rejected this Gateway API version.", { code, retryable: false });
    case 4013:
    case 4014:
      return channelFailure("Discord refused the requested Gateway intents. Enable Message Content Intent for the bot in the Discord Developer Portal.", { code, retryable: false });
    default:
      return channelFailure(`Discord Gateway closed (code ${code}).`, { code, retryable: false });
  }
}

/**
 * Converts one Discord MESSAGE_CREATE payload into the shared inbound shape. Bot/webhook authors, empty content, and
 * system messages return null; a message that only mentions the bot also returns null.
 */
export function parseDiscordMessage(raw: unknown, identity: ChannelIdentity): ChannelInboundMessage | null {
  const parsed = messageSchema.safeParse(raw);
  if (!parsed.success) return null;
  const message = parsed.data;
  const authorId = String(message.author.id);
  if (authorId === identity.id || message.author.bot === true || message.webhook_id !== undefined) return null;
  const type = message.type ?? 0;
  if (type !== 0 && type !== 19 && type !== 21) return null;
  const rawText = message.content ?? "";
  if (!rawText.trim()) return null;

  const mentionPattern = new RegExp(`<@!?${escapeRegExp(identity.id)}>`, "gu");
  const tagMention = new RegExp(`<@!?${escapeRegExp(identity.id)}>`, "u").test(rawText);
  const listedMention = message.mentions?.some((mention) => String(mention.id) === identity.id) ?? false;
  const referencedAuthor = message.referenced_message?.author ? String(message.referenced_message.author.id) : undefined;
  const repliedToBot = referencedAuthor === identity.id;
  const mentionsBot = tagMention || listedMention || repliedToBot;
  const text = rawText.replace(mentionPattern, "").trim();
  if (!text) return null;

  const guildId = message.guild_id === null || message.guild_id === undefined ? undefined : String(message.guild_id);
  const senderName = message.member?.nick ?? message.author.global_name ?? message.author.username ?? authorId;
  const replyToMessageId = message.message_reference?.message_id === undefined ? undefined : String(message.message_reference.message_id);
  const timestamp = message.timestamp ? Date.parse(message.timestamp) : Number.NaN;
  return {
    platform: "discord",
    eventId: String(message.id),
    messageId: String(message.id),
    conversation: {
      platform: "discord",
      id: String(message.channel_id),
      kind: guildId ? "channel" : "direct",
      ...(guildId ? { guildId } : {}),
    },
    sender: {
      id: authorId,
      name: senderName,
      ...(message.author.username ? { username: message.author.username } : {}),
    },
    text,
    mentionsBot,
    ...(replyToMessageId ? { replyToMessageId } : {}),
    ...(Number.isFinite(timestamp) ? { timestamp } : {}),
  };
}

export interface DiscordAdapterOptions {
  apiBase?: string;
  fetchImpl?: typeof fetch;
  timing?: ChannelTiming;
  intents?: number;
}

type GatewayOutcome =
  | { kind: "stopped" }
  | { kind: "fatal"; error: ChannelFailure }
  | { kind: "failed"; error: ChannelFailure }
  | { kind: "closed"; code: number; connected: boolean };

export function createDiscordAdapter(options: DiscordAdapterOptions = {}): ChannelAdapter {
  const base = (options.apiBase ?? discordApiBase()).replace(/\/+$/u, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const timing = options.timing ?? {};
  const requestTimeoutMs = timing.requestTimeoutMs ?? DISCORD_REQUEST_TIMEOUT_MS;
  const reconnectMin = timing.reconnectMinMs ?? timing.backoffMinMs ?? DISCORD_RECONNECT_MIN_MS;
  const reconnectMax = Math.max(reconnectMin, timing.reconnectMaxMs ?? timing.backoffMaxMs ?? DISCORD_RECONNECT_MAX_MS);
  const intents = options.intents ?? DISCORD_DEFAULT_INTENTS;

  async function request(
    token: string,
    method: string,
    path: string,
    body?: Record<string, unknown>,
    signal?: AbortSignal,
    bodyRequired = false,
  ): Promise<ChannelResult<unknown>> {
    const timeout = AbortSignal.timeout(Math.max(1, requestTimeoutMs));
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await fetchImpl(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bot ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: combined,
      });
    } catch {
      if (signal?.aborted) return { ok: false, error: channelFailure("Discord request stopped.", { retryable: false, secrets: [token] }) };
      return { ok: false, error: channelFailure("Discord could not be reached.", { retryable: true, secrets: [token] }) };
    }
    let raw: unknown = null;
    if (response.status !== 204) {
      try {
        raw = await response.json();
      } catch {
        if (bodyRequired) {
          if (signal?.aborted) return { ok: false, error: channelFailure("Discord request stopped.", { retryable: false, secrets: [token] }) };
          if (timeout.aborted) return { ok: false, error: channelFailure("Discord could not be reached.", { retryable: true, secrets: [token] }) };
        }
      }
    }
    if (response.ok) return { ok: true, value: raw };

    const record = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    const retryHeader = response.headers.get("retry-after") ?? response.headers.get("x-ratelimit-reset-after");
    const retrySeconds = typeof record.retry_after === "number" ? record.retry_after : retryHeader ? Number(retryHeader) : Number.NaN;
    const retryAfterMs = Number.isFinite(retrySeconds) ? Math.max(0, retrySeconds * 1000) : undefined;
    const description = typeof record.message === "string" ? record.message : undefined;
    if (response.status === 401) {
      return { ok: false, error: channelFailure("Discord didn't accept this bot token.", { code: 401, retryable: false, secrets: [token] }) };
    }
    if (response.status === 429) {
      return {
        ok: false,
        error: channelFailure(description ?? "Discord rate-limited this request.", {
          code: 429,
          retryable: true,
          ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
          secrets: [token],
        }),
      };
    }
    return {
      ok: false,
      error: channelFailure(description ?? `Discord refused the request (HTTP ${response.status}).`, {
        code: response.status,
        retryable: response.status >= 500,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        secrets: [token],
      }),
    };
  }

  async function identify(token: string, signal?: AbortSignal): Promise<ChannelResult<ChannelIdentity>> {
    if (!DISCORD_TOKEN_PATTERN.test(token)) {
      return { ok: false, error: channelFailure("That doesn't look like a Discord bot token.", { retryable: false, secrets: [token] }) };
    }
    const answer = await request(token, "GET", "/users/@me", undefined, signal, true);
    if (!answer.ok) return { ok: false, error: answer.error };
    const me = meSchema.safeParse(answer.value);
    if (!me.success) return { ok: false, error: channelFailure("Discord answered without a bot user.", { retryable: false }) };
    const username = me.data.username;
    return {
      ok: true,
      value: {
        platform: "discord",
        id: String(me.data.id),
        username,
        ...(me.data.global_name ? { displayName: me.data.global_name } : { displayName: username }),
      },
    };
  }

  async function send(input: ChannelSendInput): Promise<ChannelResult<ChannelSendResult>> {
    if (!DISCORD_TOKEN_PATTERN.test(input.token)) {
      return { ok: false, error: channelFailure("That doesn't look like a Discord bot token.", { retryable: false, secrets: [input.token] }) };
    }
    if (!/^[A-Za-z0-9_-]{1,100}$/u.test(input.conversationId)) {
      return { ok: false, error: channelFailure("Discord channel id is invalid.", { retryable: false }) };
    }
    if (!input.text || !input.text.trim()) return { ok: false, error: channelFailure("Message text is empty.", { retryable: false }) };
    if (input.text.length > DISCORD_MAX_MESSAGE_LENGTH) {
      return { ok: false, error: channelFailure(`Discord messages are limited to ${DISCORD_MAX_MESSAGE_LENGTH} characters.`, { retryable: false }) };
    }
    const body: Record<string, unknown> = {
      content: input.text,
      allowed_mentions: { parse: [], replied_user: false },
    };
    if (input.replyToMessageId !== undefined) {
      if (!/^[A-Za-z0-9_-]{1,100}$/u.test(input.replyToMessageId)) {
        return { ok: false, error: channelFailure("Discord reply message id is invalid.", { retryable: false }) };
      }
      body.message_reference = { message_id: input.replyToMessageId, fail_if_not_exists: false };
    }
    const answer = await request(input.token, "POST", `/channels/${encodeURIComponent(input.conversationId)}/messages`, body, input.signal);
    if (!answer.ok) return { ok: false, error: answer.error };
    const sent = z.object({ id: z.union([z.string().min(1), z.number()]).optional() }).passthrough().safeParse(answer.value);
    return { ok: true, value: sent.success && sent.data.id !== undefined ? { messageId: String(sent.data.id) } : {} };
  }

  async function fetchGateway(token: string, signal: AbortSignal): Promise<ChannelResult<string>> {
    const answer = await request(token, "GET", "/gateway/bot", undefined, signal);
    if (!answer.ok) return answer;
    const parsed = gatewaySchema.safeParse(answer.value);
    if (!parsed.success) return { ok: false, error: channelFailure("Discord answered without a Gateway URL.", { retryable: true }) };
    if (parsed.data.shards !== undefined && parsed.data.shards > 1) {
      return { ok: false, error: channelFailure("Discord requires sharding for this bot; this adapter supports one shard.", { retryable: false }) };
    }
    try {
      return { ok: true, value: safeGatewayUrl(parsed.data.url, base) };
    } catch {
      return { ok: false, error: channelFailure("Discord returned an unsafe Gateway address.", { retryable: false }) };
    }
  }

  function listen(input: ChannelListenInput): ChannelListener {
    const lifecycle = new AbortController();
    const abort = () => lifecycle.abort();
    if (input.signal.aborted) lifecycle.abort();
    else input.signal.addEventListener("abort", abort, { once: true });
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      input.signal.removeEventListener("abort", abort);
      resolveDone();
    };
    let state: "connecting" | "connected" | "reconnecting" | "error" | "stopped" = "connecting";
    const emitStatus = (next: typeof state, error?: ChannelFailure) => {
      if (state === next && !error) return;
      state = next;
      input.onStatus?.({ state: next, at: Date.now(), ...(error ? { error } : {}) });
    };

    const cursor = readCursor(input.cursor);
    let lastSeq: number | null = cursor.sequence ?? null;
    let dirty = false;

    const persist = () => {
      input.onCursor(cursorPayload(cursor));
      dirty = false;
    };

    async function openSocket(): Promise<GatewayOutcome> {
      let gatewayUrl: string | undefined;
      if (cursor.sessionId && cursor.sequence !== undefined && cursor.resumeGatewayUrl) {
        try {
          gatewayUrl = safeGatewayUrl(cursor.resumeGatewayUrl, base);
        } catch {
          gatewayUrl = undefined;
        }
      }
      if (!gatewayUrl) {
        const fetched = await fetchGateway(input.token, lifecycle.signal);
        if (lifecycle.signal.aborted) return { kind: "stopped" };
        if (!fetched.ok) return fetched.error.retryable ? { kind: "failed", error: fetched.error } : { kind: "fatal", error: fetched.error };
        gatewayUrl = fetched.value;
      }

      let ws: WebSocket;
      try {
        ws = new WebSocket(gatewayUrl, { handshakeTimeout: Math.max(1, requestTimeoutMs), maxPayload: 4 * 1024 * 1024 });
      } catch {
        return { kind: "failed", error: channelFailure("Discord Gateway connection failed.", { retryable: true, secrets: [input.token] }) };
      }

      return new Promise<GatewayOutcome>((resolve) => {
        let settled = false;
        let closed = false;
        let connected = false;
        let clearSession = false;
        let fatalError: ChannelFailure | undefined;
        let awaitingAck = false;
        let heartbeat: ReturnType<typeof setTimeout> | null = null;
        let helloTimeout: ReturnType<typeof setTimeout> | null = null;
        let chain: Promise<void> = Promise.resolve();

        const clearHello = () => {
          if (helloTimeout) clearTimeout(helloTimeout);
          helloTimeout = null;
        };
        const stopHeartbeat = () => {
          if (heartbeat) clearTimeout(heartbeat);
          heartbeat = null;
        };
        const onAbort = () => {
          closed = true;
          stopHeartbeat();
          ws.terminate();
        };
        const settle = (outcome: GatewayOutcome) => {
          if (settled) return;
          settled = true;
          clearHello();
          stopHeartbeat();
          lifecycle.signal.removeEventListener("abort", onAbort);
          resolve(outcome);
        };
        const sendFrame = (frame: Record<string, unknown>): boolean => {
          if (closed || ws.readyState !== WebSocket.OPEN) return false;
          try {
            ws.send(JSON.stringify(frame));
            return true;
          } catch {
            return false;
          }
        };
        const scheduleHeartbeat = (interval: number) => {
          stopHeartbeat();
          if (closed || settled || lifecycle.signal.aborted) return;
          heartbeat = setTimeout(() => {
            heartbeat = null;
            if (closed || settled) return;
            if (awaitingAck) {
              ws.terminate();
              return;
            }
            awaitingAck = true;
            sendFrame({ op: 1, d: lastSeq });
            scheduleHeartbeat(interval);
          }, Math.max(1, interval));
          heartbeat.unref?.();
        };
        const handleHello = (data: unknown) => {
          clearHello();
          const hello = helloSchema.safeParse(data);
          if (!hello.success) {
            clearSession = true;
            ws.close(4000);
            return;
          }
          awaitingAck = false;
          scheduleHeartbeat(hello.data.heartbeat_interval);
          if (cursor.sessionId && cursor.sequence !== undefined) {
            sendFrame({ op: 6, d: { token: input.token, session_id: cursor.sessionId, seq: cursor.sequence } });
          } else {
            sendFrame({
              op: 2,
              d: {
                token: input.token,
                intents,
                properties: { os: process.platform, browser: "openmausbot", device: "openmausbot" },
              },
            });
          }
        };
        const enqueue = (work: () => Promise<void>) => {
          chain = chain.then(async () => {
            if (closed) return;
            await work();
          }).catch((error: unknown) => {
            if (lifecycle.signal.aborted || closed) return;
            closed = true;
            const failure = unexpectedChannelFailure(error, [input.token]);
            try { input.onError?.(failure); } catch {}
            try { emitStatus("reconnecting", failure); } catch {}
            ws.terminate();
          });
        };

        ws.on("open", () => {});
        ws.on("message", (data, isBinary) => {
          if (closed || isBinary) return;
          const frame = frameSchema.safeParse(parseJson(data.toString()));
          if (!frame.success) return;
          const { op, s, t, d } = frame.data;
          if (typeof s === "number") lastSeq = s;
          if (op === 10) {
            handleHello(d);
            return;
          }
          if (op === 11) {
            awaitingAck = false;
            return;
          }
          if (op === 1) {
            sendFrame({ op: 1, d: lastSeq });
            return;
          }
          if (op === 7) {
            ws.close(4000);
            return;
          }
          if (op === 9) {
            if (d !== true) clearSession = true;
            ws.close(4000);
            return;
          }
          if (op !== 0) return;
          enqueue(async () => {
            if (t === "READY") {
              const ready = readySchema.safeParse(d);
              if (!ready.success) {
                fatalError = channelFailure("Discord Gateway sent an invalid READY event.", { retryable: false, secrets: [input.token] });
                throw new Error(fatalError.message);
              }
              if (ready.data.user && String(ready.data.user.id) !== input.identity.id) {
                fatalError = channelFailure("Discord Gateway returned a different bot identity.", { retryable: false, secrets: [input.token] });
                throw new Error(fatalError.message);
              }
              cursor.sessionId = ready.data.session_id;
              cursor.sequence = s ?? cursor.sequence ?? 0;
              if (ready.data.resume_gateway_url) {
                try {
                  cursor.resumeGatewayUrl = safeGatewayUrl(ready.data.resume_gateway_url, base);
                } catch {
                  delete cursor.resumeGatewayUrl;
                }
              }
              persist();
              connected = true;
              emitStatus("connected");
              return;
            }
            if (t === "RESUMED") {
              if (typeof s === "number") cursor.sequence = s;
              persist();
              connected = true;
              emitStatus("connected");
              return;
            }
            if (t === "MESSAGE_CREATE") {
              const message = parseDiscordMessage(d, input.identity);
              if (message) await input.onMessage(message);
              if (typeof s === "number") {
                cursor.sequence = s;
                persist();
              }
              return;
            }
            if (typeof s === "number") {
              cursor.sequence = s;
              dirty = true;
            }
          });
        });
        ws.on("error", () => {});
        ws.on("close", (code) => {
          closed = true;
          clearHello();
          stopHeartbeat();
          if (lifecycle.signal.aborted) {
            void chain.finally(() => settle({ kind: "stopped" }));
            return;
          }
          void chain.finally(() => {
            if (fatalError) {
              settle({ kind: "fatal", error: fatalError });
              return;
            }
            const resetSession = SESSION_RESET_CLOSE_CODES.has(code) || clearSession;
            if (resetSession) {
              delete cursor.sessionId;
              delete cursor.sequence;
              delete cursor.resumeGatewayUrl;
              lastSeq = null;
              dirty = true;
            }
            try {
              if (dirty || connected || resetSession) persist();
            } catch (error: unknown) {
              try { input.onError?.(unexpectedChannelFailure(error, [input.token])); } catch {}
            }
            if (FATAL_CLOSE_CODES.has(code) && !clearSession) {
              settle({ kind: "fatal", error: fatalCloseFailure(code) });
              return;
            }
            settle({ kind: "closed", code, connected });
          });
        });
        helloTimeout = setTimeout(() => {
          if (!closed && !settled) ws.terminate();
        }, Math.max(1, requestTimeoutMs));
        helloTimeout.unref?.();
        lifecycle.signal.addEventListener("abort", onAbort, { once: true });
      });
    }

    const run = async () => {
      if (!DISCORD_TOKEN_PATTERN.test(input.token)) {
        const failure = channelFailure("That doesn't look like a Discord bot token.", { retryable: false, secrets: [input.token] });
        try { input.onError?.(failure); } catch {}
        emitStatus("error", failure);
        return;
      }
      let backoff = 0;
      let first = true;
      while (!lifecycle.signal.aborted) {
        emitStatus(first ? "connecting" : "reconnecting");
        first = false;
        const outcome = await openSocket();
        if (lifecycle.signal.aborted || outcome.kind === "stopped") break;
        if (outcome.kind === "fatal") {
          try { input.onError?.(outcome.error); } catch {}
          emitStatus("error", outcome.error);
          break;
        }
        if (outcome.kind === "failed") {
          try { input.onError?.(outcome.error); } catch {}
          if (!outcome.error.retryable) {
            emitStatus("error", outcome.error);
            break;
          }
          backoff = backoff ? Math.min(backoff * 2, reconnectMax) : reconnectMin;
          await sleep(outcome.error.retryAfterMs ?? backoff, lifecycle.signal);
          continue;
        }
        backoff = outcome.connected ? reconnectMin : backoff ? Math.min(backoff * 2, reconnectMax) : reconnectMin;
        await sleep(backoff, lifecycle.signal);
      }
    };

    void run().catch((error: unknown) => {
      if (lifecycle.signal.aborted) return;
      const failure = unexpectedChannelFailure(error, [input.token]);
      try { input.onError?.(failure); } catch {}
      emitStatus("error", failure);
    }).finally(() => {
      if (lifecycle.signal.aborted) emitStatus("stopped");
      finish();
    });

    return {
      done,
      stop() {
        lifecycle.abort();
      },
    };
  }

  return {
    platform: "discord",
    maxMessageLength: DISCORD_MAX_MESSAGE_LENGTH,
    identify,
    send,
    listen,
  };
}
