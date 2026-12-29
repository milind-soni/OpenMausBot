import { tagsDevs } from "../../shared/devs-mention.ts";
import type { WidgetNode, WidgetRoot } from "../../shared/widget.ts";
import { column, suggestionWords } from "../bot-suggestions/card.ts";
import { button, buttons, caption, root, text, words, type BuiltCard } from "../host/brief-cards.ts";
import { intlLocale } from "../language.ts";
import { oneLine } from "../host/text-clip.ts";
import { serverLine, type ServerLineKey } from "../server-lines.ts";
import { watchedApp } from "./apps/index.ts";
import type { Card, CardRow, Note, Offer } from "./types.ts";

const SUMMARY_MAX = 140;
const NAME_MAX = 40;
const PARAM_MAX = 400;

/** One of the server's lines, whose params may be a stranger's words. */
export interface CardLine { key: ServerLineKey; params?: Record<string, string | number>; language?: string }

const lineText = ({ key, params, language }: CardLine) => serverLine(language, key, params);
const small = (line: CardLine) => caption(lineText(line), words(line.key, line.params));
const summaryOf = (line: CardLine) => oneLine(lineText(line), SUMMARY_MAX);
const titled = (line: CardLine, children: Record<string, unknown>[]): BuiltCard =>
  ({ card: root(lineText(line), undefined, children, { title: words(line.key, line.params) }), summary: summaryOf(line) });

/** The message when there is none of the bot's own. */
export const plainCard = (line: CardLine): BuiltCard => ({ card: root("", undefined, [text(lineText(line), words(line.key, line.params))]), summary: summaryOf(line) });

/** `count`: all of them, of which `lines` shows the first. The title is also what the sidebar and a phone say, so it has no number. */
export function roundupCard(input: { app: string; lines: readonly string[]; count: number; busy?: boolean; urgent?: boolean; language?: string }): BuiltCard {
  const { app, lines, count, language } = input;
  return titled({ key: input.urgent ? "watch.card.urgent" : "watch.card.new", params: { app }, language }, [
    ...lines.map((line) => text(line)),
    ...(count > lines.length ? [small({ key: "watch.card.more", params: { count: count - lines.length }, language })] : []),
    ...(input.busy ? [small({ key: "watch.card.busy", language })] : []),
  ]);
}

export const WATCH_SEND = "watch.send";
export const WATCH_EDIT = "watch.edit";
export const WATCH_LATER = "watch.later";
export const WATCH_NOT_USEFUL = "watch.notUseful";
export const WATCH_START = "watch.start";
/** Not a message of a watched app: the question which address an email goes from. */
export const EMAIL_FROM = "email.from";

/** Notes that something did not go out, or that nobody knows. */
const PROBLEMS: readonly ServerLineKey[] = ["watch.card.refused", "watch.card.emailUnknown", "watch.card.unchecked", "watch.card.changed", "watch.card.notAllowed", "watch.card.newer"];

/** No two alike, and none that reads as a call for the MausBot team: a card with such a button is refused, and `who` is the other side's own word. */
function sendLabels(rows: readonly CardRow[]): string[] {
  const names = rows.map((row) => { const name = oneLine(row.who || row.title, NAME_MAX); return tagsDevs(name) ? name.replaceAll("@", "") : name; });
  return names.map((name, i) => (names.indexOf(name) === i && names.lastIndexOf(name) === i && name ? name : `${name} ${i + 1}`.trim()));
}

/** The prepared answer with where it goes, or what became of it, and the buttons that are left. */
function rowNodes(card: Card, row: CardRow, index: number, name: string): Record<string, unknown>[] {
  const { language } = card, { out, reply, note, claim } = row, one = card.rows.length === 1;
  // Whole, unlike `small`: what is not shown is not sent to. A param is cut where it is stored, so a long line has none.
  const people = (key: ServerLineKey, params: Record<string, string>) => {
    const value = serverLine(language, key, params);
    return { type: "Caption", value, ...(value.length <= PARAM_MAX ? { i18n: { value: words(key, params) } } : {}) };
  };
  const press = (key: ServerLineKey, type: string, primary = false, params?: Record<string, string>) =>
    button(serverLine(language, key, params), { type, payload: { card: card.id, row: index } }, primary, words(key, params));
  return [
    ...(reply && out ? [
      people("watch.card.from", { from: out.from }),
      people("watch.card.to", { to: out.to.join(", ") }),
      ...(out.cc.length ? [people("watch.card.cc", { cc: out.cc.join(", ") })] : []),
      ...(out.replyTo ? [people("watch.card.replyTo", { address: out.replyTo })] : []),
    ] : []),
    ...(reply ? [column(reply)] : []),
    ...(reply && out ? [small({ key: watchedApp(row.app)!.sender(row.app)!.adds, language })] : []),
    ...(claim ? [small({ key: "watch.card.sending", language })] : []),
    // Text, not a small line: the bot reads it again with the rest of the message.
    ...(note ? [{ ...text(serverLine(language, note.key, note.params), words(note.key, note.params)), size: "sm", color: PROBLEMS.includes(note.key) ? "danger" : "secondary" }] : []),
    ...(claim || row.done ? [] : buttons([
      ...(reply && out ? [one ? press("watch.card.send", WATCH_SEND, true) : press("watch.card.sendTo", WATCH_SEND, false, { who: name })] : []),
      ...(one && reply ? [press("watch.card.change", WATCH_EDIT)] : []),
      ...(one ? [...(reply ? [press("watch.card.later", WATCH_LATER)] : []), press("watch.card.notUseful", WATCH_NOT_USEFUL)] : []),
    ])),
  ];
}

/** Whether there is nothing left to press: of several answers in one message, only the sending is offered. */
export const isOver = ({ rows }: Card): boolean => rows.every((row) => row.done || (rows.length > 1 && !(row.reply && row.out)));

/** A message as it is now, with the buttons that are left. */
export function cardNow(card: Card): BuiltCard {
  const { rows, line, language } = card, names = sendLabels(rows), first = rows[0]!;
  if (line || card.title !== undefined) {
    const own = rowNodes(card, first, 0, names[0]!);
    const { card: top, summary } = line ? plainCard({ ...line, language }) : { card: root(card.title!, undefined, [column(card.text ?? "")]), summary: card.title! };
    return { card: { ...top, children: [...(top.children ?? []), ...(first.reply ? [{ type: "Divider" }, small({ key: "watch.card.reply", language })] : []), ...own] as WidgetNode[] }, summary };
  }
  const who = first.who || first.title;
  const title: CardLine = rows.length > 1
    ? { key: "watch.card.quietMore", params: { who }, language }
    : { key: "watch.card.quiet", params: { who }, language };
  return titled(title, rows.flatMap((row, i) => [
    ...(i ? [{ type: "Divider" }] : []),
    { ...text([row.who, row.title].filter(Boolean).join(": ")), weight: "medium" },
    ...rowNodes(card, row, i, names[i]!),
  ]).concat(rows.length > 1 && rows.some((row) => !row.done && !row.claim && row.reply && row.out) ? [{ type: "Divider" }, ...buttons([button(serverLine(language, "watch.card.later"), { type: WATCH_LATER, payload: { card: card.id, row: 0 } }, false, words("watch.card.later"))])] : []));
}

/** The offer to watch, with what became of each account. `holders`: the bot that watches it now. */
export function offerCard({ botId, accounts, closed }: Offer, holders: readonly ({ botId: string; name: string } | undefined)[], open: boolean, language?: string): BuiltCard {
  const names = [...new Set(accounts.map(({ app }) => watchedApp(app)!.name(app)))], one = accounts.length === 1;
  const line = plainCard({ key: "watch.card.offer", params: { app: new Intl.ListFormat(intlLocale(language), { type: "conjunction" }).format(names) }, language });
  const say = ({ key, params }: Note) => text(serverLine(language, key, params), words(key, params));
  const press = (key: ServerLineKey, type: string, row: number, primary = false, params?: Record<string, string>) => button(serverLine(language, key, params), { type, payload: { row } }, primary, words(key, params));
  const free = accounts.flatMap((account, row) => (holders[row] ? [] : [{ account, row }]));
  return { ...line, card: { ...line.card, children: [
    ...(line.card.children ?? []),
    ...accounts.flatMap(({ name: account, note }, i) => {
      const holder = holders[i];
      if (holder) return [say(holder.botId === botId ? { key: "watch.card.offerOn", params: { account } } : { key: "watch.card.offerTaken", params: { bot: holder.name, account } })];
      return note && open ? [say(note)] : [];
    }),
    ...(closed ? [say({ key: "watch.card.leftAlone" })] : []),
    ...(open && free.length ? buttons([
      ...free.map(({ account, row }) => (one ? press("watch.card.offerStart", WATCH_START, row, true) : press("watch.card.offerStartOn", WATCH_START, row, false, { account: account.name }))),
      press("watch.card.later", WATCH_LATER, 0),
    ]) : []),
  ] as WidgetNode[] } };
}

/** The question which address to send from, a button per account; the address alone once that is settled. */
export function sendFromCard(accounts: readonly { app: string; accountId: string; name: string }[], note: Note | undefined, language?: string): BuiltCard {
  if (note && !accounts.length) return plainCard({ ...note, language });
  const line = plainCard({ key: "watch.card.sendFrom", language });
  return { ...line, card: { ...line.card, children: [
    ...(line.card.children ?? []),
    ...(note ? [text(serverLine(language, note.key, note.params), words(note.key, note.params))] : []),
    ...buttons(accounts.map(({ app, accountId, name }) => button(name, { type: EMAIL_FROM, payload: { app, accountId, name } }))),
  ] as WidgetNode[] } };
}

const pressable = (node: WidgetNode): boolean => node.type === "Button" || (node.children ?? []).some(pressable);

/** A card this server knows no more about: its words, and that nothing can be sent from it. */
export function overCard(root: WidgetRoot, language?: string): WidgetRoot {
  return { ...root, children: [...(root.children ?? []).filter((node) => !pressable(node)), small({ key: "watch.card.over", language }) as WidgetNode] };
}

/** What a card says, without the app's own small lines and buttons. */
export const watchWords = (card: WidgetRoot | undefined): string => [card?.title, suggestionWords(card)].filter((part) => typeof part === "string" && part).join("\n\n");
