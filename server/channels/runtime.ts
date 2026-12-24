import type {
  ChannelAdapter,
  ChannelAllowlist,
  ChannelConnectionState,
  ChannelConversation,
  ChannelFailure,
  ChannelIdentity,
  ChannelInboundMessage,
  ChannelListener,
  ChannelPlatform,
  ChannelSendInput,
} from "./adapter.ts";
import { createDiscordAdapter } from "./discord.ts";
import { passesMentionGate } from "./policy.ts";
import type { ChannelAccountView, ChannelPolicyPatch, ChannelStore } from "./store.ts";
import { channelFailure, channelSendId, conversationKey, dedupKeys, splitMessage, unexpectedChannelFailure } from "./util.ts";

export interface ChannelThreadCreateInput {
  botId: string;
  platform: ChannelPlatform;
  conversation: ChannelConversation;
  message: ChannelInboundMessage;
  suggestedTitle: string;
}

export interface ChannelDelivery {
  botId: string;
  platform: ChannelPlatform;
  threadId: string;
  /** Deterministic id for this platform message, so a retried delivery cannot start a second turn. */
  sendId: string;
  text: string;
  message: ChannelInboundMessage;
  conversation: ChannelConversation;
  sender: ChannelInboundMessage["sender"];
}

export interface ChannelThreadHooks {
  /** Defaults to true when omitted. Return false to replace a conversation's stored thread. */
  threadExists?(botId: string, threadId: string): boolean | Promise<boolean>;
  createThread(input: ChannelThreadCreateInput): string | null | Promise<string | null>;
  /** Delivers the person's message into the resolved thread (starts, steers or queues a turn). */
  deliver(input: ChannelDelivery): Promise<void>;
}

export interface ChannelRuntimeDeps {
  store: ChannelStore;
  hooks: ChannelThreadHooks;
  adapters?: Partial<Record<ChannelPlatform, ChannelAdapter>>;
  now?: () => number;
  log?: (line: string) => void;
}

export interface ChannelRuntimeView extends ChannelAccountView {
  connection: ChannelConnectionState;
}

export type ChannelConnectResult =
  | { ok: true; view: ChannelRuntimeView }
  | { ok: false; error: ChannelFailure; view: ChannelRuntimeView };

export type ChannelSendBatchResult =
  | { ok: true; messageIds: string[]; parts: number; accepted: number }
  | { ok: false; error: ChannelFailure; messageIds: string[]; parts: number; accepted: number };

export interface ChannelSendOptions {
  topicId?: string;
  replyToMessageId?: string;
  signal?: AbortSignal;
}

interface ActiveConnection {
  key: string;
  botId: string;
  platform: ChannelPlatform;
  token: string;
  controller: AbortController;
  listener?: ChannelListener;
}

function suggestedThreadTitle(conversation: ChannelConversation): string {
  const base = "Discord";
  if (conversation.kind === "direct") return base;
  const label = (conversation.title ?? conversation.id).replace(/\s+/gu, " ").trim().slice(0, 60);
  return label ? `${base} · ${label}` : base;
}

function channelKey(platform: ChannelPlatform, botId: string): string {
  return `${platform}:${botId}`;
}

export function createChannelRuntime(deps: ChannelRuntimeDeps) {
  const adapters: Record<ChannelPlatform, ChannelAdapter> = {
    discord: deps.adapters?.discord ?? createDiscordAdapter(),
  };
  const active = new Map<string, ActiveConnection>();
  const states = new Map<string, ChannelConnectionState>();
  const stopping = new Set<Promise<void>>();
  const lanes = new Map<string, Promise<unknown>>();
  const generations = new Map<string, { attempt: number; cause: "connect" | "disconnect" }>();
  const now = deps.now ?? Date.now;
  let running = true;
  let paused = false;

  const log = (line: string) => deps.log?.(deps.store.scrub(line));

  function adapterOf(platform: ChannelPlatform): ChannelAdapter {
    const adapter = adapters[platform];
    if (!adapter) throw new Error("unsupported channel platform");
    return adapter;
  }

  /** Every account mutation takes the next attempt number, so a late continuation can tell what replaced it. */
  function bump(key: string, cause: "connect" | "disconnect"): number {
    const attempt = (generations.get(key)?.attempt ?? 0) + 1;
    generations.set(key, { attempt, cause });
    return attempt;
  }

  /** What ended an attempt that no longer owns the account: another connect, or a disconnect. */
  function replaced(key: string, attempt: number): ChannelFailure | null {
    const current = generations.get(key);
    if (current?.attempt === attempt) return null;
    return channelFailure(current?.cause === "connect"
      ? "Another connection attempt replaced this one."
      : "This account was disconnected while it was being connected.", { retryable: false });
  }

  function owns(key: string, attempt: number): boolean {
    return generations.get(key)?.attempt === attempt;
  }

  function safeFailure(error: ChannelFailure, token = ""): ChannelFailure {
    return channelFailure(error.message, {
      ...(error.code === undefined ? {} : { code: error.code }),
      retryable: error.retryable,
      ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
      secrets: token ? [token] : [],
    });
  }

  function noteFailure(botId: string, platform: ChannelPlatform, error: ChannelFailure, token = ""): ChannelFailure {
    const clean = safeFailure(error, token || deps.store.token(botId, platform));
    deps.store.recordError(botId, platform, clean.message, now());
    log(`${platform} ${botId}: ${clean.message}`);
    return clean;
  }

  function view(botId: string, platform: ChannelPlatform): ChannelRuntimeView {
    const base = deps.store.view(botId, platform);
    const connection = states.get(channelKey(platform, botId)) ?? (base.connected ? (running && !paused ? "connecting" : "stopped") : "stopped");
    return { ...base, connection };
  }

  async function stopConnection(key: string, terminal: ChannelConnectionState = "stopped"): Promise<void> {
    const connection = active.get(key);
    if (!connection) {
      if (states.get(key) !== "error") states.set(key, terminal);
      return;
    }
    active.delete(key);
    const settled = stopListener(connection);
    if (states.get(key) !== "error") states.set(key, terminal);
    await settled;
  }

  /** Every stop stays tracked until its listener has fully stopped, so a pause or a shutdown also waits for a
   * connection that another call already took out of `active`. */
  function stopListener(connection: ActiveConnection): Promise<void> {
    connection.controller.abort();
    connection.listener?.stop();
    const settled = connection.listener?.done.catch(() => {}) ?? Promise.resolve();
    stopping.add(settled);
    void settled.then(() => stopping.delete(settled));
    return settled;
  }

  async function drainStopping(): Promise<void> {
    while (stopping.size) await Promise.all(stopping);
  }

  function startConnection(botId: string, platform: ChannelPlatform, token: string, cursor: unknown, identity: ChannelIdentity): void {
    const key = channelKey(platform, botId);
    const existing = active.get(key);
    if (existing) {
      void stopListener(existing);
      active.delete(key);
    }
    const controller = new AbortController();
    const connection: ActiveConnection = { key, botId, platform, token, controller };
    active.set(key, connection);
    states.set(key, "connecting");
    const adapter = adapterOf(platform);
    let listener: ChannelListener;
    try {
      listener = adapter.listen({
        botId,
        token,
        identity,
        cursor,
        signal: controller.signal,
        onMessage: (message) => receive(connection, message),
        onCursor: (next) => {
          if (active.get(key) === connection) deps.store.setCursor(botId, platform, next);
        },
        onStatus: (status) => {
          if (active.get(key) !== connection) return;
          states.set(key, status.state);
          if (status.state === "connected") deps.store.clearError(botId, platform);
        },
        onError: (error) => {
          if (active.get(key) === connection) noteFailure(botId, platform, error, token);
        },
      });
    } catch (error) {
      active.delete(key);
      states.set(key, "error");
      noteFailure(botId, platform, unexpectedChannelFailure(error, [token]), token);
      return;
    }
    connection.listener = listener;
    void listener.done.then(() => {
      if (active.get(key) === connection) {
        active.delete(key);
        if (!controller.signal.aborted && states.get(key) !== "error") states.set(key, "stopped");
      }
    });
  }

  function startStoredListener(botId: string, platform: ChannelPlatform): void {
    if (active.has(channelKey(platform, botId))) return;
    const account = deps.store.get(botId, platform);
    if (!account?.token || !account.identity) return;
    startConnection(botId, platform, account.token, account.cursor, account.identity);
  }

  function startAll(): void {
    for (const { botId, platform } of deps.store.listConnected()) startStoredListener(botId, platform);
  }

  async function threadFor(botId: string, platform: ChannelPlatform, conversation: ChannelConversation, message: ChannelInboundMessage, owned: () => boolean): Promise<string | null> {
    const key = conversationKey(conversation.id, conversation.topicId);
    const account = deps.store.get(botId, platform);
    const existing = account?.conversations[key]?.threadId;
    if (existing) {
      let alive = true;
      if (deps.hooks.threadExists) {
        try {
          alive = await deps.hooks.threadExists(botId, existing);
        } catch (error) {
          if (owned()) noteFailure(botId, platform, unexpectedChannelFailure(error, [account?.token ?? ""]));
          throw error;
        }
      }
      if (!owned()) return null;
      if (alive) return existing;
    }
    let created: string | null;
    try {
      created = await deps.hooks.createThread({ botId, platform, conversation, message, suggestedTitle: suggestedThreadTitle(conversation) });
    } catch (error) {
      if (owned()) noteFailure(botId, platform, unexpectedChannelFailure(error, [account?.token ?? ""]));
      throw error;
    }
    if (!owned()) return null;
    if (!created) return null;
    deps.store.setConversation(botId, platform, key, {
      conversationId: conversation.id,
      ...(conversation.topicId ? { topicId: conversation.topicId } : {}),
      ...(conversation.title ? { title: conversation.title } : {}),
      threadId: created,
    });
    return created;
  }

  async function receive(connection: ActiveConnection, message: ChannelInboundMessage): Promise<void> {
    const { botId, platform, token, key: connectionKey } = connection;
    const owned = () => active.get(connectionKey) === connection && deps.store.get(botId, platform)?.token === token;
    if (!owned()) return;
    const account = deps.store.get(botId, platform);
    if (!account?.token || account.token !== token) return;
    const keys = dedupKeys(message);
    if (deps.store.hasSeen(botId, platform, keys)) return;
    if (!passesMentionGate(account, message)) {
      deps.store.remember(botId, platform, keys);
      return;
    }
    const text = message.text.trim();
    if (!text) {
      deps.store.remember(botId, platform, keys);
      return;
    }

    const threadId = await threadFor(botId, platform, message.conversation, message, owned);
    if (!owned()) return;
    if (!threadId) {
      deps.store.recordError(botId, platform, "Could not create a conversation thread for this message.", now());
      deps.store.remember(botId, platform, keys);
      return;
    }
    const conversation = conversationKey(message.conversation.id, message.conversation.topicId);
    const delivery: ChannelDelivery = {
      botId,
      platform,
      threadId,
      sendId: channelSendId(platform, botId, conversation, message.messageId),
      text,
      message,
      conversation: message.conversation,
      sender: message.sender,
    };
    try {
      await deps.hooks.deliver(delivery);
    } catch (error) {
      if (!owned()) return;
      const failure = noteFailure(botId, platform, unexpectedChannelFailure(error, [token]), token);
      throw new Error(failure.message);
    }
    if (!owned()) return;
    deps.store.remember(botId, platform, keys, {
      key: conversation,
      patch: {
        conversationId: message.conversation.id,
        ...(message.conversation.topicId ? { topicId: message.conversation.topicId } : {}),
        ...(message.conversation.title ? { title: message.conversation.title } : {}),
        threadId,
        lastInboundMessageId: message.messageId,
        lastInboundAt: message.timestamp ?? now(),
      },
    });
    deps.store.clearError(botId, platform);
  }

  function inLane<T>(lane: string, work: () => Promise<T>): Promise<T> {
    const previous = lanes.get(lane) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(work);
    lanes.set(lane, current);
    const clear = () => {
      if (lanes.get(lane) === current) lanes.delete(lane);
    };
    void current.then(clear, clear);
    return current;
  }

  async function send(botId: string, platform: ChannelPlatform, conversationId: string, text: string, options: ChannelSendOptions = {}): Promise<ChannelSendBatchResult> {
    const adapter = adapterOf(platform);
    const token = deps.store.token(botId, platform);
    const parts = splitMessage(text, adapter.maxMessageLength);
    if (!token) return { ok: false, error: channelFailure(`This bot has no connected ${platform} account.`, { retryable: false }), messageIds: [], parts: 0, accepted: 0 };
    if (!parts.length) return { ok: true, messageIds: [], parts: 0, accepted: 0 };
    const key = channelKey(platform, botId);
    const attempt = generations.get(key)?.attempt ?? 0;
    // A batch belongs to the account it started under: a disconnect or a replaced token stops the parts still waiting.
    const accountReplaced = () => (generations.get(key)?.attempt ?? 0) !== attempt || deps.store.token(botId, platform) !== token;
    const lane = `${platform}:${botId}:${conversationId}:${options.topicId ?? ""}`;
    return inLane(lane, async () => {
      const messageIds: string[] = [];
      let accepted = 0;
      for (const [index, part] of parts.entries()) {
        if (accountReplaced()) {
          return { ok: false, error: channelFailure("This account was disconnected while the reply was being sent.", { retryable: false }), messageIds, parts: parts.length, accepted };
        }
        let result;
        try {
          const input: ChannelSendInput = {
            token,
            conversationId,
            text: part,
            ...(options.topicId ? { topicId: options.topicId } : {}),
            ...(index === 0 && options.replyToMessageId ? { replyToMessageId: options.replyToMessageId } : {}),
            ...(options.signal ? { signal: options.signal } : {}),
          };
          result = await adapter.send(input);
        } catch (error) {
          result = { ok: false as const, error: unexpectedChannelFailure(error, [token]) };
        }
        if (!result.ok) {
          const failure = noteFailure(botId, platform, result.error, token);
          return { ok: false, error: failure, messageIds, parts: parts.length, accepted };
        }
        accepted += 1;
        if (result.value.messageId) messageIds.push(result.value.messageId);
      }
      const last = messageIds.at(-1);
      if (last && !accountReplaced()) {
        deps.store.setConversation(botId, platform, conversationKey(conversationId, options.topicId), {
          conversationId,
          ...(options.topicId ? { topicId: options.topicId } : {}),
          lastSentMessageId: last,
        });
      }
      return { ok: true, messageIds, parts: parts.length, accepted };
    });
  }

  async function reply(botId: string, threadId: string, text: string, options: Omit<ChannelSendOptions, "topicId"> = {}): Promise<ChannelSendBatchResult> {
    const found = deps.store.conversationForThread(botId, threadId);
    if (!found) {
      return { ok: false, error: channelFailure("No chat conversation is linked to this thread.", { retryable: false }), messageIds: [], parts: 0, accepted: 0 };
    }
    return send(botId, found.platform, found.conversation.conversationId, text, {
      ...options,
      ...(found.conversation.topicId ? { topicId: found.conversation.topicId } : {}),
    });
  }

  return {
    adapters,

    async connect(botId: string, platform: ChannelPlatform, token: string): Promise<ChannelConnectResult> {
      const adapter = adapterOf(platform);
      const trimmed = token.trim();
      const key = channelKey(platform, botId);
      const attempt = bump(key, "connect");
      let identified;
      try {
        identified = await adapter.identify(trimmed);
      } catch (error) {
        const failure = safeFailure(unexpectedChannelFailure(error, [trimmed]), trimmed);
        return { ok: false, error: failure, view: view(botId, platform) };
      }
      const superseded = replaced(key, attempt);
      if (superseded) return { ok: false, error: superseded, view: view(botId, platform) };
      if (!identified.ok) {
        return { ok: false, error: safeFailure(identified.error, trimmed), view: view(botId, platform) };
      }
      const existing = active.get(key);
      if (existing) await stopConnection(existing.key);
      const stale = replaced(key, attempt);
      if (stale) return { ok: false, error: stale, view: view(botId, platform) };
      deps.store.setCredentials(botId, platform, { token: trimmed, identity: identified.value });
      if (running && !paused) startStoredListener(botId, platform);
      return { ok: true, view: view(botId, platform) };
    },

    async disconnect(botId: string, platform: ChannelPlatform): Promise<ChannelRuntimeView> {
      adapterOf(platform);
      const key = channelKey(platform, botId);
      const attempt = bump(key, "disconnect");
      await stopConnection(key);
      if (!owns(key, attempt)) return view(botId, platform);
      deps.store.remove(botId, platform);
      states.delete(key);
      return view(botId, platform);
    },

    async forgetBot(botId: string): Promise<void> {
      for (const platform of ["discord"] as const) {
        const key = channelKey(platform, botId);
        const attempt = bump(key, "disconnect");
        await stopConnection(key);
        if (!owns(key, attempt)) continue;
        states.delete(key);
        deps.store.remove(botId, platform);
      }
    },

    configure(botId: string, platform: ChannelPlatform, patch: ChannelPolicyPatch): ChannelRuntimeView {
      adapterOf(platform);
      deps.store.configure(botId, platform, patch);
      return view(botId, platform);
    },

    allowlist(botId: string, platform: ChannelPlatform): ChannelAllowlist {
      return view(botId, platform).allowlist;
    },

    view,
    accounts: (botId: string): ChannelRuntimeView[] => [view(botId, "discord")],

    start(): void {
      running = true;
      if (!paused) startAll();
    },

    async stop(): Promise<void> {
      running = false;
      await Promise.all([...active.keys()].map((key) => stopConnection(key, "stopped")));
      await drainStopping();
    },

    async pause(): Promise<void> {
      paused = true;
      await Promise.all([...active.keys()].map((key) => stopConnection(key, "stopped")));
      await drainStopping();
    },

    resume(): void {
      paused = false;
      if (running) startAll();
    },

    /** The backup pause is over; a move freeze still decides when the listeners may start. */
    clearPause(): void {
      paused = false;
    },

    send,
    reply,
  };
}

export type ChannelRuntime = ReturnType<typeof createChannelRuntime>;
