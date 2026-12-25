import { Editor } from "../../terminal/editor.ts";
import { FACE_WIDTH } from "../../terminal/faces.ts";
import type { Key } from "../../terminal/keys.ts";
import { clip, fit, lineWidth, pad, restyle, span, type Line } from "../../terminal/style.ts";
import type { Theme } from "../../terminal/theme.ts";
import type { Workspace } from "../workspace.ts";
import { ago } from "../view.ts";
import { faceOf, panel } from "./draw.ts";
import { everywhere, sidebarRows, type LastOpen, type Listed, type Place } from "./places.ts";

const MOST_ROWS = 10;
const WIDEST = 76;

/** How well a name fits what was typed: 0 begins with it, 1 has a word that does, 2 has it inside, else none. */
function fits(name: string, typed: string): number | undefined {
  const at = name.toLowerCase().indexOf(typed);
  if (at <= 0) return at < 0 ? undefined : 0;
  return name.toLowerCase().split(/[^\p{L}\p{N}]+/u).some((word) => word.startsWith(typed)) ? 1 : 2;
}

/** The bots and rooms whose name fits, then the conversations whose title does; everything, newest first, before a letter is typed. */
export function found(work: Workspace, typed: string, now: number, last?: LastOpen): Listed[] {
  const wanted = typed.trim().toLowerCase();
  const chats = everywhere(work, now);
  if (!wanted) return chats;
  const owners = sidebarRows(work, undefined, now, last).flatMap((row) => (row.kind === "listed" ? [row.listed] : []));
  const ranked = (all: readonly Listed[], name: (one: Listed) => string) =>
    all.flatMap((one) => { const rank = fits(name(one), wanted); return rank === undefined ? [] : [{ one, rank }]; }).sort((a, b) => a.rank - b.rank).map(({ one }) => one);
  const named = ranked(owners, (one) => one.name);
  return [...named, ...ranked(chats, (one) => `${one.name} ${one.about}`).filter((one) => !named.some(({ place }) => place.threadId === one.place.threadId))];
}

/** Jumps to a bot, a room or a conversation by a few letters of its name. */
export class Switcher {
  readonly typed = new Editor();
  private at = 0;
  private readonly work: Workspace;
  private readonly from: Place | undefined;
  private readonly last: LastOpen;

  constructor(work: Workspace, from: Place | undefined, last: LastOpen) {
    this.work = work;
    this.from = from;
    this.last = last;
  }

  private rows(now: number): Listed[] {
    return found(this.work, this.typed.text, now, this.last).filter((one) => !this.typed.empty || one.place.threadId !== this.from?.threadId);
  }

  /** The place that was chosen, or whether the key meant something here. */
  key(key: Key, now: number): Place | boolean {
    const rows = this.rows(now);
    this.at = Math.max(0, Math.min(this.at, rows.length - 1));
    const step = key.name === "up" || (key.ctrl && key.name === "p") ? -1 : key.name === "down" || key.name === "tab" || (key.ctrl && key.name === "n") ? 1 : 0;
    if (step) {
      this.at = rows.length ? (this.at + (key.shift ? -step : step) + rows.length) % rows.length : 0;
      return true;
    }
    if (key.name === "enter") return rows[this.at]?.place ?? true;
    if (!this.typed.key(key)) return false;
    this.at = 0;
    return true;
  }

  /** The panel, and where in it the person types. */
  draw(columns: number, height: number, theme: Theme, now: number, tick: number): { lines: Line[]; width: number; cursor: { row: number; column: number } } {
    const width = Math.min(WIDEST, columns - 4);
    const inside = width - 4;
    const rows = this.rows(now);
    const most = Math.max(1, Math.min(MOST_ROWS, height - 8));
    const from = Math.max(0, Math.min(rows.length - most, this.at - Math.floor(most / 2)));
    const shown = rows.slice(from, from + most);
    const names = Math.min(24, Math.max(0, ...shown.map((one) => lineWidth([span(one.kind === "chat" ? one.about : one.name)]))));
    const lead = "Go to ";
    const lines = shown.map((one, index): Line => {
      const here = from + index === this.at;
      const chat = one.kind === "chat";
      const when = one.at ? ago(one.at, now) : "";
      const again = chat && index > 0 && shown[index - 1]!.place.owner === one.place.owner;
      const line: Line = [span(" "), ...(again ? [span(" ".repeat(FACE_WIDTH))] : faceOf(one, tick)), span(" "), ...fit([span(chat ? one.about : one.name, again ? theme.muted : theme.strong)], names), span("  "),
        ...fit([span(chat ? one.name : one.about, chat ? undefined : theme.muted)], Math.max(4, inside - names - 10 - when.length)), span("  "), span(when, theme.muted)];
      const known = theme.selected.bg !== undefined;
      return here ? known ? restyle(pad(clip(line, inside), inside), theme.selected) : [span("›", theme.accent), ...clip(line, inside).slice(1)] : clip(line, inside);
    });
    const field = this.typed.empty ? [span("a bot, a group chat or a conversation", theme.muted)] : [span(this.typed.text)];
    return {
      lines: panel([[span(lead, theme.muted), ...field], [], ...(lines.length ? lines : [[span(" Nothing by that name", theme.muted)]])], width, theme),
      width, cursor: { row: 1, column: 2 + lead.length + this.typed.cursor(1_000).column },
    };
  }
}
