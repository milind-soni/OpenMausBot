// "Start watching": which bot is there for which app, the message that offers it, and the start itself, which only the
// person's press reaches.
import { randomUUID } from "node:crypto";

import type { WatchList, WatchRow } from "../../shared/app-watch.ts";
import type { WidgetAction } from "../../shared/widget.ts";
import { createAgentCard } from "../chat-widgets.ts";
import { ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import type { BotRecord } from "../store.ts";
import { watchedApp, watchedApps } from "./apps/index.ts";
import { offerCard, WATCH_LATER } from "./card.ts";
import { sameAccount, type Context } from "./context.ts";
import { watchPressed } from "./press.ts";
import { errorName } from "./state.ts";
import type { Note, Offer, Watch } from "./types.ts";

export interface Account { app: string; accountId: string; name: string }

const wordIn = (text: string, word: string) => new RegExp(`(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`, "iu").test(text);

/** The apps this bot is there for, all of one kind, or none. It only decides whether to offer. */
export function appOfBot(bot: Pick<BotRecord, "name" | "title" | "description" | "connectorScopes">): string[] {
  const allowed = Object.keys(bot.connectorScopes?.apps ?? {}), about = [bot.name, bot.title, bot.description].join("\n");
  const fits = watchedApps.flatMap(({ apps, words }) => {
    if (allowed.length && allowed.every((app) => apps.includes(app))) return [allowed];
    const said = words.filter((word) => wordIn(about, word)), named = apps.filter((app) => said.includes(app));
    return said.length ? [named.length ? named : [...apps]] : [];
  });
  return fits.length === 1 ? fits[0]! : [];
}

/** How long a person's question waits for an account's address, and how long one that did not come is not asked for again. */
const NAME_WAIT_MS = 4_000, NAME_AGAIN_MS = 10 * 60_000;
type Unnamed = Omit<Account, "name"> & { name?: string };

export type Offers = ReturnType<typeof createOffers>;

/** `begin`: another account is watched now. `goOn`: goes on with the accounts that were connected again. */
export function createOffers(ctx: Context, begin: () => void, goOn: () => Promise<void>) {
  const { deps, state } = ctx, { store } = deps;
  /** The bots whose accounts are being looked up for an offer. */
  const looking = new Set<string>();

  const holderOf = (account: Pick<Account, "app" | "accountId">): Watch | undefined => ctx.live().watches.find((one) => one.state === "on" && sameAccount(one, account));
  const botName = (botId: string) => ctx.botOf(botId)?.name ?? "";
  const offered = (botId: string, account: Pick<Account, "app"> & Partial<Account>) => state.get().offers.some((one) => one.botId === botId && one.accounts.some(({ app, accountId }) => app === account.app && (account.accountId ?? accountId) === accountId));
  /** Its watch of an account that is gone, which the person was told. */
  const lostBy = (botId: string, app: string) => state.get().watches.find((one) => one.botId === botId && one.app === app && one.state === "on" && one.lost && deps.mayUse(botId, app, one.accountId));
  /** Offered or watched before. Once the account is gone, one that came since may be offered too. */
  const known = (botId: string, app: string) => !lostBy(botId, app) && (offered(botId, { app }) || state.get().watches.some((one) => one.botId === botId && one.app === app));

  /** The connected accounts of these apps, with the names a person knows them by. Throws while they are not known. */
  async function accountsOf(botId: string, apps: readonly string[], which: (account: Omit<Account, "name">) => boolean = () => true): Promise<Account[]> {
    await goOn();
    const lists = await Promise.all(apps.map(async (app) => {
      const { accounts, whole } = await deps.connected(app);
      if (!whole && !accounts.length) throw new Error("the accounts are not known");
      return accounts.map(({ id, name }) => ({ app, accountId: id, name }));
    }));
    return named(botId, lists.flat().filter(which));
  }

  /** When an account's address last did not come. */
  const unread = new Map<string, number>();
  /** Reads the addresses that are not known yet, for a few seconds at most. */
  async function named(botId: string, all: Unnamed[]): Promise<Account[]> {
    await Promise.all(all.map(async (one) => {
      const key = JSON.stringify([botId, one.app, one.accountId]);
      if (ctx.knownOwn(one).length || ctx.now() - (unread.get(key) ?? -Infinity) < NAME_AGAIN_MS) return;
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<false>((done) => { timer = setTimeout(done, NAME_WAIT_MS, false); });
      const read = await Promise.race([ctx.own({ ...one, botId, threadId: "" }).then(() => true, () => false), late]);
      clearTimeout(timer);
      if (!read) unread.set(key, ctx.now());
    }));
    return knownNames(all);
  }
  /** The names a person knows these accounts by, no two alike. `name`: what the service calls it. */
  function knownNames(all: Unnamed[]): Account[] {
    const names = all.map((one) => ctx.knownOwn(one)[0] ?? one.name ?? watchedApp(one.app)!.name(one.app));
    return all.map((one, i) => ({ ...one, name: names.indexOf(names[i]!) === names.lastIndexOf(names[i]!) ? names[i]! : `${names[i]} ${names.slice(0, i + 1).filter((name) => name === names[i]).length}` }));
  }

  /** The message as it is now: what became of each account, and the buttons that are left. */
  function card(offer: Offer, buttons = !offer.closed) {
    return offerCard(offer, offer.accounts.map((account) => {
      const holder = holderOf(account);
      return holder && { botId: holder.botId, name: botName(holder.botId) };
    }), buttons, deps.language());
  }
  function show(offer: Offer, buttons?: boolean): void {
    const bot = ctx.botOf(offer.botId), message = store.messagesFor(offer.threadId).find((one) => one.watchCard === offer.id);
    if (!bot || !message) return;
    const updated = createAgentCard({ store, bot, threadId: offer.threadId, input: { tool: "update_widget", widget_id: message.id, widget: card(offer, buttons).card }, serverCard: true });
    if (!updated.ok) console.warn("app watch: an offer was refused");
    deps.wrote(bot, offer.threadId);
  }
  /** Who watches this account changed: every offer that names it says so. That is done, so one that can't be redrawn stops nothing. */
  function showAgain(account: Omit<Account, "name">): void {
    for (const offer of state.get().offers.filter(({ accounts }) => accounts.some((one) => sameAccount(one, account)))) {
      try { show(offer); } catch (error) { console.warn(`app watch: an offer was not redrawn: ${errorName(error)}`); }
    }
  }
  function update(id: string, next: (offer: Offer) => Offer): void {
    ctx.change((data) => ({ ...data, offers: data.offers.map((one) => (one.id === id ? next(one) : one)) }));
    const offer = state.get().offers.find((one) => one.id === id);
    if (offer) show(offer);
  }

  /** Saved before it is shown, so that a stop in between never brings it twice. */
  function post(botId: string, threadId: string, accounts: Account[]): boolean {
    const bot = ctx.botOf(botId)!, offer: Offer = { id: randomUUID(), botId, threadId, accounts };
    const before = state.get().offers.filter((one) => one.botId === botId && one.accounts.some(({ app }) => accounts.some((account) => account.app === app)));
    ctx.change((data) => ({ ...data, offers: [...data.offers.filter((one) => !before.includes(one)), offer] }));
    for (const one of before) show(one, false);
    const posted = createAgentCard({ store, bot, threadId, input: { tool: "show_widget", widget: card(offer).card }, serverCard: true, watchCard: offer.id });
    if (!posted.ok) ctx.change((data) => ({ ...data, offers: data.offers.filter((one) => one !== offer) }));
    else deps.wrote(bot, threadId);
    return posted.ok;
  }

  const mayOffer = (botId: string, threadId: string) => deps.on() && !deps.paused(botId) && ctx.there({ botId, threadId }) && deps.mayFollow(botId, threadId);

  /** Why this bot cannot watch this account now, for the person. */
  function refusal(place: Omit<Account, "name"> & { botId: string; threadId: string }): Note | null {
    const bot = botName(place.botId);
    if (!deps.on()) return { key: "watch.card.offerOff" };
    if (deps.paused(place.botId)) return { key: "watch.card.offerPaused", params: { bot } };
    if (!deps.mayUse(place.botId, place.app, place.accountId)) return ctx.noRight(place.app);
    return ctx.able(place) ? null : { key: "watch.card.offerNoChat", params: { bot } };
  }

  /** Security invariant: only a person's press comes here, on the message or in the settings, never a bot's call. Null: it
   *  is watched. `threadId`: where the bot tells what matters, or else its main chat. */
  async function start({ botId, app, accountId, threadId }: { botId: string; app: string; accountId: string; threadId?: string }): Promise<Note | null> {
    const bot = ctx.botOf(botId), unchecked: Note = { key: "watch.card.offerUnchecked" };
    if (!deps.on()) return { key: "watch.card.offerOff" };
    const chat = threadId ?? (bot && [deps.mainThread(bot), ...(bot.tasks ?? []).map((one) => one.threadId)].find((id) => id !== undefined && deps.mayFollow(botId, id)));
    if (!bot || !watchedApp(app)) return unchecked;
    if (!chat) return { key: "watch.card.offerNoChat", params: { bot: bot.name } };
    const place = { botId, threadId: chat, app, accountId }, early = refusal(place);
    if (early) return early;
    let gone: Watch | undefined;
    try {
      await goOn();
      const { accounts, whole } = await deps.connected(app), lost = lostBy(botId, app);
      if (whole && lost?.address === undefined && !accounts.some((one) => one.id === lost?.accountId)) gone = lost;
      const now = refusal(place);
      if (now) return now;
      if (!accounts.some((one) => one.id === accountId)) return whole ? { key: "watch.card.offerNoAccount", params: { app: watchedApp(app)!.name(app) } } : unchecked;
    } catch {
      return unchecked;
    }
    const { watches } = state.get(), mine = watches.find((one) => one.botId === botId && sameAccount(one, place)) ?? watches.find((one) => one.id === gone?.id);
    if (mine?.state === "on" && sameAccount(mine, place)) return null;
    // Its rules and what was not useful stay from before, also from an account that is gone and that nobody can know again.
    const { lost: _lost, ...before } = mine ?? { id: randomUUID(), rules: [] };
    const watch: Watch = { ...before, ...place, state: "on", startedAt: ctx.now() };
    const holder = state.set({ ...state.get(), watches: [...watches.filter((one) => one !== mine), watch] });
    if (holder !== undefined) return { key: "watch.card.offerTaken", params: { bot: botName(holder), account: await nameOf(watch) } };
    begin();
    showAgain(place);
    // Known from the start, for when the account has to be connected again.
    void ctx.own(place).catch(() => {});
    return null;
  }

  /** The name a person knows a watched account by. */
  async function nameOf({ botId, threadId, app, accountId }: Pick<Watch, "botId" | "threadId" | "app" | "accountId">): Promise<string> {
    const [address] = await ctx.own({ botId, threadId, app, accountId }).catch(() => []);
    return address ?? (await deps.connected(app).catch(() => null))?.accounts.find((one) => one.id === accountId)?.name ?? watchedApp(app)!.name(app);
  }

  return {
    start, nameOf, named, knownNames, accountsOf, holderOf, mayOffer, post, showAgain,

    /** The person's own turn with this bot is over: the one moment an offer comes by itself, once per bot and app. */
    turnDone(botId: string, threadId: string): void {
      const own = () => [...new Set([...appOfBot(ctx.botOf(botId)!), ...state.get().watches.filter((one) => one.botId === botId).map((one) => one.app)])];
      const wanted = () => (mayOffer(botId, threadId) ? own().filter((app) => !known(botId, app)) : []), apps = wanted();
      if (!apps.length || looking.has(botId)) return;
      looking.add(botId);
      void (async () => {
        const accounts = await accountsOf(botId, apps, ({ app, accountId }) => deps.mayUse(botId, app, accountId));
        const still = wanted(), here = accounts.filter((one) => still.includes(one.app));
        if (here.some((one) => !holderOf(one) && !offered(botId, one))) post(botId, threadId, here);
      })().catch((error: unknown) => console.warn(`app watch: nothing was offered: ${errorName(error)}`)).finally(() => { looking.delete(botId); });
    },

    /** Null: not a press on an offer. */
    press(bot: { id: string }, threadId: string, messageId: string, action: WidgetAction, auth: RequestAuth): "handled" | "refused" | null {
      const message = watchPressed(store, threadId, messageId, action);
      const offer = message && state.get().offers.find((one) => one.id === message.watchCard && one.threadId === threadId && one.botId === bot.id);
      if (!offer) return null;
      if (!ownerOrAdmin(auth)) return "refused";
      const at = Number((action.payload as { row?: unknown } | undefined)?.row), account = offer.accounts[at];
      if (offer.closed) show(offer);
      else if (action.type === WATCH_LATER) update(offer.id, (one) => ({ ...one, closed: true }));
      else if (account) {
        void start({ ...account, botId: bot.id, threadId }).then((note) => {
          update(offer.id, (one) => ({ ...one, accounts: one.accounts.map((other, i) => (i === at ? { app: other.app, accountId: other.accountId, name: other.name, ...(note ? { note } : {}) } : other)) }));
        }).catch((error: unknown) => console.warn(`app watch: a watch was not started: ${errorName(error)}`));
      }
      return "handled";
    },

    async list(): Promise<WatchList> {
      if (!deps.on()) return { watches: [], canWatch: [] };
      await goOn();
      const row = (botId: string, { app, accountId, name }: Account): WatchRow => ({ botId, app, appName: watchedApp(app)!.name(app), accountId, account: name });
      let unchecked = false;
      const [watches, canWatch] = await Promise.all([
        Promise.all(ctx.live().watches.filter((one) => one.state === "on").map(async (one) => ({ id: one.id, ...row(one.botId, { ...one, name: await nameOf(one) }) }))),
        Promise.all(store.bots.filter((bot) => !deps.paused(bot.id)).map(async (bot) =>
          (await accountsOf(bot.id, appOfBot(bot), (one) => !holderOf(one)).catch(() => { unchecked = true; return []; })).map((one) => row(bot.id, one)))),
      ]);
      return { watches, canWatch: canWatch.flat(), ...(unchecked ? { unchecked } : {}) };
    },
  };
}
