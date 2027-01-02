import type { OptionCardData } from "../../../shared/wire.ts";
import { COMMAND_SUMMARY_MAX, previewIsPartial } from "../../tool-summary.ts";
import { highlight } from "../../terminal/highlight.ts";
import type { Key } from "../../terminal/keys.ts";
import { fit, hang, lineWidth, restyle, span, type Line } from "../../terminal/style.ts";
import { plainLines, spelledCommand, spelledOut, textWidth } from "../../terminal/text.ts";
import type { Theme } from "../../terminal/theme.ts";
import { cardTitle, detailsOf, type Detail } from "../card-words.ts";
import { cardHead, cardPanel, indented, indentOf, type Card, type CardKey, type CardLook, type Said } from "./card.ts";
import { ends } from "./draw.ts";
import { Reader } from "./reader.ts";

/** Rows of what it is about before the person turns to it. */
const GLANCE = 8;
const LONGEST_NAME = 20;
const RUNS_COMMANDS = new Set(["Bash", "shell"]);
const REASON = "\nReason: ";

/** The server keeps no more than this of what a tool is given, and does not say that there was more.
 * Security invariant: the bot may write anything in there, a reason too, so only the place of the server's own counts. */
const cutShort = ({ subtitle, tool, commandAllowlist, outboundRequest, yourComputer }: OptionCardData): boolean =>
  Boolean(tool) && !commandAllowlist && !outboundRequest && !yourComputer
  && (subtitle.length === COMMAND_SUMMARY_MAX || subtitle.startsWith(REASON, COMMAND_SUMMARY_MAX));

/** Everything a yes lets happen. */
function wholeOf({ title, subtitle, commandAllowlist, yourComputer }: OptionCardData): string {
  if (yourComputer) return `${title}\n${subtitle}`;
  if (!commandAllowlist) return subtitle;
  const reason = subtitle.indexOf(REASON);
  return commandAllowlist.command + (reason < 0 ? "" : subtitle.slice(reason));
}

function detailLines(details: readonly Detail[], columns: number, theme: Theme): Line[] {
  const longest = Math.max(0, ...details.map(({ name = "" }) => textWidth(name)));
  const beside = longest <= LONGEST_NAME;
  const under = [span(" ".repeat(beside && longest ? longest + 2 : 2))];
  return details.flatMap(({ name, text }) => {
    const lines = plainLines(spelledOut(text));
    if (name === undefined) return lines.flatMap((line) => hang([], [], [span(line)], columns));
    const label = span(plainLines(spelledOut(name)).join(" "), theme.muted);
    if (!beside) return [...hang([], [], [label], columns), ...lines.flatMap((line) => hang(under, under, [span(line)], columns))];
    return lines.flatMap((line, at) => hang(at === 0 ? [...fit([label], longest), span("  ")] : under, under, [span(line)], columns));
  });
}

/** A bot asks leave to do something. Nothing is chosen until the person chooses, and a yes waits until all of it was on the screen. */
export class Approval implements Card {
  readonly kind = "approval";
  readonly takesWords = false;
  readonly choices = true;
  readonly requestId: string;
  resize: Card["resize"];
  sending: Said["behavior"] | undefined;
  private readonly card: OptionCardData;
  private readonly cut: boolean;
  private readonly reader = new Reader();
  private turned = false;
  /** It was on the screen since the person turned to it. */
  private display: "hidden" | "pending" | "painted" = "hidden";
  private chosen: "allow" | "deny" | undefined;
  private laid: { key: string; rows: Line[] } | undefined;

  constructor(card: OptionCardData, exact: OptionCardData) {
    this.card = card;
    this.requestId = String(exact.requestId);
    // Security invariant: a bot can write anything so that it looks like a secret, and what is left out as one still runs.
    this.cut = cutShort(exact) || previewIsPartial(wholeOf(card));
  }

  get focused(): boolean {
    return this.turned;
  }

  set focused(to: boolean) {
    if (to !== this.turned) this.invalidate();
    this.turned = to;
    this.chosen = undefined;
  }

  invalidate(): void {
    this.display = "hidden";
  }

  painted(): void {
    if (this.display !== "pending") return;
    this.reader.markRead();
    this.display = "painted";
  }

  key(key: Key): CardKey {
    const letter = key.ctrl || key.alt ? "" : key.name.toLowerCase();
    if (key.name === "enter") return this.decide(this.chosen, key);
    if (letter === "y" || letter === "n") return this.decide(letter === "y" ? "allow" : "deny", key);
    const painted = this.display === "painted";
    this.invalidate();
    switch (key.name) {
      case "escape": case "tab": return "back";
      case "up": this.reader.scroll(-1); return "taken";
      case "down": this.reader.scroll(1); return "taken";
      case "pageup": this.reader.page(-1); return "taken";
      case "pagedown": case " ": this.reader.page(1); return "taken";
      case "left": case "right":
        if (painted) this.chosen = key.name === "right" && this.chosen ? "deny" : "allow";
        return "taken";
      default:
    }
    return key.text === undefined ? "taken" : "typing";
  }

  private decide(to: "allow" | "deny" | undefined, key: Key): CardKey {
    if (!to || this.sending || !key.alone || this.display !== "painted" || (to === "allow" && !this.reader.whole)) return "taken";
    return to === "allow" ? { behavior: to } : { behavior: to, message: "Denied by the user." };
  }

  words(): "taken" {
    return "taken";
  }

  private rows(columns: number, theme: Theme): Line[] {
    const key = `${columns} ${JSON.stringify(theme.syntax)}`;
    if (this.laid?.key !== key) {
      const whole = wholeOf(this.card);
      const command = RUNS_COMMANDS.has(this.card.tool ?? "");
      this.laid = { key, rows: command ? plainLines(spelledCommand(whole)).flatMap((line) => hang([], [], highlight(line, "sh", theme), columns)) : detailLines(detailsOf(whole), columns, theme) };
    }
    return this.laid.rows;
  }

  draw(look: CardLook): Line[] {
    this.invalidate();
    const { columns, theme, tight, most, name } = look;
    const indent = indentOf(columns);
    const inside = columns - 4 - indent;
    const head = cardHead(cardTitle(this.card, name), look);
    const rows = this.rows(inside, theme);
    const gap: Line[] = tight ? [] : [[]];
    const said = [...(this.card.held ? hang([], [], [span(this.card.held, theme.muted)], inside) : []),
      ...(this.cut ? hang([], [], [span("There may be more than is shown here.", theme.warn)], inside) : [])];
    const notes = said.length ? [...gap, ...said] : [];
    const [edges, choice] = [tight ? 0 : 2, 1];
    const room = Math.min(most - edges - head.length - notes.length - 2 * gap.length - choice, this.turned ? Infinity : GLANCE);
    const height = Math.min(rows.length, room);
    if (height <= 0) {
      this.resize = "taller";
      this.chosen = undefined;
      return [];
    }
    const shown = this.reader.show(rows, height);
    const { above, below } = this.reader.hidden;
    const more = below ? `  ↓ ${below} more` : above ? `  ↑ ${above} above` : "";
    // The y stands under the first letter of the text.
    const lead = Math.max(0, indent - 1);
    const choices = this.choice(theme, false);
    const scroll = more ? [span(more, theme.muted)] : [];
    const width = columns - 4 - lead;
    this.resize = !this.sending && lineWidth(choices) + lineWidth(scroll) > width ? "wider" : undefined;
    if (this.resize) this.chosen = undefined;
    const row = this.turned && !this.resize ? choices : this.choice(theme, true);
    const panel = cardPanel([...head, ...[...gap, ...shown, ...notes, ...gap].map((line) => indented(line, indent)),
      indented(ends(row, scroll, width), lead)], look);
    if (this.turned && !this.sending && !this.resize && panel.length <= most) this.display = "pending";
    return panel;
  }

  private choice(theme: Theme, quiet: boolean): Line {
    if (this.sending) return [span(this.sending === "allow" ? "Approving…" : "Declining…", theme.muted)];
    const one = (to: "allow" | "deny", key: string, words: string): Line => {
      const line = [span(` ${quiet ? "" : key} `, quiet ? theme.muted : theme.accent), span(`${words} `, quiet ? theme.muted : theme.strong)];
      return this.chosen === to ? restyle(line, theme.selected) : line;
    };
    return [...one("allow", "y", "Approve"), span("  "), ...one("deny", "n", "Decline")];
  }

  hints(): Array<[string, string]> {
    if (!this.turned) return [["Tab", "answer"]];
    if (this.display === "hidden") return [["Esc", "back"]];
    return this.reader.completes ? [["y", "approve"], ["n", "decline"], ["Esc", "back"]] : [["↓", "read the rest to approve"], ["n", "decline"], ["Esc", "back"]];
  }

  placeholder(): string {
    return this.resize ? `Make this window ${this.resize}` : "Press Tab, then y to approve or n to decline";
  }
}
