import type { Action, Bot, Group, Message } from "@/state/store";

export interface ComposerProps {
  inPanel?: boolean;
  bot?: Bot;
  group?: Group;
  members?: Bot[];
  onEditLast?: () => void; welcome?: boolean; /** Writes under one message of a group, beside the group's own chat. */ replies?: boolean;
  replyTo?: Message | null;
  onClearReply?: () => void;
  onConsumeReply?: () => void;
  inPanel?: boolean;
  onRestoreReply?: (message: Message, threadId: string) => void;
  /** Takes a room's send instead of the store: the room feed starts a new thread with it. */
  onSendGroup?: (action: Extract<Action, { type: "sendGroup" }>) => void;
}
