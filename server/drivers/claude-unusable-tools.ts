import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { claudeManagedPolicyFiles } from "../agents-bridge-switch.ts";
import { disabledNativeSkillNames } from "../native-skill-choices.ts";

// Built-in Claude Code tools that work only in Claude Code's own terminal or app, yet ride every model call of a bot turn at
// about 4,900 tokens: Workflow runs in the background, which a turn turns off, and needs a person opting in at /workflows;
// ScheduleWakeup paces a /loop, where a bot has wait_until; ReportFindings draws in a host UI there is none of; ListAgents
// lists this machine's other Claude sessions. An engine or a guest turn that lists its own tools has left them out already,
// and a bot that inherits this machine's setup keeps them.
export const BUILT_INS_NO_BOT_CAN_USE = ["Workflow", "ScheduleWakeup", "ReportFindings", "ListAgents"] as const;

/** OpenMausBot's ask_user puts the same one to four questions on one card, at about a fifth of AskUserQuestion's 4.6 KB
 * that rides every model call. */
export const BUILT_INS_ASK_USER_REPLACES = ["AskUserQuestion"] as const;

const ASK_USER = "mcp__ogb__ask_user";

/** The rules in one entry, split as Claude Code 2.1.337 splits a rule list: at commas and spaces outside parentheses, so a
 * specifier such as `Bash(echo * suffix)` stays one rule. */
function rulesIn(entry: string): string[] {
  const rules: string[] = [];
  let depth = 0;
  let rule = "";
  for (const char of entry) {
    if (char === "(") depth += 1;
    if (char === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && /[\s,]/.test(char)) {
      if (rule) rules.push(rule);
      rule = "";
    } else rule += char;
  }
  if (rule) rules.push(rule);
  return rules;
}

/** Whether a rule of a deny list may leave out ask_user, read as broadly as the CLI could: `*` matches anything, a
 * server's name alone covers its tools, and the tool is what stands before its first `(` (Claude Code 2.1.337). */
export function mayDenyAskUser(configured: readonly unknown[] = []): boolean {
  return configured.some((entry) => typeof entry !== "string" || rulesIn(entry).some((rule) => {
    const tool = rule.replace(/^!/, "").replace(/\(.*/s, "");
    if (tool === "mcp__ogb" || ASK_USER.startsWith(`${tool}__`)) return true;
    const pattern = new RegExp(`^${tool.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
    return pattern.test(ASK_USER) || pattern.test("mcp__ogb");
  }));
}

const SETTINGS_MAX_BYTES = 1024 * 1024;

/** A settings file's deny list; a file that exists but cannot be read or parsed may deny anything. */
function denyList(file: string): readonly unknown[] {
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > SETTINGS_MAX_BYTES) return ["*"];
    const deny = (JSON.parse(readFileSync(file, "utf8")) as { permissions?: { deny?: unknown } } | null)?.permissions?.deny;
    return deny === undefined ? [] : Array.isArray(deny) ? deny : ["*"];
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? [] : ["*"];
  }
}

/** Every settings file whose deny list a turn launched in `cwd` could apply, more than the CLI reads rather than fewer:
 * the project files of that folder and each folder above it, the person's own, and the managed policy with its drop-ins. */
export function settingsDenyFiles(cwd: string, env: NodeJS.ProcessEnv, managed: readonly string[] = claudeManagedPolicyFiles()): string[] {
  const files: string[] = [];
  for (let folder = resolve(cwd); ; folder = dirname(folder)) {
    files.push(join(folder, ".claude", "settings.json"), join(folder, ".claude", "settings.local.json"));
    if (dirname(folder) === folder) break;
  }
  const home = env.HOME || env.USERPROFILE || homedir();
  files.push(join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "settings.json"));
  for (const policy of managed) {
    files.push(policy);
    const dropIns = join(dirname(policy), "managed-settings.d");
    try {
      files.push(...readdirSync(dropIns).filter((name) => name.endsWith(".json")).sort().map((name) => join(dropIns, name)));
    } catch {
    }
  }
  return files;
}

export function unusableBuiltIns(turn: { isolated: boolean; listsTools: boolean; guest: boolean; askUser?: boolean; configured?: readonly string[]; cwd?: string; env?: NodeJS.ProcessEnv; managed?: readonly string[] }): readonly string[] {
  if (!turn.isolated || turn.listsTools || turn.guest) return [];
  const askUser = turn.askUser && !mayDenyAskUser(turn.configured)
    && !settingsDenyFiles(turn.cwd ?? process.cwd(), turn.env ?? process.env, turn.managed).some((file) => mayDenyAskUser(denyList(file)));
  return askUser ? [...BUILT_INS_NO_BOT_CAN_USE, ...BUILT_INS_ASK_USER_REPLACES] : BUILT_INS_NO_BOT_CAN_USE;
}

/** A deny rule per native skill this bot switched off: Claude Code then refuses that skill both as a tool call and as a typed /name. */
export function claudeDisabledNativeSkillRules(botId: string | undefined): string[] {
  return botId ? disabledNativeSkillNames(botId).map((name) => `Skill(${name})`) : [];
}
