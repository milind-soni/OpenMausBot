import { createHash } from "node:crypto";
import type { RequestAuth } from "./request-auth.ts";
import type { Message } from "./store.ts";
import { z } from "zod";

const sendIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,80}$/).optional();

export function parseSendId(value: unknown): string | undefined {
  const parsed = sendIdSchema.safeParse(value);
  if (!parsed.success) {
    throw Object.assign(new Error("sendId must be a client-generated id"), { status: 400 });
  }
  return parsed.data;
}

export function taskCreationKey(
  value: unknown, ownerId: string, auth: RequestAuth,
  actorKey: (auth: RequestAuth & { kind: "session" }) => string,
): string | undefined {
  const sendId = parseSendId(value);
  if (!sendId) return undefined;
  const caller = auth.kind === "session" ? ["session", actorKey(auth)] : ["loopback", auth.trust, auth.companionDevice];
  return createHash("sha256").update(JSON.stringify([ownerId, caller, sendId])).digest("base64url");
}

export type AcceptedSendMatch =
  | { kind: "none" }
  | { kind: "match"; message: Message }
  | { kind: "conflict" };

export function matchAcceptedSend(
  message: Message | undefined,
  text: string,
  replyToId?: string,
  channelMode?: "chat" | "goal",
): AcceptedSendMatch {
  if (!message) return { kind: "none" };
  if (
    message.role !== "user" ||
    message.kind !== "text" ||
    message.text !== text ||
    message.replyToId !== replyToId ||
    (message.channelMode ?? "chat") !== (channelMode ?? "chat")
  ) {
    return { kind: "conflict" };
  }
  return { kind: "match", message };
}

export function acceptedSendMatch(
  messages: Message[],
  sendId: string,
  text: string,
  replyToId?: string,
  channelMode?: "chat" | "goal",
): AcceptedSendMatch {
  return matchAcceptedSend(messages.find((candidate) => candidate.sendId === sendId), text, replyToId, channelMode);
}

/** Compares edit parents, normalizing legacy rows without stored `parentId` via `messagesFor` only when needed. */
export function sameEditParent(
  store: { messagesFor(threadId: string): Message[] },
  threadId: string,
  source: Message,
  accepted: Message,
): boolean {
  if (source.parentId !== undefined && accepted.parentId !== undefined) {
    return (accepted.parentId ?? null) === (source.parentId ?? null);
  }
  const normalized = store.messagesFor(threadId);
  const normSource = normalized.find((msg) => msg.id === source.id) ?? source;
  const normAccepted = normalized.find((msg) => msg.id === accepted.id) ?? accepted;
  return (normAccepted.parentId ?? null) === (normSource.parentId ?? null);
}

/** The sequencer key of a send to one bot's thread (acceptDirectSend). */
export const directSendKey = (botId: string, threadId: string, sendId: string): string => `bot:${botId}:${threadId}:${sendId}`;

export class SendSequencer {
  private readonly inFlight = new Map<string, { fingerprint: string; result: Promise<unknown> }>();

  /** A send with this key is being accepted now: a caller that arrives now shares its receipt and adds no line of its own. */
  pending(key: string): boolean {
    return this.inFlight.has(key);
  }

  async run<T>(
    key: string | undefined,
    fingerprint: string,
    work: () => Promise<T>,
  ): Promise<T> {
    if (!key) return work();
    const existing = this.inFlight.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw Object.assign(new Error("sendId already belongs to another message"), { status: 409 });
      }
      // SAFETY: one key is one endpoint receipt, so every coalesced caller shares the owner's result type.
      return existing.result as Promise<T>;
    }
    const current = work();
    const entry = { fingerprint, result: current };
    this.inFlight.set(key, entry);
    const clear = () => {
      if (this.inFlight.get(key) === entry) this.inFlight.delete(key);
    };
    void current.then(clear, clear);
    return current;
  }
}

export function sendFingerprint(text: string, replyToId?: string, channelMode?: "chat" | "goal"): string {
  return JSON.stringify([text, replyToId ?? null, channelMode ?? null]);
}

/** A Stop's `stopId`: the same client-generated form as a `sendId`. Null when one is sent but malformed. */
export function parseStopId(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  const parsed = sendIdSchema.safeParse(value);
  return parsed.success && parsed.data !== undefined ? parsed.data : null;
}

/** One answer per Stop. A phone resends a POST when its pooled connection dies, so a Stop it resends must not stop the
 * turn that started after the first one did: every resend of a key within `keepMs` gets the first one's answer. An
 * attempt that throws keeps no answer, so its resend runs again. */
export class StopReceipts<T> {
  private readonly receipts = new Map<string, { at: number; answer: Promise<T> }>();
  private readonly keepMs: number;
  private readonly max: number;
  private readonly now: () => number;

  constructor(options: { keepMs?: number; max?: number; now?: () => number } = {}) {
    this.keepMs = options.keepMs ?? 10 * 60_000;
    this.max = options.max ?? 1_000;
    this.now = options.now ?? Date.now;
  }

  run(key: string | undefined, stop: () => Promise<T>): Promise<T> {
    if (!key) return stop();
    const now = this.now();
    for (const [old, receipt] of this.receipts) {
      if (now - receipt.at < this.keepMs) break;
      this.receipts.delete(old);
    }
    const kept = this.receipts.get(key);
    if (kept) return kept.answer;
    const entry = { at: now, answer: stop() };
    this.receipts.set(key, entry);
    if (this.receipts.size > this.max) this.receipts.delete(this.receipts.keys().next().value!);
    entry.answer.catch(() => {
      if (this.receipts.get(key) === entry) this.receipts.delete(key);
    });
    return entry.answer;
  }
}
