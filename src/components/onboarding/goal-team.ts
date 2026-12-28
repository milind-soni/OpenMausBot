import { goalTeam, type Goal } from "@/lib/goal-roles";
import { t } from "@/lib/i18n";
import { randomUuid } from "@/lib/random-uuid";
import { api, type Action, type Bot, type Group, type InstanceInfo } from "@/state/store";

export function newTeamAttempt() {
  return { ids: [randomUuid(), randomUuid()], sendId: randomUuid(), attempted: false, paused: new Set<string>() };
}

type Attempt = ReturnType<typeof newTeamAttempt>;
type Roster = { bots: Bot[]; groups: Group[] };

export async function startGoal(goal: Goal, instance: InstanceInfo, attempt: Attempt, dispatch: (action: Action) => void) {
  const model = instance.models.default.trim() || instance.models.options.find((option) => option.id.trim())?.id;
  if (!model) throw new Error(t("onboarding.goals.connect"));
  const post = <T,>(path: string, body: unknown) =>
    api<T>(path, { method: "POST", body: JSON.stringify(body), timeoutMs: 30_000 });
  // After a lost response, reconcile only the IDs reserved by this click. Names can belong to other bots.
  const existing = attempt.attempted ? await api<Roster>("/api/bots?messages=0", { timeoutMs: 10_000 }) : null;
  if (existing) {
    const config = await api<{ pausedBots?: string[]; heldBots?: string[] }>("/api/config", { timeoutMs: 10_000 });
    if (config.pausedBots) attempt.paused = new Set(config.pausedBots);
    if (attempt.ids.some(id => config.heldBots?.includes(id) || attempt.paused.has(id))) throw new Error(t("onboarding.goals.paused"));
    for (const bot of existing.bots) {
      if (!attempt.ids.includes(bot.id)) continue;
      if (bot.modelSelection.instanceId !== instance.instanceId || bot.modelSelection.model !== model) throw new Error(t("onboarding.goals.connect"));
    }
  }
  attempt.attempted = true;
  const team = goalTeam(goal);
  const members = await Promise.allSettled(team.map(async ({ name, color, body, role }, index) => {
    const id = attempt.ids[index];
    const previous = existing?.bots.find((bot) => bot.id === id);
    if (previous) return;
    const { bot, paused } = await post<{ bot: Bot; paused?: boolean }>("/api/bots", {
      id, name, title: role, description: role, useDefaults: false,
      settings: { color, mascotBody: body, mascotMaterial: "matte", approvalMode: "ask" },
      modelSelection: { instanceId: instance.instanceId, model }, requireAvailableModel: true,
    });
    dispatch({ type: "botAdded", bot, preserveSelection: true });
    if (paused) {
      attempt.paused.add(id);
      throw new Error(t("onboarding.goals.paused"));
    }
  }));
  for (const result of members) if (result.status === "rejected") throw result.reason;
  const { ids, sendId } = attempt;
  let group = existing?.groups.find((room) => !room.dm && room.memberIds.length === ids.length && ids.every((id) => room.memberIds.includes(id)));
  if (!group) {
    const setup = { defaultResponder: { kind: "everyone" }, bulletin: t("onboarding.goals.brief") };
    const created = await post<{ group: Group }>("/api/groups", {
      name: t(`onboarding.goals.${goal}.title`), memberIds: ids, setup,
    });
    group = created.group;
  }
  dispatch({ type: "groupPatched", group });
  await post(`/api/groups/${group.id}/messages`, {
    threadId: group.threadId, sendId, mode: "chat", mentions: ids,
    text: t(`onboarding.goals.${goal}.task`),
  });
  return group;
}
