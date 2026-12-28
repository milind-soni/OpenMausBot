import { blankCode, offersSkillCommand } from "../../shared/skill-command";

/** A command that acts on the conversation itself instead of sending a message. */
export type ComposerThreadCommand = "archive" | "delete" | "compact" | "context" | "new";

export type ComposerSlashCommandId = "goal" | "schedule" | "setup" | "design" | "swarm" | "fork" | "btw" | "refine" | "chat" | ComposerThreadCommand;

export type ComposerSlashCommand =
  | { kind: "command"; id: ComposerSlashCommandId; label: `/${ComposerSlashCommandId}`; description: string; aliases?: readonly string[] }
  | { kind: "skill"; id: string; label: `/${string}`; description: string };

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

export function slashCommandMatches(command: ComposerSlashCommand, query: string): boolean {
  const needle = query.toLowerCase();
  return !needle || command.id.startsWith(needle) ||
    (command.kind === "skill" && command.id.split("-").some((word) => word.startsWith(needle))) ||
    command.description.toLowerCase().includes(needle) ||
    (command.kind === "command" && Boolean(command.aliases?.some((alias) => alias.startsWith(needle))));
}

export interface ComposerSlashTrigger {
  query: string;
  start: number;
  end: number;
}

export function composerSlashTrigger(text: string, caretInput: number): ComposerSlashTrigger | null {
  const caret = Math.max(0, Math.min(text.length, Math.floor(caretInput)));
  const prefix = text.slice(0, caret);
  const match = /(?:^|\s)\/([\p{L}\p{N}\p{M}-]*)$/u.exec(prefix);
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
