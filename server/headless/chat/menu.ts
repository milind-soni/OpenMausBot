import { isMentionBoundary } from "../../../shared/mention-boundary.ts";
import { blankCode, offersSkillCommand } from "../../../shared/skill-command.ts";
import type { Key } from "../../terminal/keys.ts";
import { fit, lineWidth, span, type Line } from "../../terminal/style.ts";
import type { Theme } from "../../terminal/theme.ts";
import type { HeadlessClient } from "../client.ts";
import type { Workspace } from "../workspace.ts";
import { COMMANDS, type Command } from "./commands.ts";
import type { Draft } from "./draft.ts";
import { around, choiceLine, faceOf, panel } from "./draw.ts";
import { isNew, listed, type Listed, type Place } from "./places.ts";

const MOST_ROWS = 10;
const LONGEST_NAME = 24;
/** A skill added in the app is offered here after this. */
const SKILLS_MS = 60_000;

export interface Skill { name: string; about: string }

/** The skills a bot runs as /name; of a room, those all its bots have. */
export class Skills {
  private readonly client: HeadlessClient;
  private readonly work: Workspace;
  private readonly changed: () => void;
  private readonly known = new Map<string, { at: number; list: readonly Skill[] }>();

  constructor(client: HeadlessClient, work: Workspace, changed: () => void) {
    this.client = client;
    this.work = work;
    this.changed = changed;
  }

  of(place: Place, now: number): readonly Skill[] {
    const known = this.known.get(place.threadId);
    if (!known || now - known.at > SKILLS_MS) {
      const entry = { at: now, list: known?.list ?? [] };
      this.known.set(place.threadId, entry);
      const bots: string[] = place.room ? this.work.rooms.find((room) => room.id === place.owner)?.memberIds ?? [] : [place.owner];
      void Promise.all(bots.map((bot) => this.read(bot, place))).then(([first = [], ...rest]) => {
        entry.list = first.filter(({ name }) => rest.every((list) => list.some((skill) => skill.name === name)));
        this.changed();
      });
    }
    return this.known.get(place.threadId)!.list;
  }

  private async read(bot: string, place: Place): Promise<Skill[]> {
    const { skills = [] } = await this.client.json<{ skills?: Array<{ name: string; description?: string; enabled?: boolean }> }>(
      `/api/bots/${encodeURIComponent(bot)}/skills${isNew(place) ? "" : `?threadId=${encodeURIComponent(place.threadId)}`}`).catch(() => ({ skills: [] }));
    return skills.filter(({ name, enabled }) => enabled === true && offersSkillCommand(name)).map(({ name, description = "" }) => ({ name, about: description })).sort((a, b) => a.name.localeCompare(b.name));
  }
}

export type Choice =
  | { kind: "command"; command: Command }
  | { kind: "skill"; skill: Skill }
  | { kind: "bot"; listed: Listed }
  | { kind: "everyone" };

interface Trigger { sign: "/" | "@"; from: number; typed: string }

/** The / or @ the person is typing after, and what they typed so far. */
export function triggerIn(text: string, at: number): Trigger | null {
  const before = text.slice(0, at);
  const command = /(?:^|\s)\/([\p{L}\p{N}\p{M}-]*)$/u.exec(before);
  if (command) {
    const from = at - command[1]!.length - 1;
    return blankCode(text)[from] === "/" ? { sign: "/", from, typed: command[1]!.toLowerCase() } : null;
  }
  const from = before.lastIndexOf("@");
  const typed = before.slice(from + 1);
  if (from < 0 || typed.length > LONGEST_NAME || typed.includes("\n") || !isMentionBoundary(before, from) || blankCode(text)[from] !== "@") return null;
  return { sign: "@", from, typed: typed.toLowerCase() };
}

/** 0 when it begins with what was typed, 1 when one of its words does. */
const fits = (name: string, typed: string): number | undefined => {
  const lower = name.toLowerCase();
  return lower.startsWith(typed) ? 0 : lower.split(/[\s._-]+/).some((word) => word.startsWith(typed)) ? 1 : undefined;
};

const ranked = <T>(all: readonly T[], names: (one: T) => readonly string[], typed: string): T[] => all
  .flatMap((one) => { const ranks = names(one).flatMap((name) => fits(name, typed) ?? []); return ranks.length ? [{ one, rank: Math.min(...ranks) }] : []; })
  .sort((a, b) => a.rank - b.rank).map(({ one }) => one);

/** What can follow a / or an @, under the person's fingers while they type. */
export class Menu {
  private readonly work: Workspace;
  private readonly skills: Skills;
  private at = 0;
  /** What the list was for when a row was last chosen. */
  private seen = "";
  /** Where it was closed: it stays so until another / or @. */
  private closed: string | undefined;

  constructor(work: Workspace, skills: Skills) {
    this.work = work;
    this.skills = skills;
  }

  private open(draft: Draft, place: Place, now: number): { trigger: Trigger; choices: Choice[] } | null {
    const trigger = triggerIn(draft.editor.text, draft.editor.at);
    if (!trigger) this.closed = undefined;
    if (!trigger || this.closed === `${place.threadId} ${trigger.sign}${trigger.from}`) return null;
    const choices = trigger.sign === "/" ? this.commands(place, trigger, now) : this.names(place, trigger);
    // A name that is written whole needs no list.
    if (!choices.length || (trigger.typed.endsWith(" ") && trigger.sign === "@" && choices.some((one) => one.kind === "bot" && one.listed.name.toLowerCase() === trigger.typed.trim()))) return null;
    const seen = `${place.threadId} ${trigger.sign}${trigger.from} ${trigger.typed}`;
    if (seen !== this.seen) this.at = 0;
    this.seen = seen;
    this.at = Math.min(this.at, choices.length - 1);
    return { trigger, choices };
  }

  private commands(place: Place, { from, typed }: Trigger, now: number): Choice[] {
    const own = from > 0 ? [] : ranked(COMMANDS.filter((command) => !(place.room && command.bots)), (command) => [command.name, ...(typed ? command.aliases ?? [] : [])], typed);
    return [...own.map((command): Choice => ({ kind: "command", command })), ...ranked(this.skills.of(place, now), (skill) => [skill.name], typed).map((skill): Choice => ({ kind: "skill", skill }))];
  }

  private names(place: Place, { typed }: Trigger): Choice[] {
    const room = place.room ? this.work.rooms.find((one) => one.id === place.owner) : undefined;
    const bots = this.work.bots.filter((bot) => !bot.hidden && (room ? room.memberIds?.includes(bot.id) : bot.id !== place.owner));
    const found = ranked(bots, (bot) => [String(bot.name)], typed.trimEnd()).map((bot): Choice => ({ kind: "bot", listed: listed(this.work, bot, false) }));
    return room && "everyone".startsWith(typed) ? [...found, { kind: "everyone" }] : found;
  }

  /** What the list on the screen is of. */
  shows(draft: Draft, place: Place, now: number): "commands" | "names" | null {
    const open = this.open(draft, place, now);
    return open && (open.trigger.sign === "/" ? "commands" : "names");
  }

  /** What was chosen, or whether the key meant something to the list. */
  key(key: Key, draft: Draft, place: Place, now: number): { choice: Choice; from: number; run: boolean } | boolean {
    const open = this.open(draft, place, now);
    if (!open) return false;
    const { trigger, choices } = open;
    const by = key.name === "up" || (key.ctrl && key.name === "p") ? -1 : key.name === "down" || (key.ctrl && key.name === "n") ? 1 : 0;
    if (by && !key.alt && !key.shift) {
      this.at = (this.at + by + choices.length) % choices.length;
      return true;
    }
    if (key.name === "escape") {
      this.closed = `${place.threadId} ${trigger.sign}${trigger.from}`;
      return true;
    }
    const run = key.name === "enter" && !key.alt && !key.shift && !key.ctrl;
    return run || (key.name === "tab" && !key.shift) ? { choice: choices[this.at]!, from: trigger.from, run } : false;
  }

  draw(draft: Draft, place: Place, columns: number, theme: Theme, now: number, tick: number, most = MOST_ROWS): Line[] {
    const open = most > 0 ? this.open(draft, place, now) : null;
    if (!open) return [];
    const { choices } = open;
    const inside = columns - 4;
    const from = around(choices.length, this.at, Math.min(most, MOST_ROWS));
    const shown = choices.slice(from, from + Math.min(most, MOST_ROWS));
    const names = Math.min(LONGEST_NAME, Math.max(...shown.map((one) => lineWidth([span(nameOf(one))]))));
    return panel(shown.map((one, index) => choiceLine([span("  "), ...(one.kind === "bot" ? [...faceOf(one.listed, tick), span(" ")] : []), ...fit([span(nameOf(one), theme.strong)], names), span("  "), span(aboutOf(one), theme.muted)],
      from + index === this.at, inside, theme)), columns, theme);
  }
}

const nameOf = (choice: Choice): string =>
  (choice.kind === "command" ? `/${choice.command.name}` : choice.kind === "skill" ? `/${choice.skill.name}` : choice.kind === "bot" ? choice.listed.name : "everyone");
const aboutOf = (choice: Choice): string =>
  (choice.kind === "command" ? choice.command.about : choice.kind === "skill" ? choice.skill.about : choice.kind === "bot" ? choice.listed.about : "Everyone in this group chat");
