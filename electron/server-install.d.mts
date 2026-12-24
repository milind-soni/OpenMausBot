import type { InstallInput, InstallStep, InstallView, TunnelState } from "../shared/server-setup.ts";

export type * from "../shared/server-setup.ts";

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
