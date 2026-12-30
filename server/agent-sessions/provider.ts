import type { InstanceConfig } from "../contracts.ts";
import type {
  AgentSessionAgent,
  AgentSessionNonNativeReason,
  AgentSessionRead,
  AgentSessionSummaryDraft,
  AgentSessionTranscript,
} from "./types.ts";

/** One discovered session handle for listing, counting, indexing, and reading. */
export interface DiscoveredSession<TLocator = unknown> {
  id: string;
  updatedAt: number;
  size: number;
  /** Change stamp of external sidecar files (e.g. session_index.jsonl or custom-title.json). */
  sidecarStamp: string;
  locator: TLocator;
}

/** Where a terminal agent keeps its sessions, and whether the target bot can resume them natively. */
export interface AgentSessionSource {
  agent: AgentSessionAgent;
  home: string;
  /** The bot's engine instance, set only when it can resume this agent's session natively. */
  instanceId?: string;
  /** Target home for native resume when different from `home` (e.g. isolated Codex homes). */
  targetHome?: string;
  /** Shared login home to link into `targetHome` before copying native sessions (e.g. own-login Codex). */
  linkFromHome?: string;
  /** OpenMausBot data directory, set when native resume stages files inside per-app provider storage (e.g. Pi, Antigravity). */
  dataDir?: string;
  /** Native resume for this bot; false imports the transcript and starts a new engine session on the next turn. */
  native: boolean;
  /** Explains why `native` is false so the UI shows accurate guidance. */
  nonNativeReason?: AgentSessionNonNativeReason;
}

export interface SourceResolveContext {
  entry: InstanceConfig;
  instanceId: string;
  dataDir: string;
  env: NodeJS.ProcessEnv;
  isNative: boolean;
}

export interface NativeResumeContext {
  botId: string;
  threadId: string;
}

export type NativeResumePreparation =
  | { ok: true; resumeCursor: unknown }
  | { ok: false; warning: string };

/**
 * Strategy + Adapter contract for one local terminal agent.
 * Adding a new importable agent requires implementing this interface and registering it once.
 */
export interface AgentSessionProvider<TLocator = unknown> {
  readonly id: AgentSessionAgent;
  readonly displayName: string;
  readonly nativeDriverKinds: readonly string[];
  /** Upper bound on raw on-disk bytes indexed by full-text search; larger sessions stay listed and importable. */
  readonly maxSearchIndexBytes?: number;
  /** True when cold summary reads benefit from spawning worker threads immediately (e.g. zstd archives). */
  readonly preferWorkerSummaries?: boolean;
  isValidSessionId(id: string): boolean;
  normalizeSessionId(id: string): string;
  /** Default local session root for background indexing when no bot instance overrides it. */
  defaultHome?(env: NodeJS.ProcessEnv): string | null;
  resolveSource(ctx: SourceResolveContext): AgentSessionSource | { refusal: string };
  discover(home: string): Promise<readonly DiscoveredSession<TLocator>[]>;
  readSummary(home: string, entry: DiscoveredSession<TLocator>): Promise<AgentSessionSummaryDraft | null>;
  readTranscript(
    home: string,
    id: string,
    options?: {
      taken?: ReadonlySet<string>;
      entry?: DiscoveredSession<TLocator>;
      /** Skips tool-activity formatting when the caller only needs text messages (e.g. search indexing, counts). */
      textOnly?: boolean;
    },
  ): Promise<AgentSessionRead>;
  /** Filters sessions (such as one-shot helper runs) out of full-text search. */
  isIndexable?(entry: DiscoveredSession<TLocator>, transcript: AgentSessionTranscript): boolean;
  /** Computes the stable project grouping key so cached search rows and listed rows group identically. */
  projectKey?(home: string, entry: DiscoveredSession<TLocator>, cwd: string | null): string;
  /** Hook run before recording a native import cursor (e.g. copying Codex rollouts or Pi/Antigravity files into isolated storage). */
  prepareNativeResume?(
    source: AgentSessionSource,
    transcript: AgentSessionTranscript,
    context?: NativeResumeContext,
  ): Promise<NativeResumePreparation>;
}
