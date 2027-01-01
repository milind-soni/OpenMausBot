import { randomUUID } from "node:crypto";
import { join } from "node:path";

import type { ConnectorCall } from "../../shared/outbound.ts";
import { ask } from "../bot-suggestions/ask.ts";
import { createAgentCard } from "../chat-widgets.ts";
import type { BuiltCard } from "../host/brief-cards.ts";
import { localDate, validZone } from "../host/check-plan.ts";
import { clip } from "../host/text-clip.ts";
import { clean } from "../records-block.ts";
import type { SideJobText } from "../side-jobs.ts";
import type { BotRecord, Store } from "../store.ts";
import { watchedApp } from "./apps/index.ts";
import { holdsSecret } from "./check.ts";
import type { WatchChatLine } from "./prompts.ts";
import { nowText } from "./hours.ts";
import { listenerFor } from "./sift.ts";
import { createWatchState, errorName, seenKey, type WatchData } from "./state.ts";
import { FOLLOW_MS, type AppReads, type Card, type Followed, type Happening, type Item, type Listener, type Note, type Round, type Sending, type Settles, type Watch, type WatchedApp } from "./types.ts";

const LIMITS = { decide: 40, write: 15 };
const LINE_CHARS = 120;
const OWN_AGAIN_MS = 60 * 60_000;

export interface AppWatchDeps {
  store: Pick<Store, "bots" | "taskByThread" | "groupByThread" | "messagesFor" | "appendMessage" | "patchMessage" | "patchTask">;
  dataDir: string;
  /** The person's setting. */
  on(): boolean;
  /** It was on in the home a bot comes from: on here too, unless the person chose here. Throws when that cannot be saved. */
  turnOn(): void;
  paused(botId: string): boolean;
  /** The owner's own chat with this bot: not a room, a guest's or the team's. */
  mayFollow(botId: string, threadId: string): boolean;
  /** Whether the bot may use this connected account: with the tools that read it, and with `tool`. */
  mayUse(botId: string, app: string, accountId: string, tool?: string): boolean;
  /** Whether the rules of this place let bots use the app at all; a bot's own Access comes after that. */
  appAllowed(app: string): boolean;
  /** The account a call used: the one it named, or the bot's own for this app. Null when there is no telling, undefined while that is not known yet. */
  accountId(botId: string, app: string, named: string | undefined): string | null | undefined;
  reads(botId: string, app: string, accountId: string): AppReads;
  /** Makes one call in this account, and gives the app's answer. `dispatch` runs right before it goes out, and a throw there
   *  stops it. Throws a `ToolAnswerError` when the app refused. */
  send(botId: string, app: string, accountId: string, call: ConnectorCall, dispatch: () => void): Promise<unknown>;
  /** Calls with no tools on the bot's own AI account, or null when there can be none. */
  writer(botId: string): SideJobText | null;
  /** The person's and the bot's own lines, oldest first. */
  chat(botId: string, threadId: string): readonly WatchChatLine[];
  /** The accounts of this app that are connected and work now; `whole`: none is missing. Throws when nobody can tell. */
  connected(app: string): Promise<{ accounts: { id: string; name?: string }[]; whole: boolean }>;
  /** The bot's main chat. */
  mainThread(bot: BotRecord): string | undefined;
  /** What the inbox check did with this item: "settled", told there or not worth it, or "held" by a run that may still give it back. */
  toldElsewhere(happening: Happening): "settled" | "held" | undefined;
  memory(botId: string): string;
  /** `title` is all a banner or a lock screen may show. */
  notify(bot: BotRecord, threadId: string, title: string, urgent: boolean): void;
  wrote(bot: BotRecord, threadId: string): void;
  /** `wanted()` has another answer now. */
  watchesChanged(): void;
  timeZone(): string | undefined;
  /** A language code, such as "de". */
  language(): string | undefined;
  /** Runs `run` once after `ms`. One that is lost costs at most a tick. */
  schedule(ms: number, run: () => Promise<void>): void;
  now?(): number;
}

export type Row = Watch | Followed;
export type Chat = Pick<Row, "botId" | "threadId">;
export type Place = Pick<Row, "botId" | "threadId" | "app" | "accountId">;
type Account = Pick<Row, "app" | "accountId">;

export const rowOf = (listener: Listener): Row => ("watch" in listener ? listener.watch : listener.followed);
export const sameAccount = (one: Account, other: Account) => one.app === other.app && one.accountId === other.accountId;
export const keyOf = (item: Item) => seenKey(item.happening);
export const appOf = ({ app }: { app: string }): WatchedApp => watchedApp(app)!;
/** Whether what went to `to` went to nobody but the person. */
export const onlyMine = (app: string, to: readonly string[], own: readonly string[]) => to.length > 0 && to.every((one) => appOf({ app }).mine(one, own));
export type Context = ReturnType<typeof createContext>;

/** What every part of the engine stands on. After any await the bots, the setting and the state may all be others. */
export function createContext(deps: AppWatchDeps) {
  const { store } = deps;
  const now = deps.now ?? Date.now;
  const state = createWatchState(join(deps.dataDir, "app-watch.json"), now);
  const ownOf = new Map<string, { own: string[]; botId?: string; until?: number }>();

  const zone = () => validZone(deps.timeZone()) ?? "UTC";
  const today = () => localDate(now(), zone());
  const botOf = (botId: string) => store.bots.find((bot) => bot.id === botId);
  const accountOf = (botId: string) => botOf(botId)?.modelSelection.instanceId;
  /** Nobody was told of these: the inbox check may, or a bot that still listens there, whose check goes back for them. */
  const giveBack = (data: WatchData, items: readonly Item[]): WatchData => {
    const keys = items.map(keyOf);
    return {
      ...data, seen: data.seen.filter((key) => !keys.includes(key)),
      checks: data.checks.map((check) => {
        const left = Math.min(check.left ?? Infinity, ...items.filter(({ happening }) => sameAccount(happening, check) && now() - happening.at <= FOLLOW_MS).map(({ happening }) => happening.at));
        return left === Infinity ? check : { ...check, left };
      }),
    };
  };
  const change = (next: (data: WatchData) => WatchData) => { state.set(next(state.get())); };

  const there = ({ botId, threadId }: Chat) => botOf(botId) !== undefined && store.taskByThread(botId, threadId) !== undefined;
  /** The bot's main chat, or else another where it may tell the person something. */
  const mainChat = (botId: string) => {
    const bot = botOf(botId);
    return bot && [deps.mainThread(bot), ...(bot.tasks ?? []).map((one) => one.threadId)].find((id) => id !== undefined && deps.mayFollow(botId, id));
  };
  const able = (row: Place) => deps.on() && there(row) && !deps.paused(row.botId) && deps.mayFollow(row.botId, row.threadId) && deps.mayUse(row.botId, row.app, row.accountId);
  /** The state without what a deleted bot or chat left behind, and the watches that wait for a chat. */
  const live = (): WatchData => ({ ...state.get(), watches: state.get().watches.filter(there), followed: state.get().followed.filter(there) });
  /** Who hears of news now. A bot that may not use the account hears nothing of a conversation there: the bot that watches it does. */
  const hears = (): WatchData => {
    const data = live();
    return { ...data, followed: data.followed.filter((one) => deps.mayUse(one.botId, one.app, one.accountId)) };
  };
  const open = (one: Followed) => !one.closed && now() - one.startedAt <= FOLLOW_MS;
  const readsOf = (row: Place) => deps.reads(row.botId, row.app, row.accountId);
  /** The person's own addresses in this account, read once; those this bot could read only in part are read again after an hour. */
  async function own(row: Place): Promise<string[]> {
    const key = JSON.stringify([row.app, row.accountId]), known = ownOf.get(key);
    if (known && (known.until === undefined || (known.botId === row.botId && now() < known.until))) return known.own;
    const found = await appOf(row).own(readsOf(row), row.app);
    ownOf.set(key, { own: found.own, ...(found.whole ? {} : { botId: row.botId, until: now() + OWN_AGAIN_MS }) });
    return found.own;
  }
  /** What the bot itself wrote there; "" when that cannot be read. */
  const ownText = async (one: Followed): Promise<string> =>
    (one.itemId === undefined ? "" : appOf(one).read(readsOf(one), { app: one.app, itemId: one.itemId }).then((mail) => mail?.body.trim() ?? "", () => ""));
  const conversation = async (row: Place, subjectId: string, since: number, round?: Round) =>
    appOf(row).conversation(readsOf(row), { app: row.app, accountId: row.accountId, subjectId }, since, await own(row), round);

  /** `id`: the message that settles this. Another bot's unfinished one stays for `recover`. `untold`: given back, in the same save. */
  function settle({ items, answered = [], offered = [], id }: Pick<Settles, "items"> & Partial<Sending>, untold: readonly Item[] = []): void {
    change(({ sending, ...data }) => ({
      ...giveBack(data, untold),
      ...(sending && sending.id !== id ? { sending } : {}),
      items: data.items.filter((item) => !items.includes(keyOf(item))),
      followed: data.followed.map((one) => ({ ...one, ...(answered.includes(one.id) ? { answeredAt: now() } : {}), ...(offered.includes(one.id) ? { followUpAt: now() } : {}) })),
    }));
  }

  /** The follows a message in this conversation answers. */
  const answeredBy = (happening: Happening, followed?: Followed): string[] => state.get().followed
    .filter((one) => sameAccount(one, happening) && one.startedAt <= happening.at && (one.subjectId === happening.subjectId || one.id === followed?.id)).map((one) => one.id);

  /** Settled before its alert: a stop in between can lose the alert, never repeat it. */
  function finish(sending: Sending): void {
    settle(sending);
    if (deps.on() && there(sending)) tellPerson(botOf(sending.botId)!, sending.threadId, sending.title, sending.urgent);
  }

  /** Ends a message a stop, or a failed write, left half done. */
  function recover(): void {
    const { sending } = state.get();
    if (!sending) return;
    if (store.messagesFor(sending.threadId).some((message) => message.watchCard === sending.id)) finish(sending);
    else change(({ sending: _sending, ...data }) => ({ ...data, cards: data.cards.filter((one) => one.id !== sending.id) }));
  }

  /** Settles news nobody will be told of. `untold`: the inbox check may still tell it. Somebody did answer, so no follow-up may say otherwise; mail nobody read may be an automatic answer. */
  function drop(items: readonly Item[], untold = false): void {
    const rows = live();
    settle({ items: items.map(keyOf), answered: items.filter(({ happening }) => happening.automatic !== undefined).flatMap(({ happening }) => {
      const listener = listenerFor(rows, happening);
      return answeredBy(happening, listener && "followed" in listener ? listener.followed : undefined);
    }) }, untold ? items : []);
  }

  function tellPerson(bot: BotRecord, threadId: string, title: string, urgent: boolean): void {
    // The message is settled, so this is the alert's only chance: nothing before it may stop it.
    for (const mark of [() => store.patchTask(bot.id, threadId, { unread: true }), () => deps.wrote(bot, threadId)]) {
      try { mark(); } catch (error) { console.warn(`app watch: a chat was not marked: ${errorName(error)}`); }
    }
    deps.notify(bot, threadId, title, urgent);
  }

  return {
    deps, state, now, zone, today, botOf, accountOf, change, giveBack, there, mainChat, able, live, hears, open, settle, drop, recover, answeredBy, tellPerson, own, ownText, conversation,
    reads: readsOf,
    nowText: () => nowText(now(), zone()),
    /** Why a bot that may not use this app cannot: only its own Access is the person's to change. */
    noRight: (app: string): Note => ({ key: deps.appAllowed(app) ? "watch.card.lostAccess" : "watch.card.lostRules", params: { app: appOf({ app }).name(app) } }),
    language(): string {
      try { return new Intl.DisplayNames(["en"], { type: "language" }).of(deps.language() ?? "en") ?? "English"; } catch { return "English"; }
    },

    /** Changes these items where they still wait. */
    update(items: readonly Item[], more: Partial<Item>): void {
      const keys = items.map(keyOf);
      if (keys.length) change((data) => ({ ...data, items: data.items.map((item) => (keys.includes(keyOf(item)) ? { ...item, ...more } : item)) }));
    },
    knownOwn: (account: Account) => ownOf.get(JSON.stringify([account.app, account.accountId]))?.own ?? [],
    /** Whether the person wrote in the conversation after this happened. */
    async answered(row: Row, { subjectId, at }: Happening): Promise<boolean> {
      const { said } = await conversation(row, subjectId, at);
      return said.some(({ happening, mine }) => mine && happening.at > at && !state.get().botSent.some((one) => one.key === seenKey(happening)));
    },
    stillHears: (happening: Happening, row: Row): boolean => {
      const listener = listenerFor(hears(), happening);
      return listener !== null && rowOf(listener).id === row.id && able(row);
    },

    /** Security invariant: a chat is read, and written in, only on the AI account its bot runs on. In one with a model of
     *  its own on another account, only the server's own lines appear. */
    ownAi({ botId, threadId }: Chat): boolean {
      const account = accountOf(botId);
      return (store.taskByThread(botId, threadId)?.modelSelection?.instanceId ?? account) === account;
    },
    /** One more call of the day, counted before it is made; false when there is none left. */
    spend(botId: string, kind: keyof typeof LIMITS): boolean {
      const counted = state.get().counts[botId];
      if (counted?.day === today() && counted[kind] >= LIMITS[kind]) return false;
      state.count(botId, kind, today());
      return true;
    },
    /** The answer, or null when the call failed. */
    async ask(botId: string, writer: SideJobText, prompt: string, may: () => boolean): Promise<string | null> {
      const account = accountOf(botId);
      try {
        return (await ask(writer, prompt, () => accountOf(botId) === account && may())).trim() || null;
      } catch (error) {
        console.warn(`app watch: a call for ${botId} failed: ${errorName(error)}`);
        return null;
      }
    },

    /** What a line of the server's may show of a stranger's words; "" for a title that holds a secret, `nobody` for such a name or none. */
    safe(happening: Happening, body: string, nobody = appOf(happening).name(happening.app)): { who: string; title: string } {
      const source = { title: happening.title, body: body || happening.preview };
      const line = (text: string) => { const whole = clean(text, Infinity); return holdsSecret(whole, source) ? "" : clip(whole, LINE_CHARS); };
      return { who: line(appOf(happening).who(happening.from)) || nobody, title: line(happening.title) };
    },

    /** Saved as going out, then the message, then what it settles, then its alert. `pressed`: the card, when it has buttons. */
    post({ botId, threadId }: Chat, { card, summary }: BuiltCard, urgent: boolean, settles: Settles, pressed?: Card): void {
      // One is kept at a time. While an unfinished one cannot be settled this throws, and the new one waits.
      recover();
      if (!settles.items.every((key) => state.get().items.some((item) => keyOf(item) === key))) return;
      const bot = botOf(botId)!, sending = { id: pressed?.id ?? randomUUID(), botId, threadId, title: summary, urgent, ...settles };
      change((data) => ({ ...data, sending, cards: pressed ? [...data.cards, pressed] : data.cards }));
      const posted = createAgentCard({ store, bot, threadId, input: { tool: "show_widget", widget: card }, serverCard: true, watchCard: sending.id });
      if (posted.ok) return finish(sending);
      // Nobody was told, so what it is about waits for the next pass.
      console.warn("app watch: a card was refused");
      recover();
    },
  };
}
