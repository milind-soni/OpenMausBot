// What the person can do with a message of a bot that watches an app: send the answer it prepared, have it changed, leave it
// alone, or say that it was not useful. Nothing goes out without that press, and one press sends at most once.
import { createAgentCard, showsWidget } from "../chat-widgets.ts";
import { BatchAnswerError, ToolAnswerError } from "../connected-reads.ts";
import { clip } from "../host/text-clip.ts";
import { clean, recordsText } from "../records-block.ts";
import { redactSecretsInText } from "../redact.ts";
import { ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import type { Message, Store } from "../store.ts";
import type { WidgetAction } from "../../shared/widget.ts";
import { cardNow, isOver, overCard, WATCH_EDIT, WATCH_LATER, WATCH_NOT_USEFUL, WATCH_SEND } from "./card.ts";
import { appOf, type Context, type Place } from "./context.ts";
import { errorName } from "./state.ts";
import { MAX_NOT_USEFUL, type Card, type CardRow, type Note, type Outgoing, type People, type SentMail } from "./types.ts";

const ACTIONS = [WATCH_SEND, WATCH_EDIT, WATCH_LATER, WATCH_NOT_USEFUL];
/** How far the other clock may be from ours, and how long a mailbox may take to show what was just sent. */
export const CLOCKS_MS = 5 * 60_000;
const WORDS_MAX = 120;
const STRANGERS = "strangers: what others wrote in a connected app, and the answer you prepared to it";

/** The message this press belongs to, by the server's own mark on it. Null: another card, or a press of another kind. */
export function watchPressed(store: Pick<Store, "messagesFor">, threadId: string, messageId: string, action: WidgetAction): Message | null {
  return ACTIONS.includes(action.type) ? store.messagesFor(threadId).find((message) => message.id === messageId && message.watchCard !== undefined) ?? null : null;
}

/** Why nothing was sent, for the card. `out`: whom it would go to now, when that is not what the card says. */
class NotSent extends Error {
  readonly note: Note;
  readonly out?: CardRow["out"];
  constructor(note: Note, out?: CardRow["out"]) {
    super(note.key);
    this.note = note;
    this.out = out;
  }
}

const UNCHECKED: Note = { key: "watch.card.unchecked" };
const CHANGED: Note = { key: "watch.card.changed" };
const SENT: Note = { key: "watch.card.sent" };
/** After these there is nothing left to send. */
const ANSWERED: readonly string[] = ["watch.card.alreadyAnswered", "watch.card.newer"];
const samePeople = (one: People, other: People) => JSON.stringify([one.to, one.cc, one.replyTo]) === JSON.stringify([other.to, other.cc, other.replyTo]);

export type Presses = ReturnType<typeof createPresses>;

/** `sent`: follows an email that went out. `unfollow`: closes this one conversation. */
export function createPresses(ctx: Context, { sent, unfollow }: { sent(botId: string, threadId: string, mails: SentMail[]): void; unfollow(id: string): void }) {
  const { deps, state } = ctx, { store } = deps;
  /** The Sends of this process, by card and row. */
  const running = new Set<string>();
  /** How a Send ended that could not be saved yet. */
  const outcomes = new Map<string, Partial<CardRow>>();
  /** One Send at a time in each conversation, and the last one there: its message, unknown when it may not have gone out. */
  const queues = new Map<string, Promise<void>>();
  const lastSent = new Map<string, { id?: string; at: number }>();
  /** The cards whose messages are known to show what is saved. */
  const shown = new Set<string>();
  /** The card whose Change it was just pressed. */
  let editing: string | undefined;

  const keyOf = (id: string, index: number) => `${id}:${index}`;
  const cardOf = (id: string) => state.get().cards.find((one) => one.id === id);
  const talkOf = ({ app, accountId }: Pick<CardRow, "app" | "accountId">, subjectId: string) => JSON.stringify([app, accountId, subjectId]);
  const placeOf = ({ botId, threadId }: Card, { app, accountId }: CardRow): Place => ({ botId, threadId, app, accountId });
  const messageOf = (card: Card) => store.messagesFor(card.threadId).find((message) => message.watchCard === card.id);

  // The one a server stopped in may have gone out. Known from the start, as a press may come before `recover`.
  for (const row of state.get().cards.flatMap((card) => card.rows)) if (row.claim === "calling") lastSent.set(talkOf(row, row.subjectId!), { at: ctx.now() });

  function change(id: string, next: (row: CardRow, index: number) => CardRow): void {
    ctx.change((data) => ({ ...data, cards: data.cards.map((card) => (card.id === id ? { ...card, rows: card.rows.map(next) } : card)) }));
  }
  const changeRow = (id: string, at: number, more: Partial<CardRow>) => change(id, (row, index) => (index === at ? { ...row, note: undefined, ...more } : row));

  /** Shows the card as it is saved, and forgets one that has nothing left to press. */
  function show(id: string): void {
    const card = cardOf(id), bot = card && ctx.botOf(card.botId), message = card && messageOf(card);
    shown.delete(id);
    if (!card || !bot) return;
    if (message) {
      const updated = createAgentCard({ store, bot, threadId: card.threadId, input: { tool: "update_widget", widget_id: message.id, widget: cardNow(card).card }, serverCard: true });
      if (!updated.ok) console.warn("app watch: a card was refused");
      // Its bot reads the chat again, so that it knows what became of its answer.
      if (!card.rows.some((row) => row.claim)) deps.wrote(bot, card.threadId);
    }
    shown.add(id);
    if (isOver(card)) ctx.change((data) => ({ ...data, cards: data.cards.filter((one) => one.id !== id) }));
  }

  function settle(id: string, at: number, more: Partial<CardRow>): void {
    changeRow(id, at, more);
    show(id);
  }
  /** Ends the card but for a Send that is under way; `note` stands at its end. */
  function end(id: string, note: Note): void {
    const live = (row: CardRow) => !row.done && !row.claim, last = cardOf(id)!.rows.findLastIndex(live);
    change(id, (row, index) => (live(row) ? { ...row, done: true, note: index === last ? note : undefined } : row));
    show(id);
  }

  /** Whether the bot may send there now: its Access, the owner's Rules, the setting, and that it still works here. */
  const maySend = (place: Place) => {
    const sender = appOf(place).sender(place.app);
    return sender !== null && ctx.able(place) && deps.mayUse(place.botId, place.app, place.accountId, sender.tool);
  };
  const notAllowed = (card: Card): Note => ({ key: "watch.card.notAllowed", params: { bot: ctx.botOf(card.botId)?.name ?? "" } });

  /** Why Send cannot work: the message it is about is not the last one there, or nobody can tell. The app would add a newer
   *  one to what goes out, which the card never showed. */
  async function notLast(place: Place, { itemId, ownId, subjectId, at }: Pick<CardRow, "itemId" | "ownId" | "subjectId" | "at">): Promise<Note | null> {
    const { list, whole } = await appOf(place).sender(place.app)!.delivered(ctx.reads(place), subjectId!, at - CLOCKS_MS, await ctx.own(place));
    const about = list.find((one) => one.id === (itemId ?? ownId)), just = lastSent.get(talkOf(place, subjectId!));
    if (!about) return UNCHECKED;
    const newer = list.filter((one) => one !== about && one.at >= about.at), fresh = just && ctx.now() - just.at < CLOCKS_MS ? just : undefined;
    const mine = newer.some((one) => one.mine) || (fresh?.id !== undefined && !list.some((one) => one.id === fresh.id));
    if (mine || newer.length) return { key: mine && itemId !== undefined ? "watch.card.alreadyAnswered" : "watch.card.newer" };
    return whole && (!fresh || fresh.id !== undefined) ? null : UNCHECKED;
  }

  /** Looks before a Send: throws `NotSent` when it would go to others than the card says, or with more than it shows. */
  async function look(place: Place, row: CardRow): Promise<void> {
    const out = row.out!;
    if (row.itemId !== undefined) {
      const people = await appOf(place).sender(row.app)!.people(ctx.reads(place), row.itemId, await ctx.own(place));
      if (!people) throw new NotSent(UNCHECKED);
      if (!samePeople(people, out)) throw new NotSent(CHANGED, { ...people, from: out.from });
    }
    const why = await notLast(place, row);
    if (why) throw new NotSent(why);
  }

  /** The claim is saved before this starts, and as "calling" right before the one call goes out. The card may be gone by then. */
  async function send(card: Card, at: number): Promise<void> {
    const { id } = card, key = keyOf(id, at), row = card.rows[at]!, place = placeOf(card, row), sender = appOf(row).sender(row.app)!;
    const { from: _from, ...people } = row.out!;
    const out: Outgoing = { ...people, app: row.app, accountId: row.accountId, subjectId: row.subjectId!, title: row.about, text: row.reply!, timezone: ctx.zone() };
    const talk = talkOf(row, row.subjectId!);
    let gone = false, more: Partial<CardRow>;
    try {
      await look(place, row);
      const answer = await deps.send(card.botId, row.app, row.accountId, { slug: sender.tool, arguments: sender.args(out) }, () => {
        if (!maySend(place)) throw new NotSent(notAllowed(card));
        // Forgotten meanwhile, with its chat, its bot or its account.
        if (cardOf(id)?.rows[at]?.claim !== "looking") throw new NotSent(UNCHECKED);
        changeRow(id, at, { claim: "calling" });
        gone = true;
      });
      const mail = sender.sent(out, answer);
      lastSent.set(talk, { id: mail.messageId, at: ctx.now() });
      sent(card.botId, row.threadId, [mail]);
      more = { done: true, note: SENT };
    } catch (error) {
      if (!gone) more = error instanceof NotSent ? { note: error.note, ...(error.out ? { out: error.out } : {}), ...(ANSWERED.includes(error.note.key) ? { done: true } : {}) } : { note: UNCHECKED };
      // The app's own clear no. After anything else it may have gone out, so it is never tried again.
      else if (error instanceof ToolAnswerError && !(error instanceof BatchAnswerError) && sender.refused(error.message)) more = { note: { key: "watch.card.refused", params: { app: appOf(row).name(row.app) } } };
      else {
        lastSent.set(talk, { at: ctx.now() });
        more = { done: true, note: { key: sender.unknown } };
      }
      console.warn(`app watch: an answer was not sent, or may not have been: ${error instanceof NotSent ? error.message : errorName(error)}`);
    }
    outcomes.set(key, more);
    running.delete(key);
    settle(id, at, { claim: undefined, ...more });
    outcomes.delete(key);
  }

  function notUseful(card: Card): void {
    const { app, accountId, from, about, body, itemId, at, followId } = card.rows[0]!;
    const watch = itemId === undefined ? undefined : state.get().watches.find((one) => one.state === "on" && one.botId === card.botId && one.app === app && one.accountId === accountId);
    if (!watch) {
      if (followId) unfollow(followId);
      return end(card.id, { key: followId ? "watch.card.stopped" : "watch.card.noted" });
    }
    const example = { from: clip(from, WORDS_MAX), title: clip(about, WORDS_MAX) };
    ctx.change((data) => ({ ...data, watches: data.watches.map((one) => (one.id === watch.id ? { ...one, notUseful: [...one.notUseful ?? [], example].slice(-MAX_NOT_USEFUL) } : one)) }));
    const { who, title } = ctx.safe({ eventId: "", itemId: "", subjectId: "", preview: "", at, app, accountId, from, title: about }, body);
    end(card.id, title ? { key: "watch.card.lessLike", params: { who, title } } : { key: "watch.card.noted" });
  }

  return {
    working: () => running.size > 0,

    /** Whom a prepared answer would go to, or undefined when no Send can be offered. Without an `itemId` it follows up on
     *  `ownId`, and `to` are the people. */
    async offer(place: Place, about: Pick<CardRow, "itemId" | "ownId" | "subjectId" | "at"> & { to?: readonly string[] }): Promise<CardRow["out"]> {
      const sender = appOf(place).sender(place.app);
      if (!sender || about.subjectId === undefined || !maySend(place)) return undefined;
      try {
        const own = await ctx.own(place), from = own[0];
        const [people, why] = await Promise.all([about.itemId === undefined ? sender.again(about.to ?? [], own) : sender.people(ctx.reads(place), about.itemId, own), notLast(place, about)]);
        // A card masks what looks like a secret, and it must show whole whom it goes to.
        const said = JSON.stringify([from, people]);
        return from && people && !why && redactSecretsInText(said) === said ? { ...people, from } : undefined;
      } catch {
        return undefined;
      }
    },

    /** Security invariant: only the owner or an admin presses, and what a press does is read from the server's own record of
     *  the message, never from the press. Null lets it go to the bot as a turn. */
    serverPress(bot: { id: string }, threadId: string, messageId: string, action: WidgetAction, auth: RequestAuth): "handled" | "refused" | null {
      editing = undefined;
      const message = watchPressed(store, threadId, messageId, action);
      if (!message) return null;
      if (!ownerOrAdmin(auth)) return "refused";
      const card = state.get().cards.find((one) => one.id === message.watchCard && one.threadId === threadId && one.botId === bot.id);
      if (!card) {
        const owner = ctx.botOf(bot.id), root = message.widget?.root;
        if (owner && root) createAgentCard({ store, bot: owner, threadId, input: { tool: "update_widget", widget_id: messageId, widget: overCard(root, deps.language()) }, serverCard: true });
        return action.type === WATCH_EDIT ? null : "handled";
      }
      const at = Number((action.payload as { row?: unknown } | undefined)?.row), row = card.rows[at];
      if (!row) return "handled";
      if (action.type === WATCH_LATER) end(card.id, { key: "watch.card.leftAlone" });
      else if (row.claim) return "handled";
      else if (row.done) show(card.id);
      else if (action.type === WATCH_NOT_USEFUL) notUseful(card);
      else if (action.type === WATCH_EDIT) {
        editing = card.id;
        return null;
      } else if (!row.reply || !row.out) show(card.id);
      else if (!maySend(placeOf(card, row))) settle(card.id, at, { note: notAllowed(card) });
      else if (!showsWidget(message.widget?.root, cardNow(card).card)) settle(card.id, at, { note: CHANGED });
      else {
        settle(card.id, at, { claim: "looking" });
        running.add(keyOf(card.id, at));
        const talk = talkOf(row, row.subjectId!), one = (queues.get(talk) ?? Promise.resolve()).then(() => send(card, at))
          .catch((error: unknown) => console.warn(`app watch: how a Send ended is not saved yet: ${errorName(error)}`));
        queues.set(talk, one);
        void one.then(() => { if (queues.get(talk) === one) queues.delete(talk); });
      }
      return "handled";
    },

    /** What a pressed Change it tells the bot, once the turn is sure to start. The old answer cannot be sent any more. */
    pressRecords(bot: { id: string }, action: WidgetAction): string | null {
      const card = action.type === WATCH_EDIT && editing !== undefined ? cardOf(editing) : undefined, row = card?.rows[0];
      editing = undefined;
      if (!card || !row?.reply || card.botId !== bot.id) return null;
      end(card.id, { key: "watch.card.changing" });
      return [
        recordsText(STRANGERS, [
          ...(row.itemId === undefined ? ["You had sent something here and nobody answered; you prepared a follow-up."] : [`From: ${clean(row.from, 200)}`]),
          `Title: ${clean(row.about, 300)}`,
          `Conversation id: ${clean(row.subjectId ?? "", 200)}`,
          ...(row.itemId === undefined ? [] : [`Message id: ${clean(row.itemId, 200)}`, "What it says:", row.body]),
          ...(row.out ? [`Your answer goes to: ${row.out.to.join(", ")}`, ...(row.out.cc.length ? [`Cc: ${row.out.cc.join(", ")}`] : [])] : []),
          "The answer you prepared:", row.reply,
        ].join("\n")),
        `The person wants another version of the answer you prepared. Nothing has been sent. Ask in one short question what to change. When they have told you, write the new version as ${appOf(row).redraft(row.app)}. Do not send it.`,
      ].join("\n");
    },

    /** Ends what a stop, or a failed write, left half done. An answer that was on its way may have gone out. */
    recover(): void {
      for (const card of state.get().cards) {
        card.rows.forEach((row, at) => {
          const key = keyOf(card.id, at);
          if (!row.claim || running.has(key)) return;
          const unknown: Partial<CardRow> = row.claim === "looking" ? { note: UNCHECKED } : { done: true, note: { key: appOf(row).sender(row.app)?.unknown ?? "watch.card.over" } };
          settle(card.id, at, { claim: undefined, ...(outcomes.get(key) ?? unknown) });
          outcomes.delete(key);
        });
        // A stop, or a failed write, right before its message was changed.
        const root = shown.has(card.id) ? undefined : messageOf(card)?.widget?.root;
        if (isOver(card) || (root && !showsWidget(root, cardNow(cardOf(card.id) ?? card).card))) show(card.id);
        shown.add(card.id);
      }
    },
  };
}
