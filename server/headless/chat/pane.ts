import { redactSecretsInText } from "../../../shared/redact.ts";
import { markdown } from "../../terminal/markdown.ts";
import type { Line } from "../../terminal/style.ts";
import type { LiveTurn } from "../live.ts";
import { blocksOf, measure, said, type Block, type TranscriptLook } from "../transcript.ts";
import { Approval } from "./approval.ts";
import { openCards, type Card } from "./card.ts";
import type { Conversation } from "./conversation.ts";
import { Draft } from "./draft.ts";
import { quieted } from "./draw.ts";
import type { Waiting } from "./outbox.ts";
import type { Place } from "./places.ts";
import { Question } from "./question.ts";
import { anchorAt, stacked, topOf, type Anchor, type Rows } from "./viewport.ts";

type Rec = Record<string, any>;

/** Older messages are asked for this many rows before the first one shows. */
const AHEAD = 30;

export interface PaneLook {
  transcript: TranscriptLook;
  /** Changes with everything the look of a message depends on. */
  key: string;
  height: number;
}

/** What is not a message yet: words being written, and lines that are on their way. */
export interface Unsaved { turn: LiveTurn | undefined; waiting: readonly Waiting[] }

/** The cards that wait in a conversation, and the one that stands above the box. */
export interface Asked { open: readonly Rec[]; at: number; card: Card | undefined; since: number }
const NOTHING: Asked = { open: [], at: -1, card: undefined, since: 0 };

/** One conversation on the screen: its rows, where the person scrolled to, and what they are writing in it. */
export class Pane {
  place: Place;
  conversation: Conversation;
  readonly draft = new Draft();
  /** In a group chat, what is written answers the card instead of going to everyone. */
  answering = false;
  /** The open cards the person has seen, with what they chose on them so far. */
  private readonly cards = new Map<string, { card: Card; text: string; since: number }>();
  private asking = "";
  /** Where the person scrolled to; none while the end is followed. */
  private anchor: Anchor | null = null;
  /** The end as it was when they scrolled up. */
  private end = "";
  private laid: { of: readonly Rec[]; key: string; blocks: Block[] } | undefined;
  private drawn: { rows: Rows; top: number; look: PaneLook; unsaved: Unsaved } | undefined;

  constructor(place: Place, conversation: Conversation) {
    this.place = place;
    this.conversation = conversation;
  }

  /** Its first line opened it on the server. */
  begin(place: Place, conversation: Conversation): void {
    this.place = place;
    this.conversation = conversation;
  }

  /** What waits here now. The card the person turned to stays while it is open; one that changed is a new card to them. */
  asked(now: number): Asked {
    const open = openCards(this.conversation.shown, this.place.room);
    for (const id of this.cards.keys()) if (!open.some(({ card }) => card.requestId === id)) this.cards.delete(id);
    const last = this.cards.get(this.asking);
    const at = last && (last.card.focused || last.card.sending || this.answering) ? open.findIndex(({ card }) => card.requestId === this.asking) : 0;
    const message = open[at];
    if (!message) {
      this.asking = "";
      this.answering = false;
      return NOTHING;
    }
    const { requestId, tool } = message.card;
    const text = JSON.stringify(message.card);
    let seen = this.cards.get(requestId);
    if (seen?.text !== text) {
      const exact = this.conversation.exactCard(message.id) ?? message.card;
      seen = { card: tool ? new Approval(message.card, exact) : new Question(message.card, exact), text, since: now };
      this.cards.set(requestId, seen);
      this.asking = "";
    }
    if (this.asking !== requestId) this.answering = false;
    this.asking = requestId;
    return { open, at, card: seen.card, since: seen.since };
  }

  /** Whether the person looks further up, and whether something came at the end since. */
  above(turn: LiveTurn | undefined): "no" | "yes" | "new" {
    return this.anchor ? this.endOf(turn) === this.end ? "yes" : "new" : "no";
  }

  private endOf(turn: LiveTurn | undefined): string {
    return `${this.conversation.shown.at(-1)?.id} ${turn?.replies.length ?? 0}`;
  }

  get height(): number {
    return this.drawn?.look.height ?? 1;
  }

  toEnd(): void {
    this.anchor = null;
  }

  scroll(by: number): void {
    const { drawn } = this;
    if (!drawn) return;
    const { rows, look: { height }, unsaved } = drawn;
    if (!this.anchor) this.end = this.endOf(unsaved.turn);
    this.anchor = anchorAt(rows, height, Math.min(Math.max(0, rows.lines.length - height), Math.max(0, topOf(rows, height, this.anchor) + by)));
  }

  /** The rows that show; none when there is nothing to show yet. */
  rows(look: PaneLook, unsaved: Unsaved, changed: () => void): readonly Line[] {
    const blocks = this.blocks(look, unsaved);
    this.drawn = undefined;
    if (!blocks.length) return [];
    const { height } = look;
    const rows = stacked(blocks);
    const top = topOf(rows, height, this.anchor);
    if (top >= rows.lines.length - height) this.anchor = null;
    this.drawn = { rows, top, look, unsaved };
    if (this.conversation.more && top < AHEAD) this.older(changed);
    return rows.lines.slice(top, top + height);
  }

  private older(changed: () => void): void {
    void this.conversation.older().then((came) => {
      if (!came) return;
      if (this.anchor && this.drawn) {
        const { rows, look, unsaved } = this.drawn;
        const fromEnd = rows.lines.length - topOf(rows, look.height, this.anchor);
        const grown = stacked(this.blocks(look, unsaved));
        this.anchor = anchorAt(grown, look.height, grown.lines.length - fromEnd);
      }
      changed();
    });
  }

  /** The conversation, laid out again only when it or its look changed, then what is no message yet. */
  private blocks({ transcript: look, key }: PaneLook, { turn, waiting }: Unsaved): Block[] {
    const of = this.conversation.shown;
    if (this.laid?.of !== of || this.laid.key !== key) this.laid = { of, key, blocks: blocksOf(of, look) };
    const live = turn?.replies ?? [];
    if (!live.length && !waiting.length) return this.laid.blocks;
    const last = of.findLast((message) => message.kind !== "digest" && message.kind !== "subagent");
    return [...this.laid.blocks,
      ...live.flatMap((reply, at): Block[] => {
        const before = at > 0 ? live[at - 1]!.botId : last?.role === "bot" && last.kind === "text" ? last.from?.botId : null;
        const text = redactSecretsInText(reply.text);
        return text.trim() ? [{ id: `live:${reply.itemId ?? at}`, lines: said(look.bot(reply.botId), markdown(text, measure(look), look.theme), look, before === null || before !== reply.botId) }] : [];
      }),
      ...blocksOf(waiting.map(({ sendId, text }) => ({ id: `sending:${sendId}`, role: "user", kind: "text", text: redactSecretsInText(text) })), look)
        .map(({ id, lines }) => ({ id, lines: lines.map((line) => quieted(line, look.theme)) })),
    ];
  }
}
