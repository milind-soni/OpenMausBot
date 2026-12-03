export type InstallStep = "connect" | "check" | "install" | "start" | "pair";
export type InstallStepState = "waiting" | "running" | "done" | "failed";
/** What the remote script is doing within a step: Node.js download, the server package, waiting for it to answer. */
export type InstallDetail = "node" | "package" | "wait";
/** `linger`: on Linux, the server stops when the person signs out of that machine. `tailscale`: it has Tailscale. */
export type InstallNote = "linger" | "tailscale";

export interface InstallMachine {
  user?: string | null;
  os?: string;
  arch?: string;
  diskMb?: number | null;
  node?: string;
  docker?: boolean;
  installed?: string | null;
}

export interface InstallView {
  status: "idle" | "running" | "failed" | "done";
  target?: string;
  name?: string;
  steps: Record<InstallStep, InstallStepState>;
  detail?: InstallDetail;
  machine?: InstallMachine;
  notes: InstallNote[];
  /** `code`: what stopped it, e.g. `ssh-auth`, `machine-musl`, `download`, `tunnel`; `detail`: the machine's own words,
   * with codes and tokens taken out. */
  failure?: { step: InstallStep; code: string; detail: string };
  result?: { id: string; name: string; version: string | null };
}

export interface InstallInput {
  target: string;
  name?: string;
  sshPort?: number;
  port?: number;
  folder?: string;
}

export interface SshHost {
  name: string;
  hostname: string | null;
  user: string | null;
  port: number;
}

export type TunnelState = { state: "connecting" | "up" | "noServer" | "down"; problem?: string };

export declare const STEPS: InstallStep[];
export declare function nextView(view: InstallView, event: { type: string; [key: string]: unknown }): InstallView;
export declare function createServerInstall(deps: Record<string, unknown>): {
  view(): InstallView;
  start(input: InstallInput): InstallView;
  cancel(): InstallView;
  uninstall(id: string, removeData?: boolean): Promise<{ ok: true } | { ok: false; problem: string }>;
};
export declare function installServerInstall(deps: Record<string, unknown>): {
  stateChanged(view: InstallView): void;
  tunnelsChanged(view: Record<string, TunnelState>): void;
};
