import { blankCode, offersSkillCommand } from "../../shared/skill-command";
import type { SessionSlashCommand } from "../../shared/runtime-events";
import { t } from "./i18n";

/** A command that acts on the conversation itself instead of sending a message. */
export type ComposerThreadCommand = "archive" | "delete" | "compact" | "context" | "new";

export type ComposerSlashCommandId = "goal" | "schedule" | "setup" | "swarm" | "fork" | "btw" | "refine" | "chat" | ComposerThreadCommand;

export type ComposerSlashCommand =
  | { kind: "command"; id: ComposerSlashCommandId; label: `/${ComposerSlashCommandId}`; description: string; aliases?: readonly string[] }
  | { kind: "skill"; id: string; label: `/${string}`; description: string }
  | { kind: "session"; id: string; label: `/${string}`; description: string; hint?: string };

export interface SlashSkill {
  name: string;
  description: string;
}

export function skillSlashCommands(skills: readonly SlashSkill[]): ComposerSlashCommand[] {
  return skills
    .filter((skill) => offersSkillCommand(skill.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((skill) => ({ kind: "skill", id: skill.name, label: `/${skill.name}`, description: skill.description }));
}

export function sessionSlashCommands(commands: readonly SessionSlashCommand[]): ComposerSlashCommand[] {
  return commands.map((command) => ({
    kind: "session",
    id: command.name,
    label: `/${command.name}`,
    description: command.description,
    ...(command.input?.hint ? { hint: command.input.hint } : {}),
  }));
}

export function slashCommandMatches(command: ComposerSlashCommand, query: string): boolean {
  const needle = query.toLowerCase();
  const id = command.id.toLowerCase();
  return !needle || id.startsWith(needle) ||
    ((command.kind === "skill" || command.kind === "session") && id.split(/[-_:]/).some((word) => word.startsWith(needle))) ||
    command.description.toLowerCase().includes(needle) ||
    (command.kind === "command" && Boolean(command.aliases?.some((alias) => alias.toLowerCase().startsWith(needle))));
}

export interface AssembleComposerSlashInput {
  query: string;
  atStart: boolean;
  inGroup: boolean;
  isDm: boolean;
  supportsAgents: boolean;
  canFork: boolean;
  canSide: boolean;
  canRefine: boolean;
  threadCommands: readonly ComposerSlashCommand[];
  chatCommand?: ComposerSlashCommand | null;
  skills: readonly SlashSkill[];
  sessionCommands?: readonly SessionSlashCommand[];
}

function orderSection(items: readonly ComposerSlashCommand[], query: string): ComposerSlashCommand[] {
  const matched = items.filter((command) => slashCommandMatches(command, query));
  const needle = query.toLowerCase();
  if (!needle) return matched;
  return matched.sort((a, b) => Number(b.id.toLowerCase() === needle) - Number(a.id.toLowerCase() === needle));
}

export function initialSlashCommandIndex(candidates: readonly ComposerSlashCommand[], query: string): number {
  const needle = query.toLowerCase();
  if (!needle || candidates.length === 0) return 0;
  const exactId = candidates.findIndex((command) => command.id.toLowerCase() === needle);
  if (exactId >= 0) return exactId;
  const exactAlias = candidates.findIndex(
    (command) => command.kind === "command" && Boolean(command.aliases?.some((alias) => alias.toLowerCase() === needle)),
  );
  return exactAlias >= 0 ? exactAlias : 0;
}

export function assembleComposerSlashCommands(input: AssembleComposerSlashInput): ComposerSlashCommand[] {
  const builtIns: ComposerSlashCommand[] = [];
  if (input.atStart) {
    if (!input.isDm) builtIns.push({
      kind: "command",
      id: "goal",
      label: "/goal",
      description: t(input.inGroup ? "composer.command.goalDesc" : "composer.command.goalBotDesc"),
    });
    if (input.inGroup && !input.isDm) builtIns.push({
      kind: "command",
      id: "schedule",
      label: "/schedule",
      description: t("composer.command.scheduleDesc"),
    });
    if (!input.inGroup && input.supportsAgents) builtIns.push(
      { kind: "command", id: "setup", label: "/setup", description: t("composer.command.setupDesc") },
      { kind: "command", id: "swarm", label: "/swarm", description: t("composer.command.burstDesc") },
    );
    if (input.canFork) builtIns.push({ kind: "command", id: "fork", label: "/fork", description: t("composer.command.forkDesc") });
    if (input.canSide) builtIns.push({
      kind: "command",
      id: "btw",
      label: "/btw",
      description: t("composer.command.btwDesc"),
      aliases: SIDE_QUESTION_ALIASES,
    });
    if (input.canRefine) builtIns.push({ kind: "command", id: "refine", label: "/refine", description: t("chat.reviewNow") });
    if (input.threadCommands.length) builtIns.push(...input.threadCommands);
  }
  if (input.chatCommand) builtIns.push(input.chatCommand);

  const builtInIds = new Set(builtIns.map((command) => command.id.toLowerCase()));
  const skillRows = skillSlashCommands(input.skills).filter((command) => !builtInIds.has(command.id.toLowerCase()));

  let sessionRows: ComposerSlashCommand[] = [];
  if (!input.inGroup && input.atStart && input.sessionCommands?.length) {
    const reserved = new Set<string>(builtInIds);
    for (const command of builtIns) {
      if (command.kind === "command" && command.aliases) {
        for (const alias of command.aliases) reserved.add(alias.toLowerCase());
      }
      if (command.id === "swarm") reserved.add("burst");
    }
    // `/new` and `/chat` are intercepted by the composer in every 1:1 chat even when not listed.
    reserved.add("new");
    reserved.add("chat");
    for (const skill of skillRows) reserved.add(skill.id.toLowerCase());
    sessionRows = sessionSlashCommands(input.sessionCommands).filter((command) => !reserved.has(command.id.toLowerCase()));
  }

  return [
    ...orderSection(builtIns, input.query),
    ...orderSection(skillRows, input.query),
    ...orderSection(sessionRows, input.query),
  ];
}

export interface ComposerSlashTrigger {
  query: string;
  start: number;
  end: number;
}

export function composerSlashTrigger(text: string, caretInput: number): ComposerSlashTrigger | null {
  const caret = Math.max(0, Math.min(text.length, Math.floor(caretInput)));
  const prefix = text.slice(0, caret);
  const match = /(?:^|\s)\/([\p{L}\p{N}\p{M}_:-]*)$/u.exec(prefix);
  if (!match) return null;
  const query = match[1] ?? "";
  const start = caret - query.length - 1;
  return blankCode(text)[start] === "/" ? { query, start, end: caret } : null;
}

export function goalTextFromComposer(text: string): string | null {
  const match = /^\/goal(?:\s+([\s\S]*))?$/i.exec(text);
  return match ? (match[1] ?? "").trimStart() : null;
}

export function scheduleTextFromComposer(text: string): string | null {
  const match = /^\/schedule(?:\s+([\s\S]*))?$/i.exec(text);
  return match ? (match[1] ?? "").trim() : null;
}

export const SIDE_QUESTION_ALIASES = ["byb"] as const;

/** The question after `/btw` (or `/byb`), "" for the bare command; null when the text is not one. */
export function sideQuestionFromComposer(text: string): string | null {
  const match = /^\/(?:btw|byb)(?:\s+([\s\S]*))?$/i.exec(text);
  return match ? (match[1] ?? "").trim() : null;
}

export function threadCommandFromComposer(text: string): ComposerThreadCommand | null {
  const match = /^\/(archive|delete|compact|context)\s*$/i.exec(text);
  if (match) return match[1]!.toLowerCase() as ComposerThreadCommand;
  return /^\/new(?:\s|$)/i.test(text.trim()) ? "new" : null;
}

/** The first message after `/new`, or empty when the command only opens a blank thread. */
export function newThreadPrompt(text: string): string {
  return (/^\/new(?:\s+([\s\S]*))?$/i.exec(text.trim())?.[1] ?? "").trim();
}

/** The text a picked built-in leaves in the composer; /goal only flips the composer's mode. */
export function builtInCommandText(id: ComposerSlashCommandId): string {
  return id === "goal" ? "" : `/${id} `;
}

export function replaceComposerSlashTrigger(
  text: string,
  trigger: ComposerSlashTrigger,
  replacement: string,
): { text: string; caret: number } {
  const next = `${text.slice(0, trigger.start)}${replacement}${text.slice(trigger.end)}`;
  return { text: next, caret: trigger.start + replacement.length };
}
