// An app an owner or admin connects in Apps for the first time goes to the bots as the Apps page has always given it: to
// each bot whose apps are on and that lacks it, and to the bot the page was opened from even with its apps off. The server
// gives it once the app turns connected, so it lands whether or not the page is still open.
import { appSwitchPatch, botAppScope, type AccessBot } from "../../shared/bot-app-access.ts";

export type GrantBot = AccessBot & { id: string; hidden?: boolean; defaultBot?: { person?: string } };
/** One app as a read of the connected apps finds it. */
export type AppState = { connected: boolean; accounts?: ReadonlyArray<{ id: string; status: string }> };

export interface AppConnectGrantsDeps<B extends GrantBot> {
  bots(): readonly B[];
  /** The bot's model can use connected apps. */
  usesApps(bot: B): boolean;
  status(slug: string): Promise<AppState | undefined>;
  give(botId: string, patch: AccessBot): void;
  /** Why the organization's rules refuse this app now. */
  refusal(slug: string): string | undefined;
}

/** How often a Connect is read: as the Apps page polls it for two minutes, then less often. */
const READ_MS = 5_000, FRESH_MS = 2 * 60_000, LATER_READ_MS = 30_000;
/** A sign-in left open longer than this gives the app to no bot. */
const WATCH_MS = 15 * 60_000;
const ACTIVE = /^active$/i;

/** This Connect added a working account: one not working when it started, or, without an account list, the app turned
 * connected. Nothing known of the start trusts the Apps page, which asked only for a first connection. */
function connectedNow(before: AppState | undefined, now: AppState | undefined): boolean {
  if (!now?.connected) return false;
  const known = new Set((before?.accounts ?? []).filter((account) => ACTIVE.test(account.status)).map((account) => account.id));
  const accounts = now.accounts ?? [];
  return accounts.length ? accounts.some((account) => ACTIVE.test(account.status) && !known.has(account.id)) : before?.connected !== true;
}

export function createAppConnectGrants<B extends GrantBot>(deps: AppConnectGrantsDeps<B>) {
  type Watch = { fromBot: string | null; before: AppState | undefined; started: number; timer?: ReturnType<typeof setTimeout> };
  const watches = new Map<string, Watch>();
  const end = (slug: string, watch: Watch) => {
    if (watches.get(slug) !== watch) return false;
    clearTimeout(watch.timer);
    watches.delete(slug);
    return true;
  };
  const giveOne = (slug: string, bot: B, fromBot: string | null) => {
    if (bot.hidden || bot.defaultBot?.person || !deps.usesApps(bot) || botAppScope(bot, slug) !== null) return;
    if (bot.composio === false && bot.id !== fromBot) return;
    const patch = appSwitchPatch(bot, [], slug, true);
    if (Object.keys(patch).length) deps.give(bot.id, patch);
  };
  const give = (slug: string, watch: Watch) => {
    if (!end(slug, watch) || deps.refusal(slug)) return;
    for (const bot of deps.bots()) {
      try {
        giveOne(slug, bot, watch.fromBot);
      } catch (error) {
        console.warn(`[apps] could not give ${slug} to bot ${bot.id}:`, error);
      }
    }
  };
  const stop = (slug: string) => {
    const watch = watches.get(slug);
    if (watch) end(slug, watch);
  };
  const readLater = (slug: string, watch: Watch) => {
    watch.timer = setTimeout(() => {
      if (watches.get(slug) !== watch) return;
      if (Date.now() - watch.started >= WATCH_MS) return void end(slug, watch);
      void deps.status(slug).then((now) => (connectedNow(watch.before, now) ? give(slug, watch) : readLater(slug, watch)), () => readLater(slug, watch));
    }, Date.now() - watch.started < FRESH_MS ? READ_MS : LATER_READ_MS);
    watch.timer.unref?.();
  };

  return {
    /** After an app's first Connect in Apps started: it goes to the bots once it connects. `fromBot`: the bot Apps was opened
     * from. `before`: the app as read while the sign-in page was made, before anyone could finish it. */
    watch(slug: string, fromBot: string | null, before: AppState | undefined): void {
      stop(slug);
      const watch: Watch = { fromBot, before, started: Date.now() };
      watches.set(slug, watch);
      readLater(slug, watch);
    },
    /** A later Connect of the app that asks for no grant: the one before it gives nothing. */
    stop,
    /** What another read of these apps found (the Apps page's poll): a watched app now connected is given at once. */
    seen(states: Readonly<Record<string, AppState | undefined>>): void {
      for (const [slug, state] of Object.entries(states)) {
        const watch = watches.get(slug);
        if (watch && connectedNow(watch.before, state)) give(slug, watch);
      }
    },
  };
}
