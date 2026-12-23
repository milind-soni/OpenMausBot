/**
 * Durable payload carried by a model confirmation card (propose_model).
 * "before" is the exact selection the user was shown; a confirmation fails
 * closed if the target's model moved since. With a target thread, "before" is
 * the thread's effective selection and only that thread changes.
 */
import type { ModelSelection } from "./wire.ts";

export interface ModelRequestCardData {
  version: 1;
  requestId: string;
  /** The proposing conversation; authority is fixed here. */
  botId: string;
  threadId: string;
  /** Whose model changes: the proposer, or a section peer named by a Chief. */
  targetBotId: string;
  targetName: string;
  /** One thread of the target bot whose own model changes instead of its default, and its name as shown on the card. */
  targetThreadId?: string;
  targetThreadName?: string;
  /** Restrict confirmation and undo to owner-only targets for requests from a lent computer. */
  ownerOnlyTarget?: boolean;
  /** With a target thread: whether it had its own model pinned, rather than following the bot's default. */
  beforePinned?: boolean;
  createdAt: number;
  reason: string;
  selection: ModelSelection;
  before: ModelSelection;
  appliedAt?: number;
}
