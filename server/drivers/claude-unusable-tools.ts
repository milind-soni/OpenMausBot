import { disabledNativeSkillNames } from "../native-skill-choices.ts";
import { allowsTool } from "../../shared/tool-scope.ts";
import { OWN_WORKERS_ENV } from "./agents-own-workers.ts";

// Built-in Claude Code tools that work only in Claude Code's own terminal or app, yet ride every model call of a bot turn at
// about 4,900 tokens: Workflow runs in the background, which a turn turns off, and needs a person opting in at /workflows;
// ScheduleWakeup paces a /loop, where a bot has wait_until; ReportFindings draws in a host UI there is none of; ListAgents
// lists this machine's other Claude sessions. An engine or a guest turn that lists its own tools has left them out already,
// and a bot that inherits this machine's setup keeps them.
export const BUILT_INS_NO_BOT_CAN_USE = ["Workflow", "ScheduleWakeup", "ReportFindings", "ListAgents"] as const;

export function unusableBuiltIns(turn: { isolated: boolean; listsTools: boolean; guest: boolean }): readonly string[] {
  return turn.isolated && !turn.listsTools && !turn.guest ? BUILT_INS_NO_BOT_CAN_USE : [];
}

// Claude Code's own subagent tool, named Task in older releases and Agent in newer ones, runs on a Claude model whatever
// model the bot picked for the work.
export const CLAUDE_SUBAGENT_TOOLS = ["Agent", "Task"] as const;

/** Where the bot picks its own workers and its tool selection lets it call start_thread, start_thread is the one way it
 * hands work out. */
export function ownWorkerBuiltIns(agents: { env?: Record<string, string> } | undefined, toolScope?: unknown): readonly string[] {
  return agents?.env?.[OWN_WORKERS_ENV] === "1" && allowsTool(toolScope, { kind: "mcp", server: "agents", name: "start_thread" }) ? CLAUDE_SUBAGENT_TOOLS : [];
}

/** A deny rule per native skill this bot switched off: Claude Code then refuses that skill both as a tool call and as a typed /name. */
export function claudeDisabledNativeSkillRules(botId: string | undefined): string[] {
  return botId ? disabledNativeSkillNames(botId).map((name) => `Skill(${name})`) : [];
}
