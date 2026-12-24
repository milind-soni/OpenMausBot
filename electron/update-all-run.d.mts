import type { ServerUpdateStatus } from "../shared/server-update";

export declare const UPDATE_ALL: Readonly<{ pollMs: number; timeoutMs: number; giveUpMs: number; waitMs: number }>;

/** Why a saved server is left out of Update all. */
export type ServerSkipWhy = "unreachable" | "signed-out" | "up-to-date" | "admin-only" | "by-hand" | "held" | "updating" | "too-soon";
/** Why a server is left out, or why its update (or this app's) failed. */
export type UpdateAllWhy =
  | ServerSkipWhy
  /** The run ended badly as the server reports it: `status.run` says how (rolled back, not changed, not started). */
  | "run"
  /** It finished on another version than the `latest` it named. */
  | "mismatch"
  /** It stayed unreachable past the server's own cut-off for a run. */
  | "not-back"
  /** This app's download, or its install, did not finish. */
  | "download" | "install"
  /** A machine's engine update failed: `engine` names it, with its `reason`. */
  | "engine"
  /** It was not restarted: it could not confirm that no chat was answering there, or one still was after the wait. */
  | "chats"
  /** Not restarted: the server cannot hold new chats while it restarts (older than the hold). Retrying it goes ahead. */
  | "no-hold"
  /** It was not restarted: its coding engines did not finish updating. */
  | "engines"
  | "failed";

export interface ServerSurvey {
  reach: "ok" | "unreachable" | "signed-out" | "insecure";
  check?: { current: string; latest?: string; available: boolean; command?: string; install?: string } | null;
  status?: ServerUpdateStatus | null;
  adminOnly?: boolean;
  engines?: EnginesAnswer | null;
}

/** One engine on a machine, as its server reports it (server/engine-updates.ts). */
export interface EngineRow {
  driverKind: string;
  name: string;
  current: string;
  latest: string | null;
  state: "current" | "behind" | "updating" | "updated" | "waiting" | "failed";
  reason?: string;
}

export interface EnginesAnswer { running: boolean; activeTurns: number; engines: EngineRow[] }

/** An engine Update all moves from `current` to `latest`. */
export interface EnginePlan { driverKind: string; name: string; current: string; latest: string }

export type ServerPlan =
  | { updates: true; current: string; latest: string; activeTurns: number }
  | { updates: false; why: ServerSkipWhy; current?: string; latest?: string; command?: string };

export interface AppPlan { version: string | null; handoff: boolean }

export interface UpdateAllFailure { why: UpdateAllWhy; version?: string | null; command?: string; status?: ServerUpdateStatus; engine?: string; reason?: string }

export interface UpdateAllRow {
  phase: "waiting" | "updating" | "restarting" | "done" | "handed-off" | "failed" | "turns" | "engines-waiting";
  /** Chats still answering: this app waits for them (`turns`), a machine's engine update waits for them (`engines-waiting`). */
  turns?: number;
  /** When this phase began (ms). */
  since: number;
  latest?: string;
  /** The version read back from the machine once it is done. */
  version?: string;
  failure?: UpdateAllFailure;
}

/** Rows by saved server id, `app` for this app, and `engines:<id>` for a machine's engines ("here" for this computer). */
export interface UpdateAllView { running: boolean; rows: Record<string, UpdateAllRow> }

/** What Devices learns before Update all: each saved server's plan and this app's. */
export interface UpdateAllSurvey { servers: Array<{ id: string; plan: ServerPlan; engines?: EnginePlan[] }>; here?: EnginePlan[]; app: AppPlan | null; view: UpdateAllView }

export declare function surveyServer(origin: string, fetchImpl: typeof fetch, options?: { fresh?: boolean; timeoutMs?: number }): Promise<ServerSurvey>;
export declare function serverPlan(survey: ServerSurvey, now?: number): ServerPlan;
export declare function enginesPlan(answer: EnginesAnswer | null | undefined): EnginePlan[];
export declare function surveyEngines(origin: string, fetchImpl: typeof fetch, options?: { fresh?: boolean; timeoutMs?: number }): Promise<EnginesAnswer | null>;
export declare function appPlan(state: { status: string; version?: string; installMode?: string } | null | undefined): AppPlan | null;
