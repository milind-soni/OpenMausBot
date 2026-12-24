import type { WorkspaceBusyReason } from "../../shared/workspace-backup";
import { listOf } from "@/lib/cloud-send";
import { t } from "@/lib/i18n";

/** The bots and groups this page may name, by id: what the sidebar shows. Any other is only counted. */
export interface BusyRoster { bots: ReadonlyMap<string, string>; groups: ReadonlyMap<string, string> }

/** At most this many names in a list; the rest are "N more". */
const NAMES = 3;

function named(names: readonly string[], unnamed: number): string {
  if (!names.length) return unnamed === 1 ? t("backup.busy.botOne") : t("backup.busy.botMany", { count: unnamed });
  const shown = names.slice(0, NAMES);
  const more = names.length - shown.length + unnamed;
  return listOf(more ? [...shown, t("backup.busy.more", { count: more })] : shown);
}

/** What the workspace is waiting for before a backup or restore, as one sentence; null when it waits for nothing.
 * `personal`: the place is one person's, so a question waiting there waits for them. */
export function busyLine(reasons: readonly WorkspaceBusyReason[], roster: BusyRoster, personal: boolean): string | null {
  if (!reasons.length) return null;
  const waiting = new Set<string>(), working = new Set<string>(), groups = new Set<string>();
  let unseen = 0;
  for (const reason of reasons) {
    if (reason.kind === "turn" && reason.waitingOnPerson) waiting.add(reason.botId);
    else if ("botId" in reason) working.add(reason.botId);
    else if (reason.kind === "group") groups.add(reason.groupId);
    else if (reason.kind === "unseen") unseen += reason.count;
  }
  // A bot waiting for an answer is named there alone, whatever else it holds.
  for (const id of waiting) working.delete(id);
  const names = (ids: Iterable<string>, from: ReadonlyMap<string, string>) => {
    const known: string[] = [];
    let unknown = 0;
    for (const id of ids) { const name = from.get(id); if (name) known.push(name); else unknown++; }
    return { known, unknown };
  };
  const bots = names(working, roster.bots), rooms = names(groups, roster.groups), asked = names(waiting, roster.bots);
  const workingCount = bots.known.length + rooms.known.length + bots.unknown + rooms.unknown + unseen;
  const workingNames = workingCount ? named([...bots.known, ...rooms.known], bots.unknown + rooms.unknown + unseen) : "";
  const waitingNames = waiting.size ? named(asked.known, asked.unknown) : "";
  if (workingNames && waitingNames) return t(personal ? "backup.busy.workingAndYourAnswer" : "backup.busy.workingAndSomeoneAnswer", { working: workingNames, waiting: waitingNames });
  if (workingNames) return t("backup.busy.working", { names: workingNames });
  if (waitingNames) return t(personal ? "backup.busy.yourAnswer" : "backup.busy.someoneAnswer", { names: waitingNames });
  if (reasons.some((reason) => reason.kind === "signIn")) return t("backup.busy.signIn");
  if (reasons.some((reason) => reason.kind === "teamComputer")) return t("backup.busy.teamComputer");
  return t("backup.busy.background");
}
