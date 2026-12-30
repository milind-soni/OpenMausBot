import { useEffect, useState } from "react";
import { api } from "@/state/store";
import { hydrateSessionCommands, sessionCommandsEpoch, useSessionCommandsResetGeneration } from "@/state/session-commands";
import type { SessionSlashCommand } from "../../shared/runtime-events";
import type { SlashSkill } from "./composer-commands";

interface SkillsResponse {
  skills?: Array<{ name?: unknown; description?: unknown; enabled?: unknown }>;
  sessionCommands?: unknown;
  sessionCommandsInstanceId?: unknown;
}

export function enabledSlashSkills(body: SkillsResponse | null | undefined): SlashSkill[] {
  return (body?.skills ?? []).flatMap((skill) =>
    skill.enabled === true && typeof skill.name === "string"
      ? [{ name: skill.name, description: typeof skill.description === "string" ? skill.description : "" }]
      : []);
}

export function responseSessionCommands(body: SkillsResponse | null | undefined): SessionSlashCommand[] | null {
  if (!Array.isArray(body?.sessionCommands)) return null;
  const commands: SessionSlashCommand[] = [];
  for (const item of body.sessionCommands) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const raw = item as { name?: unknown; description?: unknown; input?: unknown };
    if (typeof raw.name !== "string" || !raw.name) continue;
    const description = typeof raw.description === "string" ? raw.description : "";
    const hint = raw.input && typeof raw.input === "object" && !Array.isArray(raw.input) && typeof (raw.input as { hint?: unknown }).hint === "string"
      ? (raw.input as { hint: string }).hint
      : undefined;
    commands.push(hint ? { name: raw.name, description, input: { hint } } : { name: raw.name, description });
  }
  return commands;
}

/** The skills every list has, in the first list's order: a room offers only the skills all its bots share. */
export function sharedSlashSkills(lists: readonly (readonly SlashSkill[])[]): SlashSkill[] {
  const [first = [], ...rest] = lists;
  return first.filter((skill) => rest.every((list) => list.some((other) => other.name === skill.name)));
}

export function useSlashSkills(botIds: readonly string[], threadId: string, active: boolean, instanceId?: string): SlashSkill[] {
  const key = botIds.join(",");
  const resetGeneration = useSessionCommandsResetGeneration();
  const [skills, setSkills] = useState<{ key: string; list: SlashSkill[] } | null>(null);
  useEffect(() => {
    if (!key || !active) return;
    let cancelled = false;
    const ids = key.split(",");
    const query = `threadId=${encodeURIComponent(threadId)}${ids.length === 1 && instanceId ? `&instanceId=${encodeURIComponent(instanceId)}` : ""}`;
    const load = (allowEvictionRetry: boolean) => {
      const epoch = sessionCommandsEpoch(threadId, instanceId);
      let evicted = false;
      Promise.all(ids.map((botId) =>
        api(`/api/bots/${botId}/skills?${query}`)
          .then((body) => {
            const parsed = body as SkillsResponse;
            if (!cancelled && ids.length === 1 && instanceId && parsed?.sessionCommandsInstanceId === instanceId) {
              const sessionCommands = responseSessionCommands(parsed);
              if (sessionCommands !== null && hydrateSessionCommands(threadId, instanceId, sessionCommands, epoch) === "evicted") {
                evicted = true;
              }
            }
            return enabledSlashSkills(parsed);
          })
          .catch(() => [])))
        .then((lists) => {
          if (cancelled) return;
          setSkills({ key, list: sharedSlashSkills(lists) });
          if (evicted && allowEvictionRetry) load(false);
        });
    };
    load(true);
    return () => {
      cancelled = true;
      setSkills(null);
    };
  }, [key, threadId, active, instanceId, resetGeneration]);
  return active && skills && skills.key === key ? skills.list : [];
}
