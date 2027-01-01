import type { WorkspaceBusyReason } from "../shared/workspace-backup.ts";

/** Everything the backup gate's quiet check looks at (server/index.ts), one field per condition it tests. */
export interface WorkspaceBusyProbe {
  providerFleetReloading: boolean;
  providerSignIn: boolean;
  browserEngineInstall: boolean;
  routinesTicking: boolean;
  /** A script is running: a routine's check or an event's code, saved when it ends. */
  routinesChecking: boolean;
  calendarCallsTicking: boolean;
  botWaitsTicking: boolean;
  checkBacksTicking: boolean;
  teamBoardTicking: boolean;
  /** A look at the person's chats, or the writing after it. */
  suggestionsWorking: boolean;
  /** News from an app a bot watches is on its way to the person. */
  appWatchWorking: boolean;
  localVmImageBusy: boolean;
  localVmProvisionBusy: boolean;
  localVmModeChangeBusy: boolean;
  localVmLifecycleBusy: number;
  boatLifecycleBusy: number;
  computerPreviews: number;
  orphanBoatLifecycleBusy: number;
  computerProviderConfigTransitions: number;
  teamComputerInUse: boolean;
  bots: readonly { id: string; activeTurn: boolean; waitingOnPerson: boolean; automation: boolean; computerHeld: boolean }[];
  groups: readonly { id: string; working: boolean }[];
}

/** Why the workspace is not quiet; none when it is. The gate's quiet check is exactly "no reasons". */
export function workspaceBusyReasons(probe: WorkspaceBusyProbe): WorkspaceBusyReason[] {
  const reasons: WorkspaceBusyReason[] = [];
  for (const bot of probe.bots) {
    if (bot.activeTurn) reasons.push({ kind: "turn", botId: bot.id, waitingOnPerson: bot.waitingOnPerson });
    if (bot.automation) reasons.push({ kind: "automation", botId: bot.id });
    if (bot.computerHeld) reasons.push({ kind: "computer", botId: bot.id });
  }
  for (const group of probe.groups) if (group.working) reasons.push({ kind: "group", groupId: group.id });
  if (probe.teamComputerInUse) reasons.push({ kind: "teamComputer" });
  if (probe.providerSignIn) reasons.push({ kind: "signIn" });
  // Schedules ticking, installs, computers starting or stopping, engines being replaced: over in moments.
  if (probe.providerFleetReloading || probe.browserEngineInstall || probe.routinesTicking || probe.routinesChecking || probe.calendarCallsTicking ||
    probe.botWaitsTicking || probe.checkBacksTicking || probe.teamBoardTicking || probe.suggestionsWorking || probe.appWatchWorking || probe.localVmImageBusy || probe.localVmProvisionBusy ||
    probe.localVmModeChangeBusy || probe.localVmLifecycleBusy > 0 || probe.boatLifecycleBusy > 0 || probe.computerPreviews > 0 ||
    probe.orphanBoatLifecycleBusy > 0 || probe.computerProviderConfigTransitions > 0) reasons.push({ kind: "background" });
  return reasons;
}

/** The reasons as one person may be told them: a bot or group they may not see (as the sidebar decides) is only counted. */
export function busyReasonsSeenBy(reasons: readonly WorkspaceBusyReason[], sees: { bot: (id: string) => boolean; group: (id: string) => boolean }): WorkspaceBusyReason[] {
  const shown: WorkspaceBusyReason[] = [];
  // One bot busy in several ways counts once.
  const unseen = new Set<string>();
  let counted = 0;
  for (const reason of reasons) {
    if (reason.kind === "unseen") { counted += reason.count; continue; }
    const hidden = "botId" in reason ? !sees.bot(reason.botId) && `bot:${reason.botId}` : reason.kind === "group" && !sees.group(reason.groupId) && `group:${reason.groupId}`;
    if (hidden) unseen.add(hidden);
    else shown.push(reason);
  }
  if (unseen.size + counted) shown.push({ kind: "unseen", count: unseen.size + counted });
  return shown;
}
