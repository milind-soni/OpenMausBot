// The wire shapes of setting up a server over ssh (electron/server-install.mjs): what main sends Settings → Devices.

/** The defaults Advanced mode shows; electron/server-install-plan.mjs uses the same (its test checks). */
export const SETUP_DEFAULTS = { folder: ".openmausbot-server", port: 8799 } as const;

export type InstallStep = "connect" | "check" | "install" | "start" | "pair";
export type InstallStepState = "waiting" | "running" | "done" | "failed";
/** What the remote script is doing within a step: Node.js download, the server package, waiting for it to answer,
 * keeping the newer version already there. */
export type InstallDetail = "node" | "package" | "wait" | "kept";
/** `linger`: on Linux, the server runs only while someone (or this app's tunnel) is signed in there. `tailscale`: it has
 * Tailscale. `kept`: it already ran a newer version than this app's (`machine.installed`), which was kept. */
export type InstallNote = "linger" | "tailscale" | "kept";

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
