// A person asks a bot in chat to move; the bot raises one card, and only the owner's click on it moves the bot
// (electron/move-asks-main.mjs runs the move the "Move to" menu runs). The card's row is the whole record of an ask, so
// it survives a restart and travels with the chat. Here: who may raise one, what settles it, the one moment it turns
// into a move (`go`: the bot is idle and nobody wrote since), and the bot going on by itself at the place it arrived.
//
// Security: a card is raised only by the turn that answers the owner's own message in a one-to-one chat with the bot.
// A webhook, the Bot API, a routine, a guest, another bot's work and an outside runtime never have such a turn. Raising
// one changes nothing; no approval level answers it; a bot's shell can't: Move takes the owner's session, the app's own
// capability, or the phone paired with this computer (`respondRefusal`).
import type { ServerResponse } from "node:http";

import { z } from "zod";

import { newId } from "../contracts.ts";
import { optionCardsForTools } from "../message-db.ts";
import type { json as sendJson } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "../routes/table.ts";
import type { Message, Store } from "../store.ts";
import {
  MOVE_ASK_TOOL, moveAskOpen, moveAskOutcome, moveAskText, suggestMovePlace,
  matchMovePlace, type MoveAskCard, type MoveAskState, type MovePlace,
} from "../../shared/move-ask.ts";
import { personWrote } from "../../shared/person-wait.ts";

type Turn = { botId: string; threadId: string; generation: string };

export interface MoveAsksDeps {
  store: Pick<Store, "bots" | "bot" | "botByThread" | "groupByThread" | "messagesFor" | "activePath" | "appendMessage" | "patchMessage" | "onChange">;
  /** The turn still runs. */
  active(turn: Turn): boolean;
  /** The person's request this turn answers, from the harness's own records. */
  request(threadId: string): { messageId?: string; generations: ReadonlySet<string>; stopped?: boolean; automation?: unknown; personLine?: true } | undefined;
  /** The turn's work started with a person, not outside. */
  fromPerson(turn: Turn): boolean;
  /** The line is the owner's own, by proof this server holds. */
  ownersLine(threadId: string, line: Message): boolean;
  /** One bot can leave this place by itself: false on a Team Cloud and wherever someone else can sign in. */
  moves(): boolean;
  /** A turn or a routine run of this bot is going. */
  busy(botId: string): boolean;
  /** A message the person typed waits to run next. */
  queued(botId: string, threadId: string): boolean;
  /** The bot goes on in its conversation. */
  continueRequest(botId: string, text: string, opts: { threadId: string; cardContinuation: true; requestMessageId: string }): Promise<unknown>;
  /** The request is the one person's whose place this is. */
  owner(auth: RequestAuth): unknown;
  /** The app that runs this computer's moves hears that an ask needs it; false where no app listens. */
  tellApp(): boolean;
  /** The app on the person's computer runs this server: false on a My Cloud, a Team Cloud and a server of their own. */
  desktop: boolean;
  /** This server's id: the computer whose app runs a move confirmed on the phone paired with it. */
  self: string;
  /** Some computer of the person's can move the bot from here: false for one made on a My Cloud no computer ever sent a bot to. */
  known(botId: string): boolean;
  /** Settings → Features → Promotional messages. */
  promotions(): boolean;
  now?(): number;
  log?(line: string): void;
}

/** What the app said when a tool asked: every other place of the person's, and whether this computer's bots can be copied
 * to a My Cloud that takes no move of theirs. */
interface Known { places: MovePlace[]; copies?: boolean }

/** One ask as the app reads it. */
export interface MoveAskView { id: string; botId: string; threadId: string; bot: string; ask: MoveAskCard }

const NOTE_MAX = 500, TO_MAX = 80;
/** How long a card on its way that came with its bot waits for its move's word. */
const LANDED_MS = 60_000;
/** How long the tool waits for the app to say which places there are; without its word the card asks as it is. */
const PLACES_MS = 5_000;
/** For every bot: whether My Cloud will take a move is known only once it is there, a copy always goes. */
const OFFERED = "They have no My Cloud yet, so a card in this chat shows them one: bots there work while this computer is off. It moves nothing: don't say or promise that you or this work go there. Say in one or two short sentences that you work only while this computer is on and stay here, and that once their My Cloud is ready they can copy you there with your chats and memory; then end your turn.";
/** Where a copy is made, by the names the app gives it. */
const COPIES = "they can copy their bots to My Cloud, with their chats and memory, and those work there while this computer is off: in the app on this computer, Settings → Import & export → Copy to My Cloud, then Copy my bots to My Cloud";
const COPY_INSTEAD = `No card was shown: you can't move to My Cloud. Say in one or two short sentences that you work only while this computer is on and stay here, and that ${COPIES}. Promise nothing else, and go on here.`;
/** A My Cloud offer answered Not now isn't put up again for as long as the Cloud popup rests (src/lib/cloud-popup.ts). */
const OFFER_REST_MS = 14 * 24 * 60 * 60_000;
const STAY = "Say in one short sentence that you work only while this computer is on and awake, and go on here.";
const NOWHERE = `No card was shown: they have no other place of their own to move to. ${STAY}`;
const RESTING = `No card was shown: they have no My Cloud yet, and they chose Not now when they were offered MausBot Cloud lately. ${STAY} Don't bring up MausBot Cloud.`;
/** For a bot that goes nowhere by itself: MausBot, which every place has its own of, and a Chief of Staff. */
const STAYS = `No card was shown: asking in this chat doesn't move you. ${STAY}`;
const STAYS_RESTING = `No card was shown: asking in this chat doesn't move you, and they chose Not now when they were offered MausBot Cloud lately. ${STAY} Don't bring up MausBot Cloud.`;
/** What works for them today, from the places that answer now and the bots that live here. `copies`: these bots can be
 * copied to their My Cloud. */
function staysText(ready: readonly string[], movable: boolean, copies: boolean): string {
  const ways = [...(movable ? ["their other bots can move: right-click a bot's name in the sidebar and choose Move to"] : []), ...(ready.length ? [`${ready.join(" and ")} ${ready.length > 1 ? "each have" : "has"} a MausBot of its own that they can ask there`] : []), ...(copies ? [COPIES] : [])];
  return ways.length ? `No card was shown: asking in this chat doesn't move you. Say in one short sentence that you work only while this computer is on, and that ${ways.join(", or that ")}. Promise nothing else, and go on here.` : STAYS;
}
const MADE_HERE = "No card was shown: you were made on My Cloud, and only a bot that came there from one of their computers can move away. Say so in one short sentence, and go on here.";
/** What a bot wrote, safe for one line on the card: no control or direction characters. */
function line(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]+/gu, " ").replace(/\s+/g, " ").trim();
  return text ? (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text) : undefined;
}

const MENU = "They can move you themselves: right-click your name in the sidebar and choose Move to.";
const place = z.object({
  key: z.string().regex(/^(?:computer|cloud|s[0-9a-f]{8})$/u), kind: z.enum(["my-cloud", "own-server", "home-computer", "this-computer"]), name: z.string().trim().min(1).max(80),
});
/** The person's own words, without what they quoted or attached, name My Cloud. */
const namesMyCloud = (text: string | undefined): boolean => /(?<!\bno to )\b(?:my|mausbot) cloud\b(?! (?:storage|drive))/iu.test((text ?? "").replace(/<(attached[-_]\w+)\b[^>]*>(?:[\s\S]*?<\/\1>)?/gu, " ").replace(/^\s*>.*$/gmu, " "));
/** Nothing on this card is a move: it shows a My Cloud, and no place is known the bot could go to. */
const offersOnly = (ask: MoveAskCard): boolean => ask.stays === true || (ask.offer === true && !ask.place);
const MY_CLOUD: MovePlace = { key: "cloud", kind: "my-cloud", name: "My Cloud", state: "ready" };
const placesSchema = z.array(place.extend({ state: z.enum(["ready", "update", "shared", "offline", "setup"]) })).max(50);
const bodySchema = z.discriminatedUnion("act", [
  z.object({ act: z.literal("suggest"), places: placesSchema }),
  // `by`: the computer whose app asks, which runs the move and names the place in its own words.
  z.object({ act: z.literal("accept"), place, by: z.string().regex(/^[\w-]{1,128}$/u) }),
  // What the app read of the bot's project for a move to that place; null when it works in no folder.
  z.object({ act: z.literal("code"), place: place.shape.key, code: z.object({ goes: z.boolean(), lines: z.array(z.string().max(500)).max(10), folder: z.string().regex(/^folder:[0-9a-f]{64}$/u).optional() }).nullable() }),
  // `wait`: nobody can say yet whether the move may begin, so the card waits on.
  z.object({ act: z.literal("go"), wait: z.boolean().optional() }),
  z.object({ act: z.literal("cancel") }),
  z.object({ act: z.literal("refused"), error: z.string().max(500) }),
  z.object({ act: z.literal("moved"), wentOn: z.boolean().optional() }),
  z.object({ act: z.literal("arrived"), place }),
]);
export type MoveAskAct = z.infer<typeof bodySchema>;
const SEND = 'send { act }: "suggest" with places, "code" with place and code, "accept" (and by) or "arrived" with place { key, kind, name }, "go" (and wait), "cancel", "refused" with error, or "moved"';
const NOT_OWNER = "Only this place's owner moves a bot to or from it.";
const OVER = "This card is no longer open.";
const ON_COMPUTER = "Confirm it in the app on your computer: open this chat there.";

/** What the bot reads once it lives at the place its person confirmed. */
export function arrivalText(place: string, note: string): string {
  return `The move is done: you now run on ${place}, in this same conversation, with your memory and files. The person confirmed it and has not written since. ` +
    `Carry on now with what you noted for yourself: ${note}\nCheck first that what you need is here: another computer has other programs, sign-ins and folders. If something is missing, say what and go on with the rest.`;
}

export function createMoveAsks(deps: MoveAsksDeps) {
  const { store } = deps;
  const log = deps.log ?? (() => {}), now = () => deps.now?.() ?? Date.now();
  /** The cards that can still turn into a move, by conversation: a person's new line cancels them. */
  const open = new Map<string, Set<string>>();
  const track = (threadId: string, messageId: string, state: MoveAskState) => {
    const ids = open.get(threadId);
    if (moveAskOpen(state)) { if (ids) ids.add(messageId); else open.set(threadId, new Set([messageId])); }
    else if (ids?.delete(messageId) && !ids.size) open.delete(threadId);
  };
  /** Tools that wait for the app's list of places. */
  const waiting = new Set<(known: Known | null) => void>();
  function placesNow(): Promise<Known | null> {
    return new Promise((resolve) => {
      const done = (known: Known | null) => { clearTimeout(timer); waiting.delete(done); resolve(known); };
      const timer = setTimeout(() => done(null), PLACES_MS);
      waiting.add(done);
      if (!deps.tellApp()) done(null);
    });
  }
  /** Not now on a My Cloud offer, in any chat, within the rest. */
  const declinedOffers = () => every().filter(({ message }) => message.card!.moveAsk!.offer && message.card!.moveAsk!.state === "declined");
  const resting = () => declinedOffers().some(({ message }) => now() - (message.card!.moveAsk!.declinedAt ?? message.at) < OFFER_REST_MS);
  /** The offer may come up for this line: outside the rest, or the person names My Cloud themselves. Their first words
   * after a Not now in the same chat don't bring it back, whatever they name. */
  function offerable(threadId: string, asked: Message): boolean {
    if (!resting()) return true;
    if (!namesMyCloud(asked.text)) return false;
    const chat = store.messagesFor(threadId), declined = new Set(declinedOffers().filter((one) => one.threadId === threadId).map(({ message }) => message.id));
    const before = chat.slice(0, chat.findIndex((message) => message.id === asked.id)).findLast((message) => declined.has(message.id) || (message.kind === "text" && personWrote(message)));
    return !before || !declined.has(before.id);
  }
  const row = (threadId: string, messageId: string) => store.messagesFor(threadId).find((message) => message.id === messageId && message.card?.moveAsk);
  const every = (): Array<{ threadId: string; message: Message }> => optionCardsForTools([MOVE_ASK_TOOL]).flatMap(({ threadId, messageId }) => {
    const message = row(threadId, messageId);
    return message ? [{ threadId, message }] : [];
  });
  const find = (requestId: string) => every().find(({ message }) => message.card!.requestId === requestId);
  /** The person's newest line in the conversation: the card is about that one, or it is overtaken. */
  const newestLine = (threadId: string) => store.activePath(threadId).findLast((message) => message.kind === "text" && personWrote(message))?.id;

  /** A phone may say yes: the app named the place, and read what of the bot's project goes along. */
  const confirmable = (ask: MoveAskCard) => Boolean(ask.place) && ask.code !== undefined;
  function words(ask: MoveAskCard, bot: string): { title: string; subtitle: string; options: string[] } {
    const names = { bot, place: ask.place?.name ?? "" };
    if (offersOnly(ask)) {
      const over = moveAskOutcome(ask);
      return over ? { title: moveAskText(over), subtitle: "", options: [] } : { title: moveAskText("moveAsk.stays", names), subtitle: moveAskText("moveAsk.staysOpen"), options: ["Cancel"] };
    }
    const title = !ask.place ? moveAskText("moveAsk.where", names) : moveAskText(ask.place.kind === "this-computer" ? "placeMove.back.title" : "placeMove.confirm.title", names);
    const outcome = moveAskOutcome(ask);
    if (outcome) return { title, subtitle: moveAskText(outcome, names), options: [] };
    // "Cancel", not "Not now": a phone app sends an option it doesn't know as a refusal as a yes.
    return confirmable(ask) ? { title, subtitle: [...(ask.code?.lines ?? []), moveAskText("moveAsk.onPhone", names)].join(" "), options: ["Move", "Cancel"] }
      : { title, subtitle: moveAskText("moveAsk.onComputer", names), options: ["Cancel"] };
  }

  function put(threadId: string, message: Message, ask: MoveAskCard, requestId = message.card!.requestId!): MoveAskCard {
    const { dismissed: _dismissed, ...card } = message.card!;
    store.patchMessage(threadId, message.id, { card: { ...card, requestId, ...words(ask, store.botByThread(threadId)?.name ?? ""), ...(ask.state === "asking" ? {} : { dismissed: true }), moveAsk: ask } });
    track(threadId, message.id, ask.state);
    return ask;
  }
  /** The card asks again, and may say something else than before: a new request, so that a yes to the old one, as from a
   * phone that still shows it, answers nothing. A no to it still is one. */
  const askAgain = (threadId: string, message: Message, ask: MoveAskCard) => put(threadId, message, { ...ask, was: [...(ask.was ?? []), message.card!.requestId!].slice(-10) }, newId());
  const settle = (threadId: string, message: Message, state: MoveAskState, more: Partial<MoveAskCard> = {}) => { const { error: _error, ...ask } = message.card!.moveAsk!; return put(threadId, message, { ...ask, ...more, state }); };

  for (const { threadId, message } of every()) track(threadId, message.id, message.card!.moveAsk!.state);
  store.onChange((change) => {
    if (change.type === "thread.deleted") open.delete(change.threadId);
    if (change.type !== "message" || !personWrote(change.message) || !open.has(change.threadId)) return;
    queueMicrotask(() => {
      for (const id of open.get(change.threadId) ?? []) { const card = row(change.threadId, id); if (card && moveAskOpen(card.card!.moveAsk!.state)) settle(change.threadId, card, offersOnly(card.card!.moveAsk!) ? "ended" : "overtaken"); }
    });
  });

  /** The owner's own line this turn answers, or null: nothing else may raise a card. */
  function askedLine(turn: Turn): Message | null {
    const request = deps.request(turn.threadId);
    if (!request?.messageId || request.stopped || request.automation !== undefined || request.personLine !== true || !request.generations.has(turn.generation) || !deps.fromPerson(turn)) return null;
    const line = store.messagesFor(turn.threadId).find((message) => message.id === request.messageId);
    return line && line.kind === "text" && personWrote(line) && !line.aside && !line.fromApp && deps.ownersLine(turn.threadId, line) ? line : null;
  }

  const stays = (bot: { defaultBot?: unknown; chiefOfStaff?: unknown }) => Boolean(bot.defaultBot || bot.chiefOfStaff);

  /** The same tool for a bot that goes nowhere by itself: the My Cloud offer alone, and only to someone with no other
   * place of their own; to anyone else, words about what works. */
  function offerOnly(turn: Turn, bot: { name: string }, asked: Message, known: Known | null): string {
    const before = store.messagesFor(turn.threadId).findLast((message) => message.card?.moveAsk && message.requestMessageId === asked.id)?.card!.moveAsk!.state;
    if (before) return before === "asking" ? OFFERED : "They already answered that card. Carry on here, and don't bring it up again unless they do.";
    const places = known?.places ?? [], others = places.filter((one) => one.state !== "setup"), setup = places.filter((one) => one.state === "setup" && deps.promotions());
    if (others.length || !setup.length) return staysText(others.filter((one) => one.state === "ready").map((one) => line(one.name, TO_MAX) ?? "").filter(Boolean),
      others.some((one) => one.state === "ready") && store.bots.some((one) => !stays(one) && !one.movedTo && !one.home && !one.hidden), known?.copies === true);
    if (!offerable(turn.threadId, asked)) return STAYS_RESTING;
    const ask: MoveAskCard = { state: "asking", note: "", offer: true, stays: true };
    const message = store.appendMessage(turn.threadId, { role: "bot", kind: "options", requestMessageId: asked.id, card: { ...words(ask, bot.name), requestId: newId(), tool: MOVE_ASK_TOOL, moveAsk: ask } });
    track(turn.threadId, message.id, "asking");
    return OFFERED;
  }

  /** POST /api/internal/move-asks: { to?, note } from a bot's turn. `known`: what the app just said; null, nothing. */
  function raise(turn: Turn, body: unknown, known: Known | null = null): { status: number; body: Record<string, unknown> } {
    if (!deps.active(turn)) return { status: 401, body: { error: "This turn has ended." } };
    const no = (error: string) => ({ status: 403, body: { error } });
    const bot = store.bot(turn.botId);
    if (!bot || store.groupByThread(turn.threadId)) return no("Only a bot's own chat with its person can move it. Tell them to ask you there.");
    if (deps.desktop && stays(bot)) {
      const asked = askedLine(turn);
      return asked ? { status: 200, body: { text: offerOnly(turn, bot, asked, known) } } : no("Only the person's own message in this chat can bring that up, and this turn isn't answering one. Go on with your work.");
    }
    if (bot.defaultBot) return no("Every place has a helper like you, so you stay here. Your other bots can move.");
    if (bot.chiefOfStaff) return no("A Chief of Staff stays with its team, so you can't move by yourself.");
    if (bot.movedTo || bot.home) return no("A move of yours is already under way.");
    if (!deps.moves()) return no("Bots don't move from here by themselves: other people can sign in to this place.");
    const asked = askedLine(turn);
    if (!asked) return no(`Only the person's own message in this chat can ask you to move, and this turn isn't answering one. ${MENU}`);
    if (!deps.known(bot.id)) return { status: 200, body: { text: MADE_HERE } };
    const input = body && typeof body === "object" ? body as { to?: unknown; note?: unknown } : {};
    const note = line(input.note, NOTE_MAX), to = line(input.to, TO_MAX);
    if (!note) return { status: 400, body: { error: 'note must say what you go on with once you are there, for example { "to": "my cloud", "note": "Finish the last two chapters of the report, then send the link." }' } };
    const before = store.messagesFor(turn.threadId).findLast((message) => message.card?.moveAsk && message.requestMessageId === asked.id);
    const state = before?.card!.moveAsk!.state;
    if (state === "declined") return { status: 200, body: { text: "They chose Not now, so you stay here. Carry on here, and don't ask again unless they do." } };
    if (before && state === "asking") {
      const { place: _place, code: _code, error: _error, to: _to, ...ask } = before.card!.moveAsk!;
      const again = askAgain(turn.threadId, before, { ...ask, ...(to ? { to } : {}), note });
      if (offersOnly(again)) { deps.tellApp(); return { status: 200, body: { text: OFFERED } }; }
    } else if (before) return { status: 200, body: { text: "They already answered that card. End your turn now." } };
    else {
      const listed = known?.places.filter((candidate) => candidate.state !== "setup" || deps.promotions()), ready = listed?.some((candidate) => candidate.state === "ready");
      // Their My Cloud takes no move, and it is what they mean, or nothing else could take the bot now.
      if (known?.copies && listed && (to ? !listed.length || matchMovePlace(to, [...listed, MY_CLOUD])?.key === MY_CLOUD.key : !ready)) return { status: 200, body: { text: COPY_INSTEAD } };
      if (listed && !listed.length) return { status: 200, body: { text: NOWHERE } };
      const named = listed && matchMovePlace(to, listed);
      const offer = Boolean(listed?.some((candidate) => candidate.state === "setup")) && (!ready || named?.state === "setup");
      // Another place of theirs that they named: the card says why it can't take the bot now.
      if (offer && (!named || named.state === "setup") && !offerable(turn.threadId, asked)) return { status: 200, body: { text: RESTING } };
      const found = listed && suggestMovePlace(to, listed);
      const ask: MoveAskCard = { state: "asking", ...(to ? { to } : {}), note, ...(found ? { place: { key: found.key, kind: found.kind, name: found.name } } : {}), ...(offer ? { offer: true } : {}) };
      const message = store.appendMessage(turn.threadId, { role: "bot", kind: "options", requestMessageId: asked.id, card: { ...words(ask, bot.name), requestId: newId(), tool: MOVE_ASK_TOOL, moveAsk: ask } });
      track(turn.threadId, message.id, "asking");
      if (offer) return { status: 200, body: { text: OFFERED } };
    }
    deps.tellApp();
    return { status: 200, body: { text: "A card in this chat now asks them to confirm. Nothing has moved, and only they can say yes. Finish at a safe point now: save your work, start nothing new, say in one short sentence that they can confirm it on the card, and end your turn. Once they confirm and you have arrived, you carry on in this chat by yourself with your note." } };
  }

  /** The card with this request, or one that had it before it asked again. */
  const answered = (threadId: string, requestId: string) => store.messagesFor(threadId).find(({ card }) => card?.moveAsk && (card.requestId === requestId || card.moveAsk.was?.includes(requestId)));
  /** Nobody but the person at the app confirms one: a phone paired with this computer may, once the app named the place and read the bot's project. */
  function respondRefusal(auth: RequestAuth, threadId: string, requestId: string, behavior: string): string | null {
    if (behavior === "deny") return null;
    const card = answered(threadId, requestId)?.card, ask = card?.moveAsk;
    if (!ask) return null;
    if (card!.requestId !== requestId) return OVER;
    return auth.kind === "loopback" && auth.trust !== "service" && auth.companionDevice !== undefined && confirmable(ask) ? null : ON_COMPUTER;
  }

  /** An answer on the card itself (`respondRefusal` let it through). True when it was one of these. */
  function answer(threadId: string, requestId: string, behavior: string | undefined): boolean {
    const message = answered(threadId, requestId);
    if (!message || (behavior === "allow" && message.card!.requestId !== requestId)) return false;
    const ask = message.card!.moveAsk!;
    if (behavior === "allow" && ask.state === "asking" && confirmable(ask)) { settle(threadId, message, "waiting", { by: deps.self, phone: true }); deps.tellApp(); }
    else if (behavior !== "allow" && moveAskOpen(ask.state)) { if (ask.state === "asking") settle(threadId, message, "declined", { declinedAt: now() }); else settle(threadId, message, "cancelled"); deps.tellApp(); }
    return true;
  }

  /** The one moment an ask turns into a move: nobody wrote since, and the bot is done. Asked again just before the move
   * begins, as the app may have been closed in between: until the bot is held for it, the person's word still counts. */
  function go(threadId: string, message: Message, wait = false): MoveAskCard {
    const ask = message.card!.moveAsk!, bot = store.botByThread(threadId);
    if (ask.state !== "waiting" && (ask.state !== "moving" || !bot || bot.movedTo)) return ask;
    if (!bot || bot.movedTo) return settle(threadId, message, "ended");
    if (newestLine(threadId) !== message.requestMessageId || deps.queued(bot.id, threadId)) return settle(threadId, message, "overtaken");
    return wait || ask.state === "moving" || deps.busy(bot.id) ? ask : settle(threadId, message, "moving");
  }

  /** The bot lives here now: settles its card, and has it go on once, unless the person wrote here first. The card is
   * marked in the same tick the turn is asked for, so a repeated ask never starts a second one. */
  function arrived(threadId: string, message: Message, at: MoveAskCard["place"]): MoveAskCard {
    const { wentOn: _wentOn, error: _error, landed: _landed, ...ask } = message.card!.moveAsk!, bot = store.botByThread(threadId)!;
    if (ask.state === "moved") return message.card!.moveAsk!;
    const requestMessageId = message.requestMessageId;
    const goesOn = Boolean(requestMessageId) && newestLine(threadId) === requestMessageId && !deps.queued(bot.id, threadId) && !deps.busy(bot.id);
    const moved = put(threadId, message, { ...ask, state: "moved", place: at, ...(goesOn ? { wentOn: true } : {}) });
    if (goesOn) {
      void deps.continueRequest(bot.id, arrivalText(at!.name, ask.note), { threadId, cardContinuation: true, requestMessageId: requestMessageId! }).catch((error: unknown) => {
        log(`move asks: the bot could not go on: ${error instanceof Error ? error.message : String(error)}`);
        const kept = row(threadId, message.id);
        if (kept) put(threadId, kept, { ...kept.card!.moveAsk!, wentOn: false });
      });
    }
    return moved;
  }

  function act(threadId: string, message: Message, body: MoveAskAct): MoveAskCard | string | { over: true } {
    const ask = message.card!.moveAsk!;
    switch (body.act) {
      case "suggest": {
        if (ask.state !== "asking" || ask.stays) return ask;
        const found = suggestMovePlace(ask.to, body.places), { place: _place, code: _code, ...rest } = ask;
        return put(threadId, message, { ...rest, ...(found ? { place: { key: found.key, kind: found.kind, name: found.name } } : {}) });
      }
      case "code": return ask.state === "asking" && ask.place?.key === body.place ? put(threadId, message, { ...ask, code: body.code }) : ask;
      case "accept": {
        if (ask.stays) return "This card moves nothing.";
        // Pressed twice on one computer; another computer's yes, or this one's phone, stands.
        if (ask.state !== "asking") return ask.state === "waiting" && !ask.phone && ask.by === body.by && ask.place?.key === body.place.key ? ask : OVER;
        if (newestLine(threadId) !== message.requestMessageId) return settle(threadId, message, "overtaken");
        const { error: _error, ...rest } = ask;
        // Another computer's app calls itself "computer": here, that is a computer by its name.
        return put(threadId, message, { ...rest, state: "waiting", by: body.by, place: body.place.kind === "this-computer" && body.by !== deps.self ? { ...body.place, kind: "home-computer" } : body.place });
      }
      case "go": return go(threadId, message, body.wait === true);
      case "cancel": return moveAskOpen(ask.state) || ask.state === "moving" ? settle(threadId, message, offersOnly(ask) ? "ended" : "cancelled") : ask;
      case "refused": {
        if (ask.state !== "waiting" && ask.state !== "moving") return ask;
        const { by, phone: _phone, place: _place, code: _code, ...rest } = ask;
        // It asks again. A place another computer's app named is not one this computer's phone could confirm: its own app names one.
        const again = askAgain(threadId, message, { ...rest, ...(by === deps.self && ask.place ? { place: ask.place } : {}), state: "asking", error: body.error });
        deps.tellApp();
        return again;
      }
      case "moved": return ask.state !== "waiting" && ask.state !== "moving" ? ask : put(threadId, message, { ...ask, state: "moved", ...(body.wentOn === undefined ? {} : { wentOn: body.wentOn }) });
      case "arrived": {
        const bot = store.botByThread(threadId);
        if (!bot || bot.movedTo) return "This bot doesn't live here yet.";
        // Asked again, one that moved answers the same. One that still asks, or ended by anything but the arrival, never has
        // the bot go on.
        return ask.state === "waiting" || ask.state === "moving" || ask.state === "moved" || ask.landed ? arrived(threadId, message, body.place) : { over: true };
      }
    }
  }

  const view = ({ threadId, message }: { threadId: string; message: Message }): MoveAskView[] => {
    const bot = store.botByThread(threadId);
    return bot ? [{ id: message.card!.requestId!, botId: bot.id, threadId, bot: bot.name, ask: message.card!.moveAsk! }] : [];
  };

  /** GET /api/move-asks lists the asks not settled yet, and says when a tool waits for the places (`wanted`), which
   * POST /api/move-asks { places } answers; POST /api/move-asks/:id { act } is the app's word on one. */
  const routes: RouteHandler = async ({ req, res, path, method, auth, json, readBody }) => {
    const [, id] = /^\/api\/move-asks(?:\/([\w-]{1,128}))?$/u.exec(path) ?? [];
    if (!id && path !== "/api/move-asks") return PASS;
    if (!deps.owner(auth)) { req.resume(); return json(res, 403, { error: NOT_OWNER }); }
    if (!id && method === "POST") {
      const listed = z.object({ places: placesSchema, copies: z.boolean().optional() }).safeParse(await readBody(req, 64 * 1024));
      if (!listed.success) return json(res, 400, { error: "send { places }" });
      for (const done of waiting) done(listed.data);
      return json(res, 200, { v: 1 });
    }
    if (!id) {
      if (method !== "GET") { req.resume(); return json(res, 405, { error: "method not allowed" }); }
      return json(res, 200, { v: 1, ...(waiting.size ? { wanted: true } : {}), asks: every().filter(({ message }) => ["asking", "waiting", "moving"].includes(message.card!.moveAsk!.state)).flatMap(view) });
    }
    if (method !== "POST") { req.resume(); return json(res, 405, { error: "method not allowed" }); }
    const parsed = bodySchema.safeParse(await readBody(req, 64 * 1024));
    if (!parsed.success) return json(res, 400, { error: SEND });
    const found = find(id);
    if (!found) return json(res, 404, { error: "This card is no longer here." });
    const done = act(found.threadId, found.message, parsed.data);
    if (typeof done === "string") return json(res, 409, { error: done });
    return "over" in done ? json(res, 409, { error: OVER, over: true }) : json(res, 200, { v: 1, ask: done });
  };

  /** Inside index.ts's /api/internal/ block, after the capability bearer is checked: this route, or PASS. */
  async function internal(ctx: { method: string; path: string; res: ServerResponse; json: typeof sendJson; turn: Turn; readBody: () => Promise<unknown> }): Promise<typeof PASS | void> {
    if (ctx.method !== "POST" || ctx.path !== "/api/internal/move-asks") return PASS;
    const body = await ctx.readBody();
    const said = raise(ctx.turn, body, deps.active(ctx.turn) && askedLine(ctx.turn) ? await placesNow() : null);
    ctx.json(ctx.res, said.status, said.body);
  }

  return {
    raise, internal, routes, respondRefusal, answer,
    /** A bot that can move by itself: `ask_to_move` is offered to it. "offer": one that can't, on the person's computer,
     * whose tool can bring up the My Cloud offer alone; never by what the person has or bought, so its tools stay the same. */
    offered(botId: string): boolean | "offer" {
      const bot = store.bot(botId);
      if (bot && deps.desktop && stays(bot)) return bot.movedTo || bot.home ? false : "offer";
      return Boolean(bot && !bot.defaultBot && !bot.chiefOfStaff && !bot.movedTo && !bot.home) && deps.moves();
    },
    /** The bot arrived here, by whichever move: a card it brought that still asks speaks of the place it left, so it ends.
     * One on its way may be this very move's: it waits for that move's word (`arrived`) first, which counts later too. */
    landed(botId: string): void {
      const brought = every().filter(({ threadId }) => store.botByThread(threadId)?.id === botId);
      const end = (...states: MoveAskState[]) => {
        for (const { threadId, message: { id } } of brought) { const card = row(threadId, id); if (card && states.includes(card.card!.moveAsk!.state)) settle(threadId, card, "ended", { landed: true }); }
      };
      end("asking");
      setTimeout(() => end("waiting", "moving"), LANDED_MS).unref?.();
    },
    /** The conversation was stopped: a card not confirmed yet, or still waiting for the reply, moves nothing. */
    cancel(threadId: string): void {
      for (const id of open.get(threadId) ?? []) { const card = row(threadId, id); if (card) settle(threadId, card, "ended"); }
    },
  };
}
export type MoveAsks = ReturnType<typeof createMoveAsks>;
