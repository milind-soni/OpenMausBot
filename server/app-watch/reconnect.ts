// An account that is connected again comes back under another id. What bots have on the old one goes on there, when one
// connected account of the same app, and only one, has the same address. A name somebody gave it never counts.
import { sameAccount, type Context } from "./context.ts";
import { withCheck, withinReach } from "./moving.ts";
import { seenKey, type WatchData } from "./state.ts";
import { MAX_NOT_USEFUL, type Followed, type Watch } from "./types.ts";

type Account = Pick<Watch, "app" | "accountId">;

/** Notes the address of every account that is listened to, while it can be read. */
export function keepAddresses(ctx: Context): void {
  const missing = (one: Watch | Followed) => one.address === undefined && ctx.knownOwn(one)[0] !== undefined;
  const { watches, followed } = ctx.state.get();
  if (![...watches, ...followed].some(missing)) return;
  const noted = <T extends Watch | Followed>(rows: T[]) => rows.map((one) => (missing(one) ? { ...one, address: ctx.knownOwn(one)[0]! } : one));
  ctx.change((data) => ({ ...data, watches: noted(data.watches), followed: noted(data.followed) }));
}

/** `moved`: this account is listened to now, instead of one that is gone. */
export async function goOnWith(ctx: Context, moved: (account: Account) => void): Promise<void> {
  const { deps, state } = ctx;
  // Also those nobody listens to now: what was told there must not be told again under the new id.
  const all = () => { const { watches, followed } = ctx.live(); return [...watches, ...followed].filter((one) => one.address !== undefined); };
  for (const old of deps.on() ? all().filter((one, i, rows) => rows.findIndex((other) => sameAccount(one, other)) === i) : []) {
    const rows = all().filter((one) => sameAccount(one, old)), here = await deps.connected(old.app).catch(() => null);
    if (!here?.whole || here.accounts.some((one) => one.id === old.accountId)) continue;
    const addresses = await Promise.all(here.accounts.flatMap(({ id: accountId }) => {
      const reader = rows.find((one) => ctx.able({ ...one, accountId }));
      return reader ? [ctx.own({ ...reader, accountId }).then(([own]) => ({ accountId, own }))] : [];
    })).catch(() => []);
    const [found, ...more] = addresses.filter((one) => one.own === old.address);
    // A message half on its way names the old one: after the next pass.
    if (!found || more.length || !deps.on() || state.get().sending || !all().some((one) => sameAccount(one, old))) continue;
    ctx.change((data) => movedTo(data, old, found.accountId, (botId) => deps.mayUse(botId, old.app, found.accountId), ctx.now()));
    moved({ app: old.app, accountId: found.accountId });
  }
}

function movedTo(data: WatchData, old: Account, accountId: string, may: (botId: string) => boolean, now: number): WatchData {
  const there = { ...old, accountId }, goes = (one: Account & { botId: string }) => sameAccount(one, old) && may(one.botId);
  const from = seenKey({ ...old, itemId: "" }).slice(0, -3), to = seenKey({ ...there, itemId: "" }).slice(0, -3), renamed = (key: string) => (key.startsWith(from) ? to + key.slice(from.length) : key);
  const watchedBy = (botId: string) => data.watches.find((one) => one.botId === botId && sameAccount(one, there));
  const goesOn = (one: Watch): Watch => {
    const mine = watchedBy(one.botId), { lost: _lost, ...watch } = mine?.state === "on" && one.state !== "on" ? mine : one;
    return {
      ...watch, accountId, ...(mine ? { rules: [...new Set([...one.rules, ...mine.rules])], notUseful: [...one.notUseful ?? [], ...mine.notUseful ?? []].slice(-MAX_NOT_USEFUL) } : {}),
      // As in a move: one that another bot watches already stays that bot's.
      ...(watch.state === "on" && data.watches.some((other) => other.botId !== one.botId && other.state === "on" && sameAccount(other, there)) ? { state: "stopped" as const } : {}),
    };
  };
  const known = new Set([...data.seen, ...data.items.map((item) => seenKey(item.happening))]);
  const was = data.checks.find((one) => sameAccount(one, old)), check = was && { ...withinReach(was, now), accountId };
  const checks = data.checks.filter((one) => one !== was);
  return {
    ...data,
    watches: data.watches.filter((one) => !sameAccount(one, there) || !data.watches.some((other) => other.botId === one.botId && goes(other))).map((one) => (goes(one) ? goesOn(one) : one)),
    followed: data.followed.filter((one) => !goes(one) || !data.followed.some((other) => other.botId === one.botId && sameAccount(other, there) && other.subjectId !== undefined && other.subjectId === one.subjectId))
      .map((one) => (goes(one) ? { ...one, accountId } : one)),
    items: data.items.filter(({ happening }) => !sameAccount(happening, old) || !known.has(seenKey({ ...happening, accountId })))
      .map((item) => (sameAccount(item.happening, old) ? { ...item, happening: { ...item.happening, accountId } } : item)),
    // Together with what was handled there: nothing is lost or told twice.
    checks: !check ? checks : checks.some((one) => sameAccount(one, there)) ? checks.map((one) => (sameAccount(one, there) ? withCheck(one, check) : one)) : [...checks, check],
    seen: data.seen.map(renamed), botSent: data.botSent.map((one) => ({ ...one, key: renamed(one.key) })),
    lost: data.lost.filter((one) => one !== old.accountId),
    sent: data.sent.map((one) => (one.mail.app === old.app && one.mail.account === old.accountId ? { ...one, mail: { ...one.mail, account: accountId } } : one)),
    offers: data.offers.map((one) => ({ ...one, accounts: one.accounts.map((account) => (goes({ ...account, botId: one.botId }) && !one.accounts.some((other) => sameAccount(other, there)) ? { ...account, accountId } : account)) })),
    // An answer already on its way out keeps the account it goes out from.
    cards: data.cards.map((card) => ({ ...card, rows: card.rows.map((row) => (!row.claim && goes({ ...row, botId: card.botId }) ? { ...row, accountId } : row)) })),
  };
}
