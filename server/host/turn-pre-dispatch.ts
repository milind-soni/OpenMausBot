import { OWN_APPS_SERVER } from "../../shared/own-apps.ts";
import { canUseMcpServer, type ToolScope } from "../../shared/tool-scope.ts";

/** Whether a mounted connected-app server still reaches the engine under this turn's tool selection: the engine drops
 * a server the selection refuses, so an unfiltered app tool list is only the person's problem while one is left. */
export function appServersInScope(scope: ToolScope | undefined, mounted: { composio?: unknown; composioOwn?: unknown }): boolean {
  return (mounted.composio !== undefined && canUseMcpServer(scope, "composio"))
    || (mounted.composioOwn !== undefined && canUseMcpServer(scope, OWN_APPS_SERVER));
}

/** A turn that shares its folder with another running turn cannot tell their files apart, so neither is kept. */
export function markSharedCheckpoints<Entry extends { cwd: string; shared: boolean }>(entries: Iterable<Entry>, cwd: string): number {
  const sharing = [...entries].filter((other) => other.cwd === cwd);
  for (const other of sharing) other.shared = true;
  return sharing.length;
}

export async function prepareTurnMounts<Apps, CustomMcp>(
  apps?: () => Promise<Apps>,
  customMcp?: () => Promise<CustomMcp>,
): Promise<{ apps: Apps | undefined; customMcp: CustomMcp | undefined }> {
  const pendingApps = apps?.() ?? Promise.resolve(undefined);
  const pendingCustomMcp = customMcp?.() ?? Promise.resolve(undefined);
  const [mountedApps, mountedCustomMcp] = await Promise.allSettled([pendingApps, pendingCustomMcp]);
  if (mountedApps.status === "rejected") throw mountedApps.reason;
  if (mountedCustomMcp.status === "rejected") throw mountedCustomMcp.reason;
  return { apps: mountedApps.value, customMcp: mountedCustomMcp.value };
}

export async function prepareCheckpointAndBrowser<Browser>(input: {
  checkpoint?: () => Promise<string | null>;
  browser?: () => Promise<Browser | null>;
  /** Run as soon as this turn's checkpoint settles, while the browser may still be preparing: what the checkpoint
   * overlaps is read then, since a sibling turn can finish before both jobs have. A turn whose claim is already gone
   * reads nothing: it will not dispatch, so it must not mark a sibling's checkpoint shared. */
  checkpointSettled?(): void;
  claimIsCurrent(): boolean;
  releaseCheckpoint(): void;
}): Promise<{ before: string | null; browser: Browser | null } | null> {
  const pendingCheckpoint = input.checkpoint?.() ?? Promise.resolve(null);
  const pendingBrowser = input.browser?.() ?? Promise.resolve(null);
  if (input.checkpointSettled) void pendingCheckpoint.then(() => { if (input.claimIsCurrent()) input.checkpointSettled?.(); }, () => {});
  const [checkpoint, browser] = await Promise.allSettled([pendingCheckpoint, pendingBrowser]);
  if (!input.claimIsCurrent()) {
    if (checkpoint.status === "fulfilled" && checkpoint.value) input.releaseCheckpoint();
    return null;
  }
  if (checkpoint.status === "rejected") throw checkpoint.reason;
  if (browser.status === "rejected") {
    if (checkpoint.value) input.releaseCheckpoint();
    throw browser.reason;
  }
  return { before: checkpoint.value, browser: browser.value };
}
