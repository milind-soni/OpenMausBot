export type SubagentStatus = "running" | "done" | "failed";

export interface SubagentUsage {
  input: number;
  output: number;
  cachedInput?: number;
}

export type SubagentEntry =
  | { kind: "text"; text: string }
  | { kind: "tool"; itemId: string; name?: string; input?: string; output?: string; ok?: boolean };

/** A provider-native child run stored on its parent conversation, never as an OpenMausBot thread. */
export interface SubagentRecord {
  agentId: string;
  parentItemId: string;
  description: string;
  subagentType?: string;
  model?: string;
  prompt?: string;
  status: SubagentStatus;
  startedAt: number;
  completedAt?: number;
  entries: SubagentEntry[];
  /** Number of entries stored on the server when `entries` is omitted from a message page or live frame. */
  entryCount?: number;
  /** Changes even when a tool result replaces an existing entry. */
  entryRevision?: number;
  /** Text streamed while the child runs, cleared when its complete assistant frame lands. */
  liveText?: string;
  omittedEntries?: number;
  usage?: SubagentUsage;
  output?: string;
}
