import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import type { AppConfig } from "../config.ts";
import { stagedSkillSources } from "../drivers/antigravity-skills.ts";
import { curatorArchivedSkills, readSkillLibraryIndex, skillsLibraryEnabled, skillsLibraryRoot } from "../skill-library.ts";
import { recordSkillUses, SKILL_CURATOR_EVERY_DAYS, skillCuratorEnabled, skillsUsedByTools, tickSkillCurator } from "../skill-curator.ts";
import type { Store } from "../store.ts";

const TICK_MS = 15 * 60_000;

export function startSkillCuratorHost(deps: {
  bus: { subscribe(listener: (event: RuntimeEvent) => void): unknown };
  store: Pick<Store, "activePath" | "botByThread" | "groupByThread" | "bots">;
  cfg: () => AppConfig;
  ignore: (event: RuntimeEvent) => boolean;
  busy: () => boolean;
  inUse: () => ReadonlySet<string>;
}): { ran(use: { name: string; botId: string; threadId: string }): void } {
  let lastBotTurnAt = Date.now();
  const ranInTurn = new Map<string, Set<string>>();
  const turnKey = (threadId: string, botId: string) => `${threadId}\0${botId}`;
  deps.bus.subscribe((event) => {
    if (deps.ignore(event)) return;
    if (event.type === "turn.started") lastBotTurnAt = Date.now();
    if (event.type !== "turn.completed" || !event.turnId) return;
    lastBotTurnAt = Date.now();
    if (!skillsLibraryEnabled(deps.cfg())) return;
    setImmediate(() => recordTurnSkillUses(event.threadId, event.turnId!));
  });
  const recordTurnSkillUses = (threadId: string, turnId: string) => {
    try {
      const threadBot = deps.store.groupByThread(threadId) ? undefined : deps.store.botByThread(threadId);
      const counted = (botId: string) => {
        const names = ranInTurn.get(turnKey(threadId, botId)) ?? new Set<string>();
        ranInTurn.delete(turnKey(threadId, botId));
        return names;
      };
      const archived = curatorArchivedSkills();
      const known = new Set(Object.keys(readSkillLibraryIndex()).filter((name) => !archived.has(name)));
      if (!known.size) {
        if (threadBot) counted(threadBot.id);
        return;
      }
      const byBot = new Map<string, Array<{ name: string; input?: string }>>();
      for (const message of deps.store.activePath(threadId)) {
        if (message.kind !== "activity" || message.turnId !== turnId || !message.tool?.name || message.tool.setup) continue;
        const botId = message.from?.botId ?? threadBot?.id;
        if (!botId) continue;
        byBot.set(botId, [...(byBot.get(botId) ?? []), { name: message.tool.name, ...(message.tool.input ? { input: message.tool.input } : {}) }]);
      }
      recordSkillUses([...byBot].flatMap(([botId, tools]) => {
        const already = counted(botId);
        return skillsUsedByTools(tools, known, skillsLibraryRoot(), stagedSkillSources()).filter((name) => !already.has(name)).map((name) => ({ name, botId }));
      }));
      if (threadBot) counted(threadBot.id);
    } catch (error) {
      console.warn(`skill usage: could not record a turn: ${(error as Error).message}`);
    }
  };
  setInterval(() => {
    try {
      tickSkillCurator({
        enabled: () => skillCuratorEnabled(deps.cfg()),
        everyDays: () => SKILL_CURATOR_EVERY_DAYS,
        lastActivityAt: () => lastBotTurnAt,
        busy: deps.busy,
        inUse: deps.inUse,
        log: (line) => console.log(line),
      });
    } catch (error) {
      console.warn(`[skill-curator] pass failed: ${(error as Error).message}`);
    }
  }, TICK_MS).unref();
  return {
    ran({ name, botId, threadId }) {
      if (!skillsLibraryEnabled(deps.cfg())) return;
      const names = ranInTurn.get(turnKey(threadId, botId)) ?? new Set<string>();
      ranInTurn.set(turnKey(threadId, botId), names);
      if (names.has(name)) return;
      names.add(name);
      try {
        recordSkillUses([{ name, botId }]);
      } catch (error) {
        console.warn(`skill usage: could not record a saved workflow run: ${(error as Error).message}`);
      }
    },
  };
}
