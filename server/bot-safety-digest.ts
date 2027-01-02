// Security invariant: what a bot may do (its approval level, grants, tools, apps, folders, who may reach it) is on disk
// after the next save of bots.json, whichever bot that save names. A save that serializes only the bots it names
// compares this digest of every other bot with the one from the last write and serializes again any bot whose digest
// moved, so a permission changed in place without naming its bot (a revocation above all) is never left out.
import type { BotRecord, TaskRecord } from "./store.ts";

export const BOT_SAFETY_FIELDS = [
  "approvalMode", "approvalPolicy", "autoApprove", "alwaysAllow", "approvalGrant", "toolScope", "toolsOff", "connectorTools", "connectorScopes",
  "outbound", "composio", "computer", "cloudBackend", "browser", "browserProfile", "mcpServers", "mcpOptIns", "phoneApps", "cwd",
  "chiefOfStaff", "managedSections", "reportsTo", "visibility", "access", "onlyPeopleAdded", "createdBy", "hidden",
] as const satisfies readonly (keyof BotRecord)[];

export const THREAD_SAFETY_FIELDS = [
  "approvalMode", "autoApprove", "alwaysAllow", "cwd", "private", "shared", "sharedChat",
] as const satisfies readonly (keyof TaskRecord)[];

/** Injective, allocation-light serialization for safety field values (avoids JSON.stringify on primitives and string arrays). */
function encodeValue(value: unknown): string {
  if (typeof value === "string") return `s${value.length}:${value}`;
  if (typeof value === "boolean") return value ? "t" : "f";
  if (typeof value === "number") return `n${value}`;
  if (value === null) return "null";
  if (Array.isArray(value)) {
    let out = `a${value.length}:`;
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      out += typeof item === "string" ? `s${item.length}:${item},` : `${JSON.stringify(item) ?? ""},`;
    }
    return out;
  }
  return `j${JSON.stringify(value) ?? ""}`;
}

export function botSafetyDigest(bot: BotRecord): string {
  let out = "";
  for (let i = 0; i < BOT_SAFETY_FIELDS.length; i++) {
    const key = BOT_SAFETY_FIELDS[i]!;
    const value = bot[key];
    if (value !== undefined) out += `\u0000${key}\u0000${encodeValue(value)}`;
  }
  const tasks = bot.tasks;
  if (tasks) {
    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i]!;
      // Fast path: direct monomorphic reads skip the vast majority of threads that carry no safety overrides.
      if (
        task.approvalMode === undefined &&
        task.autoApprove === undefined &&
        task.alwaysAllow === undefined &&
        task.cwd === undefined &&
        task.private === undefined &&
        task.shared === undefined &&
        task.sharedChat === undefined
      ) continue;
      out += `\u0000#${task.threadId}`;
      if (task.approvalMode !== undefined) out += `\u0000approvalMode\u0000${encodeValue(task.approvalMode)}`;
      if (task.autoApprove !== undefined) out += `\u0000autoApprove\u0000${encodeValue(task.autoApprove)}`;
      if (task.alwaysAllow !== undefined) out += `\u0000alwaysAllow\u0000${encodeValue(task.alwaysAllow)}`;
      if (task.cwd !== undefined) out += `\u0000cwd\u0000${encodeValue(task.cwd)}`;
      if (task.private !== undefined) out += `\u0000private\u0000${encodeValue(task.private)}`;
      if (task.shared !== undefined) out += `\u0000shared\u0000${encodeValue(task.shared)}`;
      if (task.sharedChat !== undefined) out += `\u0000sharedChat\u0000${encodeValue(task.sharedChat)}`;
    }
  }
  return out;
}

/** The bot's own part of the digest, without its threads: for a layout that keeps each thread apart (rows). */
export function botSafetyPart(bot: BotRecord): string {
  let out = "";
  for (let i = 0; i < BOT_SAFETY_FIELDS.length; i++) {
    const key = BOT_SAFETY_FIELDS[i]!;
    const value = bot[key];
    if (value !== undefined) out += `\u0000${key}\u0000${encodeValue(value)}`;
  }
  return out;
}

/** One thread's part of the digest, or undefined for the vast majority that carry no safety field. */
export function threadSafetyPart(task: TaskRecord): string | undefined {
  if (
    task.approvalMode === undefined &&
    task.autoApprove === undefined &&
    task.alwaysAllow === undefined &&
    task.cwd === undefined &&
    task.private === undefined &&
    task.shared === undefined &&
    task.sharedChat === undefined
  ) return undefined;
  let out = "";
  for (let i = 0; i < THREAD_SAFETY_FIELDS.length; i++) {
    const key = THREAD_SAFETY_FIELDS[i]!;
    const value = task[key];
    if (value !== undefined) out += `\u0000${key}\u0000${encodeValue(value)}`;
  }
  return out;
}
