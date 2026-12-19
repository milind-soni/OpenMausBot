// The server's parts a routine script's run needs (routine-script-tools.ts), gathered once at boot from server/index.ts:
// a turn of the run's own for its capabilities, ended with everything it held, the bot's browser for that turn, and
// the folder its commands start in.
import { mkdirSync } from "node:fs";

import { setScriptsRefused, TEAM_CLOUD_SCRIPTS } from "../routine-script-place.ts";
import type { RoutineChecks } from "../routines.ts";
import { scriptedChecks } from "./routine-scripts.ts";
import type { RoutineScriptToolsDeps, ScriptRunTurn } from "./routine-script-tools.ts";

type Kind = Parameters<RoutineScriptToolsDeps["mint"]>[1];

export interface RoutineScriptHost {
  port(): number;
  begin(threadId: string): string;
  revoke(threadId: string, generation: string): void;
  release(turn: ScriptRunTurn): void;
  /** A capability of `kind` for the run's turn, as a turn of the bot's own would hold one. */
  mint(capability: ScriptRunTurn & { kind: Kind; depth: 0; skillAuthoring: false; createdBots: 0; openedThreads: 0 }, options: { perTurn: true }): string;
  browserIntegration(botId: string, profile: string | undefined, turn: { threadId: string; generation: string }): Promise<{ integration?: unknown } | null | undefined>;
  bot(botId: string): { id: string; cwd?: string; browserProfile?: string } | null | undefined;
  workspaceDir(botId: string): string;
  /** The connected apps' toolkits, to tell which app a tool's slug belongs to. */
  toolkits(): Promise<readonly string[]>;
  /** A Team Cloud: a script run would act for nobody in particular, so scripts are refused there. */
  team: boolean;
}

/** The tools a script run reaches, on this server. */
export function routineScriptTools(host: RoutineScriptHost): RoutineScriptToolsDeps {
  return {
    port: host.port,
    toolkits: () => host.toolkits(),
    open: (_botId, threadId) => host.begin(threadId),
    close: (turn) => {
      host.revoke(turn.threadId, turn.generation);
      host.release(turn);
    },
    mint: (turn, kind) => host.mint({ botId: turn.botId, threadId: turn.threadId, generation: turn.generation, kind, depth: 0, skillAuthoring: false, createdBots: 0, openedThreads: 0 }, { perTurn: true }),
    browser: async (turn) => {
      const bot = host.bot(turn.botId);
      if (!bot) return null;
      const browser = await host.browserIntegration(bot.id, bot.browserProfile, { threadId: turn.threadId, generation: turn.generation });
      return (browser?.integration as { env?: Record<string, string | undefined> } | undefined) ?? null;
    },
    folder: (botId) => {
      const own = host.bot(botId)?.cwd;
      if (own) return own;
      // A new bot's own folder is made when it first works; a script may be first.
      const dir = host.workspaceDir(botId);
      mkdirSync(dir, { recursive: true });
      return dir;
    },
  };
}

/** The scheduler's checks with routine scripts on this server's tools, or refused where scripts can't run. */
export function routineScriptChecks(base: RoutineChecks | undefined, host: RoutineScriptHost): RoutineChecks {
  setScriptsRefused(host.team ? TEAM_CLOUD_SCRIPTS : null);
  return scriptedChecks(base, routineScriptTools(host));
}
