// Routine reconciliation and export for `openmausbot team apply` / `team export`.
import { fitsOnOneLine } from "../../shared/bot-profile.ts";
import { lineDiff } from "../../shared/line-diff.ts";
import { EXIT, HeadlessError } from "./args.ts";
import type { HeadlessClient } from "./client.ts";
import { ROUTINE_NAME_MAX_CHARS, type DesiredRoutine, type DesiredTeam } from "./team-file.ts";

type Rec = Record<string, any>;
const enc = encodeURIComponent;
const key = (name: string | undefined) => (name ?? "").trim().toLowerCase();
const lines = (n: number) => `${n} line${n === 1 ? "" : "s"}`;

function changedLines(before: string, after: string): number {
  const diff = lineDiff(before.trim(), after.trim());
  return Math.max(diff.filter((line) => line.startsWith("+")).length, diff.filter((line) => line.startsWith("-")).length);
}

export function routinePatch(desired: DesiredRoutine, existing: Rec): { patch: Rec; changes: string[] } {
  const patch: Rec = {};
  const changes: string[] = [];
  if (existing.name !== desired.name) {
    patch.name = desired.name;
    changes.push(`renamed from "${existing.name}"`);
  }
  if (desired.prompt !== undefined && String(existing.prompt ?? "").trim() !== desired.prompt.trim()) {
    patch.prompt = desired.prompt.trim();
    changes.push(`prompt ${lines(changedLines(String(existing.prompt ?? ""), desired.prompt))} changed`);
  }
  const schedule: Rec = existing.schedule ?? {};
  if (schedule.type !== "cron" || schedule.expression !== desired.schedule.expression || schedule.timeZone !== desired.schedule.timeZone) {
    patch.schedule = desired.schedule;
    changes.push(`schedule → ${desired.schedule.expression} (${desired.schedule.timeZone})`);
  }
  if (desired.enabled !== undefined && Boolean(existing.enabled) !== desired.enabled) {
    patch.enabled = desired.enabled;
    changes.push(desired.enabled ? "turn on" : "turn off");
  }
  if (desired.overlap !== undefined && (existing.overlap ?? "skip") !== desired.overlap) {
    patch.overlap = desired.overlap;
    changes.push(`overlap ${existing.overlap ?? "skip"} → ${desired.overlap}`);
  }
  if (desired.sameConversation !== undefined && Boolean(existing.sameConversation) !== desired.sameConversation) {
    patch.sameConversation = desired.sameConversation;
    changes.push(`same conversation ${desired.sameConversation ? "on" : "off"}`);
  }
  if (desired.continuity !== undefined && Boolean(existing.continuity) !== desired.continuity) {
    patch.continuity = desired.continuity;
    changes.push(`remember the last run ${desired.continuity ? "on" : "off"}`);
  }
  if (desired.runOn !== undefined && (existing.runOn ?? "maus") !== desired.runOn) {
    patch.runOn = desired.runOn;
    changes.push(`run on ${existing.runOn ?? "maus"} → ${desired.runOn}`);
  }
  if (desired.timeoutMinutes !== undefined && existing.timeoutMinutes !== desired.timeoutMinutes) {
    patch.timeoutMinutes = desired.timeoutMinutes;
    changes.push(`timeout ${existing.timeoutMinutes ?? "default"} → ${desired.timeoutMinutes}m`);
  }
  return { patch, changes };
}

export interface ReconcileRoutinesDeps {
  client: HeadlessClient;
  routines: DesiredRoutine[] | undefined;
  teams: DesiredTeam[];
  currentBots: Rec[];
  createdBots: ReadonlySet<string>;
  botId(name: string): string | undefined;
  sectionNamed(name: string): string | undefined;
  deletedBotIds: ReadonlySet<string>;
  apply: boolean;
  prune: boolean;
  note(line: string, kind: "created" | "changed" | "unchanged" | "deleted" | "kept"): void;
  write(path: string, init: RequestInit): Promise<any>;
}

function findRoutine(routines: Rec[], botId: string, name: string): Rec | undefined {
  const matches = routines.filter((routine) => routine.target === "bot" && routine.botId === botId && key(routine.name) === key(name));
  const plain = matches.filter((routine) => routine.schedule?.type === "cron" && !routine.script && !routine.checks?.length);
  if (matches.length && !plain.length) {
    throw new HeadlessError(`team apply cannot manage routine "${name}": it has a script, checks or a schedule that is not cron`, EXIT.failed,
      "choose a different name or edit it in Automations");
  }
  return plain.find((routine) => !whyNotInTeamFile(routine)) ?? plain[0];
}

export async function reconcileRoutines(deps: ReconcileRoutinesDeps): Promise<void> {
  const desiredRoutines = deps.routines;
  if (!desiredRoutines || (!desiredRoutines.length && !deps.teams.length)) return;
  const existingRoutines: Rec[] = (await deps.client.json<Rec>("/api/routines")).routines ?? [];

  // Validate every target bot, rename collision, and redacted create before writing any routine.
  const resolved: Array<{ desired: DesiredRoutine; targetBotId: string; existing?: Rec }> = [];
  const claimedIds = new Map<string, string>();
  for (const desired of desiredRoutines) {
    const targetBotId = deps.botId(desired.bot) ?? (!deps.apply && deps.createdBots.has(key(desired.bot)) ? `new:${desired.bot}` : undefined);
    if (!targetBotId) {
      throw new HeadlessError(`routine "${desired.name}": no bot named "${desired.bot}"`, EXIT.failed);
    }
    if (deps.deletedBotIds.has(targetBotId)) {
      throw new HeadlessError(
        `routine "${desired.name}": bot "${desired.bot}" is scheduled for deletion by --prune`,
        EXIT.failed,
        `list "${desired.bot}" under bots: or remove the routine from the file`,
      );
    }
    const isNewBot = targetBotId.startsWith("new:");
    const old = !isNewBot && desired.was ? findRoutine(existingRoutines, targetBotId, desired.was) : undefined;
    const taken = !isNewBot ? findRoutine(existingRoutines, targetBotId, desired.name) : undefined;
    if (old && taken && old.id !== taken.id) {
      throw new HeadlessError(
        `routine "${desired.name}" for "${desired.bot}": both "${old.name}" (its was:) and "${taken.name}" exist`,
        EXIT.failed,
        "delete or rename one of them, or take was: out of the file",
      );
    }
    const existing = old ?? taken;
    if (existing) {
      const prior = claimedIds.get(existing.id);
      if (prior !== undefined) {
        throw new HeadlessError(
          `routine "${desired.name}" for "${desired.bot}": matches the same existing routine "${existing.name}" as "${prior}"`,
          EXIT.failed,
          "give each routine a distinct target or remove the duplicate was: rename",
        );
      }
      claimedIds.set(existing.id, desired.name);
    }
    if (!existing && desired.prompt === undefined) {
      throw new HeadlessError(
        `routine "${desired.name}" for "${desired.bot}": its prompt has a secret taken out («redacted …»), so it cannot be created`,
        EXIT.failed,
      );
    }
    resolved.push({ desired, targetBotId, existing });
  }

  const keptIds = new Set<string>();
  for (const { desired, targetBotId, existing } of resolved) {
    if (!existing) {
      const enabled = desired.enabled ?? false;
      deps.note(
        `routine "${desired.name}" for "${desired.bot}": create (${desired.schedule.expression} ${desired.schedule.timeZone}, ${enabled ? "on" : "paused"})`,
        "created",
      );
      if (deps.apply) {
        await deps.write("/api/routines", {
          method: "POST",
          body: JSON.stringify({
            name: desired.name,
            prompt: desired.prompt!.trim(),
            target: "bot",
            botId: targetBotId,
            schedule: desired.schedule,
            enabled,
            ...(desired.overlap !== undefined ? { overlap: desired.overlap } : {}),
            ...(desired.sameConversation !== undefined ? { sameConversation: desired.sameConversation } : {}),
            ...(desired.continuity !== undefined ? { continuity: desired.continuity } : {}),
            ...(desired.runOn !== undefined ? { runOn: desired.runOn } : {}),
            ...(desired.timeoutMinutes !== undefined ? { timeoutMinutes: desired.timeoutMinutes } : {}),
          }),
        });
      }
      continue;
    }
    keptIds.add(existing.id);
    const { patch, changes } = routinePatch(desired, existing);
    if (!changes.length) {
      deps.note("", "unchanged");
      continue;
    }
    deps.note(`routine "${desired.name}" for "${desired.bot}": update ${changes.join("; ")}`, "changed");
    if (deps.apply) {
      await deps.write(`/api/routines/${enc(existing.id)}`, { method: "PATCH", body: JSON.stringify(patch) });
    }
  }

  const botById = new Map(deps.currentBots.map((bot) => [bot.id as string, bot]));
  const nameOnBot = (routine: Rec) => `${routine.botId}\0${key(routine.name)}`;
  const keptNames = new Set(existingRoutines.filter((routine) => keptIds.has(routine.id)).map(nameOnBot));
  for (const team of deps.teams) {
    const section = deps.sectionNamed(team.name);
    if (!section) continue;
    for (const routine of existingRoutines) {
      if (routine.target !== "bot" || keptIds.has(routine.id)) continue;
      const bot = botById.get(routine.botId);
      if (!bot || bot.hidden || key(bot.section) !== key(section) || deps.deletedBotIds.has(bot.id)) continue;
      if (whyNotInTeamFile(routine) || keptNames.has(nameOnBot(routine))) continue;
      if (!deps.prune || !team.prune) {
        deps.note(`routine "${routine.name}" for "${bot.name}": not in file (kept${team.prune ? "; --prune deletes it" : ""})`, "kept");
        continue;
      }
      deps.note(`routine "${routine.name}" for "${bot.name}": delete (not in file)`, "deleted");
      if (deps.apply) await deps.write(`/api/routines/${enc(routine.id)}`, { method: "DELETE" });
    }
  }
}

export function whyNotInTeamFile(routine: Rec): string | undefined {
  if (routine.target !== "bot") return `target "${routine.target}" is not exported in a team file`;
  if (routine.schedule?.type !== "cron") return `${routine.schedule?.type ?? "unknown"} schedule is not exported in a team file`;
  if (
    routine.botIds?.length ||
    routine.script ||
    routine.checks?.length ||
    routine.accounts ||
    routine.attachments?.length ||
    routine.modelSelection ||
    routine.access ||
    routine.deliver ||
    routine.computer ||
    routine.useLentComputer ||
    routine.runOnStartup
  ) return "uses fields not yet exported in a team file";
  const rawName = String(routine.name ?? "");
  if (!rawName.trim() || !fitsOnOneLine(rawName) || rawName.length > ROUTINE_NAME_MAX_CHARS) {
    return `name is not valid in a team file (must be one line, 1-${ROUTINE_NAME_MAX_CHARS} chars)`;
  }
  return undefined;
}

export function exportRoutines(
  allRoutines: Rec[],
  exportedBots: Rec[],
  clean: (text: string, where: string) => string,
  skipped: string[],
): Rec[] {
  const byId = new Map(exportedBots.map((bot) => [bot.id as string, bot.name as string]));
  const seen = new Set<string>();
  const entries: Rec[] = [];
  for (const routine of allRoutines) {
    if (!byId.has(routine.botId)) continue;
    const botName = byId.get(routine.botId)!;
    const rawName = String(routine.name ?? "");
    const label = `routine "${rawName.replace(/[\r\n]+/g, " ")}" for "${botName}"`;
    const gap = whyNotInTeamFile(routine);
    if (gap) {
      skipped.push(`${label}: ${gap}`);
      continue;
    }
    const dedupeKey = `${key(botName)}\0${key(rawName)}`;
    if (seen.has(dedupeKey)) {
      skipped.push(`${label}: duplicate case-insensitive routine name for "${botName}" is not exported in a team file`);
      continue;
    }
    seen.add(dedupeKey);
    entries.push({
      name: rawName,
      bot: botName,
      schedule: { type: "cron", expression: routine.schedule.expression, timeZone: routine.schedule.timeZone },
      prompt: clean(String(routine.prompt ?? ""), `${label} prompt`),
      enabled: Boolean(routine.enabled),
      ...(routine.overlap === "queue" ? { overlap: "queue" } : {}),
      ...(routine.sameConversation ? { sameConversation: true } : {}),
      ...(routine.sameConversation || routine.continuity ? { continuity: Boolean(routine.continuity) } : {}),
      ...(routine.runOn && routine.runOn !== "maus" ? { runOn: routine.runOn } : {}),
      ...(routine.timeoutMinutes !== undefined ? { timeoutMinutes: routine.timeoutMinutes } : {}),
    });
  }
  return entries;
}
