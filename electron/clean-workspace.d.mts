export function cleanWorkspaceDir(dataDir: string): string;
/** The folder beside the data folder that holds one folder per profile, each named by its id. */
export function profilesDir(dataDir: string): string;
export function profileDir(dataDir: string, id: string): string;
export declare const DEFAULT_PROFILE: "default";
export declare const PROFILE_ID: RegExp;
export declare const HOLD_WAIT_MS: number;
export declare const BUSY_WAITS_MS: readonly number[];
export function cleanWorkspaceConfig(language?: string | null, now?: Date): { language?: string; onboarding: { completedAt: string; version: number; hintsSeen: string[] } };
export interface CleanWorkspace {
  active(): boolean;
  stranded(): boolean;
  profile(): string | null;
  ownCopy(): boolean;
  marker(): { frozen: boolean; cloud?: string; place?: string };
  enter(): Promise<boolean>;
  open(id?: string, options?: { background?: boolean }): Promise<boolean>;
  leave(options?: { background?: boolean }): Promise<boolean>;
  settled(): Promise<unknown>;
  holding<T>(work: () => Promise<T>): Promise<T>;
  unheld(limitMs?: number): Promise<boolean>;
  realCopy(request: (route: string, init?: RequestInit) => Promise<Response>): (route: string, init?: RequestInit) => Promise<Response>;
}
export function createCleanWorkspace(deps: {
  dataDir(): string;
  running(): string | null;
  swap(dir: string, how?: { background: true }): Promise<{ ok: boolean }>;
  allowed?(): boolean;
  t?(key: string, params?: Record<string, string | number>): string;
  changed?(): void;
  log?(line: string): void;
  sleep?(ms: number): Promise<void>;
  turn?(): unknown;
}): CleanWorkspace;
