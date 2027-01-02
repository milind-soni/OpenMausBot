export type ChannelPlatform = "discord";

export type ChannelConversationKind = "direct" | "group" | "channel" | "thread";

export interface ChannelIdentity {
  platform: ChannelPlatform;
  id: string;
  username?: string;
  displayName?: string;
}

export interface ChannelConversation {
  platform: ChannelPlatform;
  /** Discord channel id. */
  id: string;
  kind: ChannelConversationKind;
  /** Discord guild id, when the conversation belongs to one. */
  guildId?: string;
  /** A sub-conversation key inside the channel, when the transport has one. */
  topicId?: string;
  title?: string;
}

export interface ChannelSender {
  id: string;
  name?: string;
  username?: string;
}

export interface ChannelAllowlist {
  /** Discord channel ids allowed to reach the bot. */
  chats: string[];
  /** Optional direct-message sender ids allowed in addition to `chats`. */
  users?: string[];
  /** Optional Discord guild ids; when set, guild messages must also match one of them. */
  guilds?: string[];
}

export interface ChannelInboundMessage {
  platform: ChannelPlatform;
  /** Transport event id: Discord message id. */
  eventId: string;
  /** Transport message id within the conversation. */
  messageId: string;
  conversation: ChannelConversation;
  sender: ChannelSender;
  /** Message text with the bot's own mention removed. */
  text: string;
  /** True when the message mentioned the bot or replied to one of its messages. */
  mentionsBot: boolean;
  replyToMessageId?: string;
  /** Milliseconds since the Unix epoch. */
  timestamp?: number;
}

export interface ChannelFailure {
  message: string;
  /** HTTP status, Gateway close code, or a short adapter-defined code. */
  code?: number | string;
  retryable: boolean;
  retryAfterMs?: number;
}

export interface ChannelSendInput {
  token: string;
  conversationId: string;
  text: string;
  topicId?: string;
  replyToMessageId?: string;
  signal?: AbortSignal;
}

export interface ChannelSendResult {
  messageId?: string;
}

export type ChannelResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ChannelFailure };

export type ChannelConnectionState = "connecting" | "connected" | "reconnecting" | "stopped" | "error";

export interface ChannelStatus {
  state: ChannelConnectionState;
  at: number;
  error?: ChannelFailure;
}

export interface ChannelTiming {
  requestTimeoutMs?: number;
  backoffMinMs?: number;
  backoffMaxMs?: number;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
}

export interface ChannelListenInput {
  botId: string;
  token: string;
  identity: ChannelIdentity;
  /** Transport position from the prior run; adapters ignore values they do not understand. */
  cursor?: unknown;
  signal: AbortSignal;
  /**
   * Handles one inbound message. A rejection means the message was not accepted, so the adapter must not advance its
   * cursor past it.
   */
  onMessage(message: ChannelInboundMessage): Promise<void>;
  /** Persists the transport position after an accepted or deliberately ignored event. */
  onCursor(cursor: unknown): void;
  onStatus?(status: ChannelStatus): void;
  onError?(error: ChannelFailure): void;
}

export interface ChannelListener {
  /** Resolves once the transport loop has fully stopped. */
  readonly done: Promise<void>;
  stop(): void;
}

/**
 * One external chat transport. Adapters translate platform protocols only; credential storage, allowlists, mention
 * gating, deduplication and message-to-thread routing live in the channel runtime.
 */
export interface ChannelAdapter {
  readonly platform: ChannelPlatform;
  readonly maxMessageLength: number;
  identify(token: string, signal?: AbortSignal): Promise<ChannelResult<ChannelIdentity>>;
  send(input: ChannelSendInput): Promise<ChannelResult<ChannelSendResult>>;
  listen(input: ChannelListenInput): ChannelListener;
}
