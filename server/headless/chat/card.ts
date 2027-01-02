import { overtakenQuestions, personWait } from "../../../shared/person-wait.ts";
import type { OptionCardData } from "../../../shared/wire.ts";
import { FACE_WIDTH } from "../../terminal/faces.ts";
import type { Key } from "../../terminal/keys.ts";
import { hang, lineWidth, span, type Line } from "../../terminal/style.ts";
import { oneLineOf, spelledOut } from "../../terminal/text.ts";
import type { Theme } from "../../terminal/theme.ts";
import { ends, panel } from "./draw.ts";

type Rec = Record<string, any>;

/** Whether the terminal shows what this part of a card means for the answer, or needs it only to deliver one. A card with
 * any other part, one this program was never told of too, is answered in the app: nobody says yes here to what they cannot see. */
const SHOWN: Record<keyof OptionCardData, boolean> = {
  title: true, subtitle: true, summaryCode: true, summaryParams: true, options: true, fixedOptions: true, questionRequest: true, requestType: true, requestId: true, tool: true,
  held: true, heldCode: true, commandAllowlist: true, outboundRequest: true, yourComputer: true, approvalScope: true, allowKey: true, allowSession: true, allowTurn: true,
  answered: true, answeredText: true, answeredBy: true, dismissed: true, expired: true, stopped: true, autoApplied: true, undone: true,
  accessRequest: false, appSettingRequest: false, appTriggerRequest: false, computerAsk: false, lendingLift: false, mcpRequest: false, modelRequest: false, moveAsk: false, outsideWrite: false,
  profileRequest: false, quotaSwitch: false, routineRequest: false, skillBatch: false, skillRequest: false, teamMemoryRequest: false, teamSetupRequest: false, waitRequest: false, webhookRequest: false,
};
const allShown = (card: Rec): boolean => Object.entries(card).every(([part, value]) => !value || SHOWN[part as keyof OptionCardData] === true);

/** The messages whose card waits and can be answered here: first what holds a turn up, then questions, oldest first. */
export function openCards(shown: readonly Rec[], room: boolean): Rec[] {
  const passed = overtakenQuestions(shown as any, room);
  const open = (kind: string) => shown.filter((message) => personWait(message as any)?.kind === kind && !passed.has(message.id) && allShown(message.card));
  return [...open("approval"), ...open("question")];
}

export interface Said { behavior: "allow" | "deny" | "answer"; message?: string }

/** What a key came to: an answer, one's own words next, a key for the box, back to the box, or nothing beyond the card. */
export type CardKey = Said | "words" | "typing" | "back" | "taken";

export interface CardLook {
  columns: number;
  /** Rows at most. */
  most: number;
  theme: Theme;
  tight: boolean;
  /** Who asks. */
  name: string;
  face: Line;
  /** Which one of several it is, when several wait. */
  place: string;
}

/** A card that waits on the person. Keys reach it only once they turned to it, and count only once it was drawn since. */
export interface Card {
  readonly kind: "approval" | "question";
  readonly requestId: string;
  focused: boolean;
  readonly resize: "wider" | "taller" | undefined;
  invalidate?(): void;
  painted?(): void;
  /** An answer is on its way. */
  sending: Said["behavior"] | undefined;
  /** What is written in the box answers it. */
  readonly takesWords: boolean;
  /** There is something to choose on it. */
  readonly choices: boolean;
  key(key: Key): CardKey;
  /** One's own words as the answer to what it shows. */
  words(text: string): Said | "taken";
  /** No rows when there is no room for it. */
  draw(look: CardLook): Line[];
  hints(): Array<[key: string, does: string]>;
  /** What the box says while it is empty and has the keys. */
  placeholder(name: string): string;
}

/** From this width what a card says stands under its title, as what a bot says does. */
const INDENTED = 60;
export const indentOf = (columns: number): number => (columns < INDENTED ? 0 : FACE_WIDTH + 1);
export const indented = (line: Line, by: number): Line => (by && line.length ? [span(" ".repeat(by)), ...line] : line);

/** Who asks for what, over as many rows as it takes. */
export function cardHead(title: string, { columns, theme, face, place }: CardLook, style = theme.strong): Line[] {
  const inside = columns - 4;
  const beside = place && inside > place.length + 30 ? [span(`  ${place}`, theme.muted)] : [];
  return hang([...face, span(" ")], [span(" ".repeat(FACE_WIDTH + 1))], [span(oneLineOf(spelledOut(title)), style)], inside - lineWidth(beside))
    .map((row, at) => (at === 0 ? ends(row, beside, inside) : row));
}

export function cardPanel(rows: readonly Line[], { columns, theme, tight }: CardLook): Line[] {
  const lines = panel(rows, columns, theme);
  return tight ? lines.slice(1, -1) : lines;
}
