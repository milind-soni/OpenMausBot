// watch_app: what a bot can do about watching when the person asks it to. It can never start: that is the person's press.
import { recordsText, clean } from "../records-block.ts";
import { clip } from "../host/text-clip.ts";
import { watchedApp, watchedApps } from "./apps/index.ts";
import type { Context } from "./context.ts";
import { appOfBot, type Offers } from "./offer.ts";
import type { Watch } from "./types.ts";

const RULE_MAX = 300;
const RULES_MAX = 20;
const LISTED = 30;
const STRANGERS = "strangers: what others wrote in a connected app";

export const WATCH_ACTIONS = ["start", "stop", "status", "rule"] as const;
export interface WatchAsk { action: (typeof WATCH_ACTIONS)[number]; app?: string; account?: string; rule?: string; remove?: boolean }
/** `own`: a turn the person started themselves, in their own chat with this bot. */
export interface WatchAsker { botId: string; threadId: string; own: boolean }
export interface WatchAnswer { ok: boolean; text: string }

const said = (text: string): WatchAnswer => ({ ok: true, text });
const no = (text: string): WatchAnswer => ({ ok: false, text });
const same = (one: string, other: string) => one.trim().toLowerCase() === other.trim().toLowerCase();
const appName = (app: string) => watchedApp(app)!.name(app);

export function createAsk(ctx: Context, offers: Offers, stop: (id: string) => boolean) {
  const { deps, state } = ctx;
  type Named = Watch & { name: string };
  const label = ({ app, name }: { app: string; name: string }) => (name === appName(app) ? name : `${appName(app)} (${name})`);
  const isApp = (app: string, asked: string | undefined) => asked === undefined || same(app, asked) || same(appName(app), asked);
  const isAccount = (one: { accountId: string; name: string }, asked: string | undefined) => asked === undefined || same(one.accountId, asked) || same(one.name, asked);
  const rulesText = ({ rules }: Pick<Watch, "rules">) => (rules.length ? `Rules, all of them:\n${rules.map((rule) => `- ${rule}`).join("\n")}` : "No rules.");

  async function mine(botId: string, { app, account }: Pick<WatchAsk, "app" | "account">): Promise<Named[]> {
    const watches = ctx.live().watches.filter((one) => one.state === "on" && one.botId === botId && isApp(one.app, app));
    return (await Promise.all(watches.map(async (one) => ({ ...one, name: await offers.nameOf(one) })))).filter((one) => isAccount(one, account));
  }

  async function start({ botId, threadId }: WatchAsker, { app, account }: WatchAsk): Promise<WatchAnswer> {
    const all = watchedApps.flatMap(({ apps }) => apps), own = appOfBot(ctx.botOf(botId)!);
    const apps = app === undefined ? own.length ? own : all : all.filter((one) => isApp(one, app));
    if (!apps.length) return no(`That app can't be watched. These can: ${all.map(appName).join(", ")}.`);
    let accounts;
    try { accounts = (await offers.accountsOf(botId, apps)).filter((one) => isAccount(one, account)); } catch { return no("The connected apps could not be checked just now. Try again in a minute."); }
    if (!accounts.length) return no(`No such account of ${apps.map(appName).join(" or ")} is connected. The person connects one in Apps.`);
    const taken = accounts.flatMap((one) => { const holder = offers.holderOf(one); return holder ? [holder.botId === botId ? `You already watch ${label(one)}.` : `${ctx.botOf(holder.botId)?.name} already watches ${label(one)}. Only one bot watches an account.`] : []; });
    if (taken.length === accounts.length) return said(taken.join(" "));
    if (!offers.mayOffer(botId, threadId) || !offers.post(botId, threadId, accounts)) return no("The offer could not be shown here.");
    return said(["The person now sees a card here with Start watching. You watch nothing until they press it, and you can't press it for them. Say one short sentence: one press starts it, and then you tell them in this chat what matters.", ...taken].join(" "));
  }

  async function rule({ botId }: WatchAsker, ask: WatchAsk): Promise<WatchAnswer> {
    const text = clip(clean(ask.rule ?? "", Infinity).replace(/\s+/g, " ").trim(), RULE_MAX), [watch, ...more] = await mine(botId, ask);
    if (!watch) return no("You are not watching that.");
    if (more.length) return no(`Say for which account: ${[watch, ...more].map(label).join(", ")}.`);
    if (!text) return no("Say the rule in one sentence.");
    const now = () => state.get().watches.find((one) => one.id === watch.id && one.state === "on")?.rules, before = now();
    if (!before) return no("You are not watching that.");
    const others = before.filter((one) => !same(one, text));
    if (ask.remove && others.length === before.length) return no(`There is no such rule for ${label(watch)}. ${rulesText({ rules: before })}`);
    if (!ask.remove && others.length >= RULES_MAX) return no(`${label(watch)} has ${RULES_MAX} rules, which is the most. Remove one first. ${rulesText({ rules: before })}`);
    const rules = ask.remove ? others : [...others, text];
    ctx.change((data) => ({ ...data, watches: data.watches.map((one) => (one.id === watch.id ? { ...one, rules } : one)) }));
    return said(`${label(watch)}. ${rulesText({ rules })}\nTell the person all of them as they are now. A rule only changes what you tell them.`);
  }

  async function status({ botId }: WatchAsker, ask: WatchAsk): Promise<WatchAnswer> {
    const watches = await mine(botId, ask);
    const followed = ctx.live().followed.filter((one) => one.botId === botId && ctx.open(one) && isApp(one.app, ask.app)).sort((a, b) => b.startedAt - a.startedAt);
    return said([
      ...(watches.length ? watches.map((one) => [
        `You watch ${label(one)}${one.lost ? ", but can't read it now" : ""}. ${rulesText(one)}`,
        ...(one.notUseful?.length ? ["The person did not find these useful:", recordsText(STRANGERS, one.notUseful.map(({ from, title }) => `- ${clean(title, 200)} from ${clean(from, 200)}`).join("\n"))] : []),
      ].join("\n")) : ["You are not watching any app."]),
      ...(followed.length ? [`Conversations you follow until somebody answers, because you wrote there:\n${recordsText(STRANGERS, followed.slice(0, LISTED).map(({ app, title, to }) => `- ${appName(app)}: ${clean(title, 200)}, to ${clean(to.join(", "), 200)}`).join("\n"))}${followed.length > LISTED ? "\nAnd older ones." : ""}`] : ["You follow no conversation."]),
    ].join("\n\n"));
  }

  /** What the bot does in place of an automation on `event`, when all the person wants is to be told. It changes nothing.
   *  Null: that event is not one a watch tells of, or this bot can't watch it for them from here. `account`: an id or a name. `existing`: that automation is there already. */
  async function watchInstead({ botId, threadId, own }: WatchAsker, { app, event, account, existing }: { app: string; event: string; account?: string; existing?: boolean }): Promise<string | null> {
    if (!own || !offers.mayOffer(botId, threadId) || watchedApp(app)?.newItem(app) !== event) return null;
    const { accounts } = await deps.connected(app).catch(() => ({ accounts: [] }));
    const usable = accounts.filter(({ id, name = "" }) => deps.mayUse(botId, app, id) && isAccount({ accountId: id, name }, account));
    if (!usable.length) return null;
    const holders = usable.flatMap(({ id }) => offers.holderOf({ app, accountId: id }) ?? []);
    if (holders.length < usable.length) return `To tell the person what matters in their ${appName(app)}, call watch_app with action "start" and app "${app}"${account ? ` and account "${usable[0]!.id}"` : ""} now: it shows them a card here to press.${existing ? " If this automation only tells them too, pause it once they have pressed." : ""}`;
    const holder = holders.find((one) => one.botId === botId) ?? holders[0]!, mine = holder.botId === botId, { accountId } = holder;
    const [named] = await offers.named(holder.botId, [{ app, accountId, name: usable.find(({ id }) => id === accountId)?.name }]), what = label(named!), name = ctx.botOf(holder.botId)?.name;
    const why = deps.paused(holder.botId) ? "is paused" : holder.lost || !ctx.able(holder) ? "can't read it now" : null;
    if (why) return mine ? `You watch ${what}, but ${why}, so you tell nothing now. Tell them that.` : `${name} watches ${what}, but ${why}, so it tells nothing now. Only one bot watches an account, so tell them that and start nothing.`;
    return mine
      ? `You already watch ${what} and tell the person what matters, so tell them that. With watch_app action "rule" you change what they hear.`
      : `${name} already watches ${what} and tells the person what matters. Only one bot watches an account, so tell them that and start nothing.`;
  }

  async function tool(asker: WatchAsker, ask: WatchAsk): Promise<WatchAnswer> {
    if (!deps.on()) return no("Watch apps for me is off. The person turns it on in Settings.");
    if (ask.action === "status") return status(asker, ask);
    // Security invariant: what a stranger wrote, a routine or another bot never starts, stops or changes a watch.
    if (!asker.own || !deps.mayFollow(asker.botId, asker.threadId)) return no("Only the person's own request in their own chat with you can do that. Nothing changed. You can only read the status here.");
    if (ask.action === "start") return start(asker, ask);
    if (ask.action === "rule") return rule(asker, ask);
    const stopped = (await mine(asker.botId, ask)).filter((one) => stop(one.id));
    return stopped.length ? said(`Stopped watching ${stopped.map(label).join(", ")}. You still follow the answers to what you sent.`) : said("You are not watching that.");
  }

  return { tool, watchInstead };
}
