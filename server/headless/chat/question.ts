import { formatQuestionAnswers, type AskQuestion } from "../../../shared/ask-question.ts";
import type { OptionCardData } from "../../../shared/wire.ts";
import type { Key } from "../../terminal/keys.ts";
import { fit, hang, lineWidth, span, type Line } from "../../terminal/style.ts";
import { oneLineOf, plainLines, textWidth } from "../../terminal/text.ts";
import type { Theme } from "../../terminal/theme.ts";
import { cardTitle } from "../card-words.ts";
import { cardHead, cardPanel, indented, indentOf, type Card, type CardKey, type CardLook, type Said } from "./card.ts";
import { choiceLine } from "./draw.ts";
import { Reader } from "./reader.ts";

const LONGEST_LABEL = 28;

/** What the person chose or wrote for one question. */
interface Given { picked: Set<number>; words: string }
type Row = { kind: "option"; at: number } | { kind: "words" } | { kind: "decline" };

const questionsOf = (card: OptionCardData): readonly AskQuestion[] => card.questionRequest?.questions
  ?? [{ question: card.subtitle || card.title, options: card.options.map((label) => ({ label })), ...(card.fixedOptions && card.options.length ? { custom: false as const } : {}) }];

/** A bot asks one or more questions, each with answers to choose from, room for one's own words, or both. */
export class Question implements Card {
  readonly kind = "question";
  readonly requestId: string;
  sending: Said["behavior"] | undefined;
  private readonly card: OptionCardData;
  /** The card as the server has it: an answer goes back under its exact words. */
  private readonly exact: OptionCardData;
  private readonly questions: readonly AskQuestion[];
  private readonly given: Given[];
  private readonly reader = new Reader();
  private turned = false;
  private drawn = false;
  /** Which question shows; past the last one, all the answers do. */
  private page = 0;
  private at = 0;
  /** The row it is on has to show again. */
  private moved = false;

  constructor(card: OptionCardData, exact: OptionCardData) {
    this.card = card;
    this.exact = exact;
    this.requestId = String(exact.requestId);
    this.questions = questionsOf(card);
    this.given = this.questions.map(() => ({ picked: new Set(), words: "" }));
  }

  get focused(): boolean {
    return this.turned;
  }

  set focused(to: boolean) {
    if (to !== this.turned) this.drawn = false;
    this.turned = to;
  }

  get resize(): Card["resize"] {
    return this.drawn ? undefined : "taller";
  }

  private get question(): AskQuestion | undefined {
    return this.questions[this.page];
  }

  get takesWords(): boolean {
    return this.question !== undefined && this.question.custom !== false;
  }

  get choices(): boolean {
    return this.rows.length > 0 || this.questions.length > 1;
  }

  private get rows(): Row[] {
    const { question } = this;
    if (!question) return [];
    const options = question.options.map((_, at): Row => ({ kind: "option", at }));
    return [...options, ...(options.length && this.takesWords ? [{ kind: "words" } as const] : []), ...(this.card.questionRequest?.declinable ? [{ kind: "decline" } as const] : [])];
  }

  private answered(at: number): boolean {
    return this.given[at]!.picked.size > 0 || this.given[at]!.words !== "";
  }

  private get complete(): boolean {
    return this.questions.some((_, at) => this.answered(at)) && this.questions.every((question, at) => question.optional || this.answered(at));
  }

  key(key: Key): CardKey {
    const { rows, question } = this;
    if (key.name === "escape" || key.name === "tab") return "back";
    if (key.name === "pageup" || key.name === "pagedown") {
      this.reader.page(key.name === "pageup" ? -1 : 1);
      return "taken";
    }
    if (key.name === "up" || key.name === "down") {
      this.at = rows.length ? (this.at + (key.name === "up" ? -1 : 1) + rows.length) % rows.length : 0;
      this.moved = true;
      return "taken";
    }
    if (key.name === "left" || key.name === "right") {
      if (this.questions.length > 1) this.turn(this.page + (key.name === "left" ? -1 : 1));
      return "taken";
    }
    const plain = !key.ctrl && !key.alt;
    if (plain && key.name === " " && question?.multiSelect && rows[this.at]?.kind === "option") return this.sure(key, () => this.choose(this.at));
    if (plain && key.name === "enter") return this.sure(key, () => this.enter());
    if (plain && /^[1-9]$/.test(key.name) && rows.length) return this.sure(key, () => this.choose(Number(key.name) - 1));
    return key.text === undefined ? "taken" : "typing";
  }

  /** Only a key that came by itself, once the card was drawn, chooses or sends. */
  private sure(key: Key, does: () => CardKey): CardKey {
    return key.alone && this.drawn && !this.sending ? does() : "taken";
  }

  /** Takes what is picked already, else the row it is on. */
  private enter(): CardKey {
    const { question, rows } = this;
    if (!question) return this.complete ? this.answer() : "taken";
    if (!question.multiSelect || rows[this.at]?.kind !== "option") return this.choose(this.at);
    if (!this.given[this.page]!.picked.size) this.choose(this.at);
    return this.next();
  }

  private choose(at: number): CardKey {
    const row = this.rows[at];
    if (!row) return "taken";
    this.at = at;
    if (row.kind === "decline") return { behavior: "deny" };
    if (row.kind === "words") return "words";
    const given = this.given[this.page]!;
    if (this.question!.multiSelect) {
      if (!given.picked.delete(row.at)) given.picked.add(row.at);
      return "taken";
    }
    given.picked = new Set([row.at]);
    given.words = "";
    return this.next();
  }

  private turn(to: number): void {
    this.page = Math.max(0, Math.min(this.questions.length, to));
    this.at = 0;
    this.reader.scroll(-Infinity);
  }

  /** On to the next question without an answer; a card with one question is answered. */
  private next(): CardKey {
    if (this.questions.length === 1) return this.answer();
    const open = this.questions.findIndex((_, at) => at > this.page && !this.answered(at));
    this.turn(open < 0 ? this.questions.length : open);
    return "taken";
  }

  words(text: string): Said | "taken" {
    if (!this.takesWords) return "taken";
    const given = this.given[this.page]!;
    given.words = text;
    if (!this.question!.multiSelect) given.picked = new Set();
    if (this.complete) return this.answer();
    this.next();
    return "taken";
  }

  private answer(): Said {
    const asked = questionsOf(this.exact);
    const answers = this.given.map(({ picked, words }, at) => [...[...picked].sort((a, b) => a - b).map((option) => asked[at]!.options[option]!.label), ...(words ? [words] : [])]);
    return { behavior: "answer", message: this.exact.questionRequest ? formatQuestionAnswers(asked, answers) : answers[0]![0]! };
  }

  draw(look: CardLook): Line[] {
    const { columns, theme, tight, most, name } = look;
    const indent = indentOf(columns);
    const inside = columns - 4 - indent;
    const many = this.questions.length > 1;
    const place = many && this.question ? `${this.page + 1} of ${this.questions.length}` : look.place;
    const head = cardHead(cardTitle(this.card, name), { ...look, place }, theme.muted);
    const { lines, chosen } = this.question ? this.asking(this.question, inside, theme) : { lines: this.overview(inside, theme), chosen: undefined };
    const gap: Line[] = tight ? [] : [[]];
    const room = most - (tight ? 0 : 2) - head.length - gap.length;
    const height = lines.length <= room ? lines.length : room - 1;
    this.drawn = height > 0;
    if (!this.drawn) return [];
    const shown = this.reader.show(lines, height, this.moved ? chosen : undefined, "keep");
    this.moved = false;
    const { above, below } = this.reader.hidden;
    return cardPanel([...head, ...[...gap, ...shown, ...(lines.length > height ? [[span(below ? `↓ ${below} more` : `↑ ${above} above`, theme.muted)]] : [])].map((line) => indented(line, indent))], look);
  }

  private asking(question: AskQuestion, columns: number, theme: Theme): { lines: Line[]; chosen: { from: number; to: number } | undefined } {
    const { rows } = this;
    const { picked, words } = this.given[this.page]!;
    const lines = plainLines(question.question).flatMap((line) => hang([], [], [span(line, theme.strong)], columns));
    const longest = Math.max(0, ...question.options.map(({ label }) => textWidth(oneLineOf(label))));
    let chosen: { from: number; to: number } | undefined;
    if (rows.length) lines.push([]);
    rows.forEach((row, at) => {
      const here = this.turned && at === this.at;
      const mark = row.kind === "option" && picked.has(row.at) ? "✓" : " ";
      const lead: Line = [span(` ${mark}`, theme.good), span(at < 9 ? `${at + 1}  ` : "   ", theme.muted)];
      const under: Line = [span(" ".repeat(lineWidth(lead)))];
      const own = this.option(row, question, words);
      const about = own.about ? [span(own.about, theme.muted)] : [];
      const beside = longest <= LONGEST_LABEL && about.length > 0;
      const drawn = beside
        ? hang([...lead, ...fit([own.label], longest), span("  ")], [span(" ".repeat(lineWidth(lead) + longest + 2))], about, columns)
        : [...hang(lead, under, [own.label], columns), ...(about.length ? hang(under, under, about, columns) : [])];
      if (at === this.at) chosen = { from: lines.length, to: lines.length + drawn.length };
      lines.push(...drawn.map((line, index) => (here && (index === 0 || theme.selected.bg !== undefined) ? choiceLine(line, true, columns, theme) : line)));
    });
    return { lines, chosen };
  }

  private option(row: Row, { options }: AskQuestion, words: string): { label: { text: string; style?: Line[number]["style"] }; about: string } {
    if (row.kind === "option") return { label: span(oneLineOf(options[row.at]!.label)), about: oneLineOf(options[row.at]!.description ?? "") };
    return { label: span(row.kind === "words" ? "Something else" : "Decline to answer", undefined), about: row.kind === "words" ? oneLineOf(words) : "" };
  }

  /** Every question with its answer, before all of them go. */
  private overview(columns: number, theme: Theme): Line[] {
    const names = this.questions.map(({ header, question }) => oneLineOf(header ?? question));
    const width = Math.min(LONGEST_LABEL, Math.max(...names.map(textWidth)));
    return this.questions.flatMap(({ options }, at) => {
      const { picked, words } = this.given[at]!;
      const said = [...[...picked].map((option) => options[option]!.label), ...(words ? [words] : [])].map(oneLineOf).join(", ");
      return hang([...fit([span(names[at]!, theme.muted)], width), span("  ")], [span(" ".repeat(width + 2))], [said ? span(said) : span("No answer", theme.muted)], columns);
    });
  }

  hints(): Array<[string, string]> {
    if (!this.turned) return this.choices ? [["Tab", this.question ? "choose" : "send the answers"]] : [];
    const many: Array<[string, string]> = this.questions.length > 1 ? [["← →", "questions"]] : [];
    if (!this.question) return [...(this.complete ? [["Enter", "send"]] as Array<[string, string]> : []), ...many, ["Esc", "back"]];
    return [...(this.question.multiSelect ? [["Space", "pick"], ["Enter", "done"]] : [["↑↓", "choose"], ["Enter", "answer"]]) as Array<[string, string]>, ...many, ["Esc", "back"]];
  }

  placeholder(name: string): string {
    if (!this.question) return "Press Tab to look over your answers and send them";
    if (!this.takesWords) return "Press Tab to choose an answer";
    return this.choices ? "Press Tab to choose, or write your own answer" : `Answer ${name}`;
  }
}
