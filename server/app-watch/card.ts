import type { WidgetNode, WidgetRoot } from "../../shared/widget.ts";
import { column, suggestionWords } from "../bot-suggestions/card.ts";
import { caption, root, text, words, type BuiltCard } from "../host/brief-cards.ts";
import { oneLine } from "../host/text-clip.ts";
import { serverLine, type ServerLineKey } from "../server-lines.ts";

const SUMMARY_MAX = 140;

/** One of the server's lines, whose params may be a stranger's words. */
export interface CardLine { key: ServerLineKey; params?: Record<string, string | number>; language?: string }

const lineText = ({ key, params, language }: CardLine) => serverLine(language, key, params);
const small = (line: CardLine) => caption(lineText(line), words(line.key, line.params));
const summaryOf = (line: CardLine) => oneLine(lineText(line), SUMMARY_MAX);
const titled = (line: CardLine, children: Record<string, unknown>[]): BuiltCard =>
  ({ card: root(lineText(line), undefined, children, { title: words(line.key, line.params) }), summary: summaryOf(line) });

/** `from` and `to`: the addresses the answer goes from and to. */
export function watchCard(input: { title: string; text: string; reply?: string; from?: string; to?: readonly string[]; language?: string }): BuiltCard {
  const { title, reply, from, to, language } = input;
  return {
    card: root(title, undefined, [
      column(input.text),
      ...(reply ? [
        { type: "Divider" },
        small({ key: "watch.card.reply", language }),
        ...(from ? [small({ key: "watch.card.from", params: { from }, language })] : []),
        ...(to?.length ? [small({ key: "watch.card.to", params: { to: to.join(", ") }, language })] : []),
        column(reply),
      ] : []),
    ]),
    summary: title,
  };
}

/** The message when there is none of the bot's own. */
export const plainCard = (line: CardLine): BuiltCard => ({ card: root("", undefined, [text(lineText(line), words(line.key, line.params))]), summary: summaryOf(line) });

/** `count`: all of them, of which `lines` shows the first. */
export function roundupCard(input: { app: string; lines: readonly string[]; count: number; busy?: boolean; urgent?: boolean; language?: string }): BuiltCard {
  const { app, lines, count, language } = input;
  return titled({ key: input.urgent ? "watch.card.needsYou" : "watch.card.new", params: { app, count }, language }, [
    ...lines.map((line) => text(line)),
    ...(count > lines.length ? [small({ key: "watch.card.more", params: { count: count - lines.length }, language })] : []),
    ...(input.busy ? [small({ key: "watch.card.busy", language })] : []),
  ]);
}

/** The conversations nobody answered. `text`: the follow-up, when one was prepared. */
export function quietCard({ rows, language }: { rows: readonly { who: string; title: string; text?: string }[]; language?: string }): BuiltCard {
  const who = rows[0]!.who || rows[0]!.title;
  const title: CardLine = rows.length > 1
    ? { key: "watch.card.quietMore", params: { who, count: rows.length - 1 }, language }
    : { key: "watch.card.quiet", params: { who }, language };
  return titled(title, rows.flatMap((row, i) => [
    ...(i ? [{ type: "Divider" }] : []),
    { ...text([row.who, row.title].filter(Boolean).join(": ")), weight: "medium" },
    ...(row.text ? [column(row.text)] : []),
  ]));
}

const ENDED = { sent: "watch.card.sent", alreadyAnswered: "watch.card.alreadyAnswered", noted: "watch.card.noted" } as const;

/** A card once the person has dealt with it: no answers left, and how it ended. */
export function settledCard({ root: { confirm: _confirm, cancel: _cancel, ...kept }, how, language }: { root: WidgetRoot; how: keyof typeof ENDED; language?: string }): WidgetRoot {
  return { ...kept, children: [...(kept.children ?? []), small({ key: ENDED[how], language }) as WidgetNode] };
}

/** What a card says, without the app's own small lines and buttons. */
export const watchWords = (card: WidgetRoot | undefined): string => [card?.title, suggestionWords(card)].filter((part) => typeof part === "string" && part).join("\n\n");
