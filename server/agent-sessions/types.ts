/** The terminal agents whose sessions the app can import. */
export const AGENT_SESSION_AGENTS = [
  "claude",
  "codex",
  "pi",
  "antigravity",
  "muse",
  "deepseek",
  "grok",
  "hermes",
  "opencode",
  "opencode2",
  "openclaw",
] as const;
export type BuiltInAgentSessionAgent = (typeof AGENT_SESSION_AGENTS)[number];
export type AgentSessionAgent = BuiltInAgentSessionAgent | (string & {});

/** UUID pattern shared by Claude Code, Codex, Antigravity, and other UUID-keyed session stores. */
export const AGENT_SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Safe path-segment session ID for non-UUID agents (e.g. OpenCode `ses_...`, DeepSeek `session-...`, Muse, Grok). */
export const AGENT_SESSION_SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const AGENT_SESSION_LIST_LIMIT = 250;
/** Larger transcripts are refused rather than read into memory beside the app's own work. */
export const AGENT_SESSION_MAX_BYTES = 64 * 1024 * 1024;
export const AGENT_SESSION_MAX_MESSAGES = 1000;
export const AGENT_SESSION_MAX_TEXT_BYTES = 4 * 1024 * 1024;

export type AgentSessionNonNativeReason = "cross-agent" | "managed" | "custom-endpoint";

export interface AgentSessionDescriptor {
  id: AgentSessionAgent;
  label: string;
}

export interface AgentSessionSummary {
  agent: AgentSessionAgent;
  id: string;
  title: string;
  preview: string;
  previewRole: "user" | "bot" | null;
  model: string | null;
  cwd: string | null;
  folderName: string;
  folderMissing: boolean;
  projectKey: string;
  projectSessions: number;
  updatedAt: number;
  createdAt: number;
  messageCount?: number;
  snippet?: string;
}

export interface AgentSessionSummaryDraft {
  id: string;
  title: string;
  preview: string;
  previewRole: "user" | "bot" | null;
  model: string | null;
  cwd: string | null;
  folderName: string;
  projectKey: string;
  updatedAt: number;
  createdAt: number;
  messageCount?: number;
  searchableExtras?: readonly string[];
}

export interface AgentSessionTool {
  name: string;
  input?: string;
  summary?: string;
  output?: string;
  ok?: boolean;
}

export interface AgentSessionMessage {
  role: "user" | "bot";
  kind: "text" | "activity" | "compaction";
  text?: string;
  tool?: AgentSessionTool;
  importedCompaction?: true;
  at: number;
}

export interface AgentSessionTranscript {
  agent: AgentSessionAgent;
  id: string;
  title: string;
  cwd: string;
  model: string | null;
  createdAt: number;
  messages: AgentSessionMessage[];
  truncated: boolean;
}

export type AgentSessionRefusalReason = "invalid" | "taken" | "not-found" | "unreadable" | "oversized" | "empty" | "no-cwd";

export type AgentSessionRead =
  | { ok: true; session: AgentSessionTranscript }
  | { ok: false; reason: AgentSessionRefusalReason; error: string };

export interface AgentSessionList {
  sessions: AgentSessionSummary[];
  more: boolean;
  nextCursor: string | null;
  total: number;
}

export interface AgentSessionCursor {
  at: number;
  id: string;
  agent?: AgentSessionAgent;
}

export type AgentSessionSort = "updated" | "created";

export interface AgentSessionListOptions {
  taken?: ReadonlySet<string>;
  limit?: number;
  cursor?: AgentSessionCursor;
  query?: string;
  sort?: AgentSessionSort;
}

/** Encodes a keyset cursor; single-agent UUIDs keep the plain `<at>:<id>` wire form while others use `c:<base64url>`. */
export function formatAgentSessionCursor(cursor: AgentSessionCursor): string {
  if (!cursor.agent && AGENT_SESSION_UUID.test(cursor.id)) return `${cursor.at}:${cursor.id}`;
  const payload = cursor.agent ? { at: cursor.at, id: cursor.id, agent: cursor.agent } : { at: cursor.at, id: cursor.id };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `c:${encoded}`;
}

export function parseAgentSessionCursor(value: string): AgentSessionCursor | null {
  if (value.startsWith("c:")) {
    try {
      const parsed = JSON.parse(Buffer.from(value.slice(2), "base64url").toString("utf8")) as { at?: unknown; id?: unknown; agent?: unknown };
      if (typeof parsed.at === "number" && Number.isFinite(parsed.at) && typeof parsed.id === "string" && parsed.id.trim()) {
        const agent = typeof parsed.agent === "string" && parsed.agent.trim() ? parsed.agent : undefined;
        return agent ? { at: parsed.at, id: parsed.id, agent } : { at: parsed.at, id: parsed.id };
      }
    } catch {
      return null;
    }
    return null;
  }
  const match = /^(\d+(?:\.\d+)?):([0-9a-f-]{36})$/i.exec(value);
  if (!match || !Number.isFinite(Number(match[1])) || !AGENT_SESSION_UUID.test(match[2]!)) return null;
  return { at: Number(match[1]), id: match[2]!.toLowerCase() };
}
