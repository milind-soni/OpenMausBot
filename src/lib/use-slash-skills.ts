import { useEffect, useState } from "react";
import { api } from "@/state/store";
import type { SlashSkill } from "./composer-commands";

interface SkillsResponse {
  skills?: Array<{ name?: unknown; description?: unknown; enabled?: unknown }>;
}

export function enabledSlashSkills(body: SkillsResponse | null | undefined): SlashSkill[] {
  return (body?.skills ?? []).flatMap((skill) =>
    skill.enabled === true && typeof skill.name === "string"
      ? [{ name: skill.name, description: typeof skill.description === "string" ? skill.description : "" }]
      : []);
}

/** The skills every list has, in the first list's order: a room offers only the skills all its bots share. */
export function sharedSlashSkills(lists: readonly (readonly SlashSkill[])[]): SlashSkill[] {
  const [first = [], ...rest] = lists;
  return first.filter((skill) => rest.every((list) => list.some((other) => other.name === skill.name)));
}

export function useSlashSkills(botIds: readonly string[], threadId: string, active: boolean): SlashSkill[] {
  const key = botIds.join(",");
  const [skills, setSkills] = useState<{ key: string; list: SlashSkill[] } | null>(null);
  useEffect(() => {
    if (!key || !active) return;
    let cancelled = false;
    Promise.all(key.split(",").map((botId) =>
      api(`/api/bots/${botId}/skills?threadId=${encodeURIComponent(threadId)}`)
        .then((body) => enabledSlashSkills(body as SkillsResponse))
        .catch(() => [])))
      .then((lists) => { if (!cancelled) setSkills({ key, list: sharedSlashSkills(lists) }); });
    return () => {
      cancelled = true;
      setSkills(null);
    };
  }, [key, threadId, active]);
  return active && skills && skills.key === key ? skills.list : [];
}
