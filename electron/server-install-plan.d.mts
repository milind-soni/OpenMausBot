export declare const NODE_PIN: { version: string; sha256: Record<string, string> };
export declare const DEFAULT_INSTALL_FOLDER: string;
export declare const DEFAULT_REMOTE_PORT: number;
export declare const SYSTEMD_USER_UNIT: string;
export declare const LAUNCHD_SERVER_LABEL: string;
export declare const MIN_FREE_MB: number;
export declare function shellQuote(value: string): string;
export declare function sshTarget(input: unknown): { ok: true; target: string; host: string } | { ok: false; problem: "empty" | "user" | "host" };
export declare function validFolder(folder: unknown): boolean;
export declare function validPort(port: unknown): boolean;
export declare function sshConfigHosts(text: string): string[];
export declare function sshConfigIncludes(text: string, sshDir: string): string[];
export declare function parseSshG(text: string): { hostname: string | null; user: string | null; port: number };
export declare function offeredHost(resolved: { hostname: string | null }): boolean;
export declare function preflightScript(options?: { folder?: string; port?: number }): string;
export declare function parseFacts(text: string): Record<string, string>;
export declare function nodePlatform(facts: Record<string, string>): string | null;
export type PreflightBlocker = "os" | "arch" | "musl" | "home" | "disk" | "fetch" | "tools" | "systemd";
export declare function preflightVerdict(facts: Record<string, string>):
  | { ok: true; keep: "systemd" | "launchd"; notes: string[]; platform: string }
  | { ok: false; blocker: PreflightBlocker; notes: string[]; platform: string | null };
export declare function installScript(options: { folder?: string; version: string; platform: string; port?: number }): string;
export interface ServiceLayout { root: string; dataDir: string; command: string[]; env: Record<string, string>; log: string }
export declare function serviceLayout(options: { home: string; folder?: string; port: number }): ServiceLayout;
export declare function userSystemdUnit(layout: ServiceLayout): string;
export declare function userLaunchdPlist(layout: ServiceLayout): string;
export declare function startScript(options: { keep: "systemd" | "launchd"; layout: ServiceLayout; port: number; waitSeconds?: number }): string;
export declare function uninstallScript(options: { folder?: string; removeData?: boolean }): string;
export declare function parseLine(line: string):
  | { kind: "step"; step: string }
  | { kind: "done" }
  | { kind: "fail"; code: string; detail: string }
  | { kind: "fact"; key: string; value: string }
  | null;
export declare function redact(text: string): string;
export declare function sshProblem(stderr: string): "hostKey" | "auth" | "resolve" | "refused" | "unreachable" | "other";
