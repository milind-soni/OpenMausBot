// Observed per-turn evidence, shared by server and companion renderers.
export type HookCoverage = "full" | "preview" | "none";

/** How long a turn's kept files can be put back. */
export const KEPT_FILES_MS = 7 * 24 * 60 * 60_000;

export interface DigestFiles {
  changed: string[];
  added: string[];
  deleted: string[];
  /** How many paths were cut from the lists above to stay within bounds. */
  truncated?: number;
  /** The files as they were before the turn are kept, so they can be put back; false once they were found gone. */
  kept?: boolean;
  /** The kept files were put back, so Undo is offered. */
  putBack?: boolean;
}

export interface DigestTool {
  name: string;
  count: number;
  failed: number;
  /** One redacted one-line sample of the tool's input (the existing chip summary). */
  sample?: string;
}

export interface TurnDigest {
  turnId: string;
  botId: string;
  threadId: string;
  at: number;
  durationMs: number;
  tools: DigestTool[];
  /** Total observed calls, including tool names omitted from the list. */
  toolCalls?: number;
  /** Tools beyond the busiest MAX_TOOLS, dropped from `tools`. */
  toolsDropped?: number;
  files?: DigestFiles;
  memory: Array<{ path: string; kind: "created" | "updated" | "deleted" }>;
  memoryDropped?: number;
  /** First sentence of the terminal assistant text, at most REPLY_CHARS. */
  reply: string;
  /** Why a failed turn ended (the provider's status and message, redacted), at most ERROR_CHARS. */
  error?: string;
  usage?: { input: number; output: number; cachedInput?: number; costUsd?: number | null };
  hookCoverage: HookCoverage;
}
