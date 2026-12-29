// The check that finds what no event told of, and all there is for an app without events.
import { isDeepStrictEqual } from "node:util";

import { appOf, sameAccount, type Context, type Row } from "./context.ts";
import { errorName } from "./state.ts";
import { FOLLOW_MS, type Check, type Happening } from "./types.ts";

const HOUR = 60 * 60_000;
export const OVERLAP_MS = 10 * 60_000;
const AT_ONCE = 100;
/** How long an account whose check failed is left alone. */
const TRY_AGAIN_MS = 15 * 60_000;

export const accountKey = ({ app, accountId }: Pick<Check, "app" | "accountId">) => JSON.stringify([app, accountId]);

/** `due`: accounts to check without waiting for the hour, each with the request that asked. `take` stores what was found together with how far that got. `lose`: a watched account is not connected any more, also not
 *  as another one, which `goOn` goes on with. */
export function createChecks(ctx: Context, take: (found: readonly Happening[], next: Check) => void, lose: (accountId: string) => void, goOn: () => Promise<void>, due: Map<string, symbol>): () => Promise<void> {
  const failedAt = new Map<string, number>();
  return () => checkAccounts(ctx, take, lose, goOn, due, failedAt);
}

async function checkAccounts(ctx: Context, take: (found: readonly Happening[], next: Check) => void, lose: (accountId: string) => void, goOn: () => Promise<void>, due: Map<string, symbol>, failedAt: Map<string, number>): Promise<void> {
  const rows = refreshChecks(ctx);
  await Promise.all(ctx.state.get().checks.map(async (check) => {
    const { good, page } = check, now = ctx.now(), key = accountKey(check), asked = due.get(key);
    const row = rows.find((one) => sameAccount(one, check) && ctx.able(one));
    if (!row || !(page || due.has(key) || good > now || now - good >= HOUR) || Math.abs(now - (failedAt.get(key) ?? -Infinity)) < TRY_AGAIN_MS) return;
    try {
      const from = Math.max(check.began, Math.max(Math.min(good, now), check.came ? now - FOLLOW_MS : 0) - OVERLAP_MS);
      const { happenings, more } = await appOf(row).since(ctx.reads(row), check.app, check.accountId, from, AT_ONCE, page?.until);
      failedAt.delete(key);
      // Switched off, or nobody listens there any more.
      if (!ctx.deps.on() || !ctx.state.get().checks.some((one) => isDeepStrictEqual(one, check))) return;
      const { page: _page, came: _came, ...rest } = check, startedAt = page?.startedAt ?? now;
      const oldest = Math.min(...happenings.map((one) => one.at));
      take(happenings, more && happenings.length
        // At least a second further back each time, however many came in that second.
        ? { ...check, page: { until: Math.min(oldest, (page?.until ?? Infinity) - 1_000), startedAt } }
        : { ...rest, good: startedAt });
      // One asked for meanwhile is still to come, and an older page shows nothing new.
      if (!page && due.get(key) === asked) due.delete(key);
      if (row.address === undefined) await ctx.own(row).catch(() => {});
    } catch (error) {
      failedAt.set(key, now);
      console.warn(`app watch: checking ${check.app} failed: ${errorName(error)}`);
      await goOn();
      if (!("state" in row) || row.lost) return;
      const here = await ctx.deps.connected(check.app).catch(() => null);
      if (here?.whole && !here.accounts.some((one) => one.id === check.accountId) && ctx.live().watches.some((one) => one.id === row.id && sameAccount(one, check))) lose(check.accountId);
    }
  }));
}

/** Who listens now, and their accounts. */
function listening(ctx: Context) {
  const { watches, followed } = ctx.live();
  const rows: Row[] = [...watches.filter((one) => one.state === "on"), ...followed.filter(ctx.open)];
  return { rows, accounts: rows.filter((row, i) => rows.findIndex((other) => sameAccount(row, other)) === i) };
}

function saveChecks(ctx: Context, next: Check[]): void {
  const { checks } = ctx.state.get();
  if (next.length !== checks.length || next.some((one) => !checks.includes(one))) ctx.change((data) => ({ ...data, checks: next }));
}

/** Every account that is listened to gets its check. */
export function refreshChecks(ctx: Context): Row[] {
  const { rows, accounts } = listening(ctx), now = ctx.now();
  saveChecks(ctx, accounts.map(({ app, accountId }): Check => {
    const known = ctx.state.get().checks.find((one) => sameAccount(one, { app, accountId }));
    if (known?.good) {
      const watch = rows.find((row) => "state" in row && sameAccount(row, known));
      if (known.left === undefined || known.page || (watch && !ctx.able(watch))) return known;
      const { left, ...rest } = known;
      return { ...rest, good: Math.min(rest.good, left) };
    }
    const began = known ? now : Math.min(now, ...rows.filter((row) => sameAccount(row, { app, accountId })).map((row) => row.startedAt ?? now));
    return { app, accountId, began, good: began };
  }));
  return rows;
}

/** While the setting is off: what comes now is never read, also later. Only a move goes on from where the check was: one
 *  that came with it, once the setting is on here, and any other in the bot's next home. */
export function pauseChecks(ctx: Context): void {
  const { checks } = ctx.state.get();
  saveChecks(ctx, listening(ctx).accounts.map(({ app, accountId }) => {
    const check = checks.find((one) => sameAccount(one, { app, accountId }));
    if (check && (check.came || !check.good)) return check;
    return { app, accountId, began: 0, good: 0, ...(check ? { was: { began: check.began, good: Math.min(check.good, check.left ?? Infinity) } } : {}) };
  }));
}
