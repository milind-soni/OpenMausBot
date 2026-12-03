// An app an owner or admin connects in Apps for the first time goes to the bots as the Apps page has always given it: to
// each bot whose apps are on and that lacks it, and to the bot the page was opened from even with its apps off. The server
// gives it once the app turns connected, so it lands whether or not the page is still open.
import { appSwitchPatch, botAppScope, type AccessBot } from "../../shared/bot-app-access.ts";

export type GrantBot = AccessBot & { id: string; hidden?: boolean; defaultBot?: { person?: string } };

export interface AppConnectGrantsDeps<B extends GrantBot> {
  bots(): readonly B[];
  /** The bot's model can use connected apps. */
  usesApps(bot: B): boolean;
  connected(slug: string): Promise<boolean>;
  give(botId: string, patch: AccessBot): void;
  /** Why the organization's rules refuse this app now. */
  refusal(slug: string): string | undefined;
}

/** How often a Connect is read, as the Apps page polls it. */
const READ_MS = 5_000;
/** A sign-in left open longer than this gives the app to no bot. */
const WATCH_MS = 15 * 60_000;

export function createAppConnectGrants<B extends GrantBot>(deps: AppConnectGrantsDeps<B>) {
  type Watch = { fromBot: string | null; until: number; timer?: ReturnType<typeof setTimeout> };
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
      if (Date.now() >= watch.until) return void end(slug, watch);
      void deps.connected(slug).then((on) => (on ? give(slug, watch) : readLater(slug, watch)), () => readLater(slug, watch));
    }, READ_MS);
    watch.timer.unref?.();
  };

  return {
    /** After an app's first Connect in Apps started: it goes to the bots once it connects. `fromBot`: the bot Apps was opened from. */
    watch(slug: string, fromBot: string | null): void {
      stop(slug);
      const watch: Watch = { fromBot, until: Date.now() + WATCH_MS };
      watches.set(slug, watch);
      readLater(slug, watch);
    },
    /** A later Connect of the app that asks for no grant: the one before it gives nothing. */
    stop,
    /** What another read of these apps found (the Apps page's poll): a watched app now connected is given at once. */
    seen(states: Readonly<Record<string, { connected: boolean } | undefined>>): void {
      for (const [slug, state] of Object.entries(states)) {
        const watch = watches.get(slug);
        if (state?.connected && watch) give(slug, watch);
      }
    },
  };
}
