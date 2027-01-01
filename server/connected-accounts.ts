// What became of each connected account between one read of them and the next: which were signed out, which the person
// signed in to again under a new id, and what they were told. The connected-apps service announces neither.
// Security invariant: ids, app names, labels and times only, in a file only this user can read.
import { readFileSync } from "node:fs";
import { z } from "zod";

import { isRetryLabel } from "../shared/connector-account-link.ts";
import { accountSignedOut, accountWorks } from "../shared/connector-accounts.ts";
import { writeFileAtomic } from "./atomic.ts";

export const CONNECTED_ACCOUNTS_FILE = "connected-accounts.json";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
/** An account that went and one connected within this time of it are one Reconnect. */
const RECONNECT_MS = HOUR;
const TELL_AGAIN_MS = DAY;
const KEEP_GONE_MS = 90 * DAY;
const MAX_ACCOUNTS = 500;

const accountSchema = z.object({
  id: z.string().min(1).max(128),
  app: z.string().min(1).max(128),
  /** The name the person gave it. */
  alias: z.string().max(64).optional(),
  /** It was seen to work. A sign-in nobody finished never was. */
  worked: z.literal(true).optional(),
  signedOutAt: z.number().optional(),
  goneAt: z.number().optional(),
  /** The person removed it here and may be signing in again. */
  removedAt: z.number().optional(),
  /** They began to, finished or not, so it is not gone for good. */
  signingIn: z.literal(true).optional(),
  /** Nobody signed in to it again in time: no later account takes its place. */
  givenUp: z.literal(true).optional(),
  toldAt: z.number().optional(),
  /** The account the person signed in to in its place. */
  successor: z.string().optional(),
  /** Everything that used it uses its successor. */
  carried: z.literal(true).optional(),
});
const fileSchema = z.object({ version: z.literal(1), owner: z.string(), accounts: z.array(accountSchema) });

export type KnownAccount = z.infer<typeof accountSchema>;

export interface AccountsRead {
  /** Whose accounts they are: another value starts over. */
  owner: string;
  services: Readonly<Record<string, { accounts?: ReadonlyArray<{ id: string; alias?: string; status: string }> }>>;
  /** No account of these apps is missing. */
  complete: boolean;
  /** Every app was read, not only these. */
  all: boolean;
}

export interface Succession { app: string; from: string; to: { id: string; alias?: string } }

const labelOf = (alias: string | undefined): string => alias?.trim().toLowerCase() ?? "";
/** The label of an account the person named, without one that only makes a nameless sign-in unique. */
export const givenLabel = (alias: string | undefined): string | undefined => (alias && !isRetryLabel(alias) ? alias : undefined);
/** Whether two accounts of one app go by the same name, or both by none. */
export const sameLabel = (a: string | undefined, b: string | undefined): boolean => labelOf(a) === labelOf(b);
/** False for two names the person gave: those are two accounts. A new sign-in can have some characters after the old name. */
const mayBeOne = (old: string | undefined, next: string | undefined): boolean => !old || !next || sameLabel(old, next) || next.startsWith(`${old.slice(0, 58)}-`);
const works = (one: KnownAccount): boolean => one.worked === true && one.signedOutAt === undefined && one.goneAt === undefined;

export function createConnectedAccounts(file: string, now: () => number = Date.now) {
  let owner: string | undefined;
  let known = new Map<string, KnownAccount>();
  try {
    const kept = fileSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    owner = kept.owner;
    known = new Map(kept.accounts.map((one) => [one.id, one]));
  } catch { /* none kept yet, or none that can be read: the next full read begins it */ }

  function keep(next: Map<string, KnownAccount>): void {
    const gone = now() - KEEP_GONE_MS;
    const accounts = [...next.values()].filter((one) => one.goneAt === undefined || one.goneAt > gone).slice(-MAX_ACCOUNTS);
    const same = JSON.stringify(accounts) === JSON.stringify([...known.values()]);
    known = new Map(accounts.map((one) => [one.id, one]));
    if (same || owner === undefined) return;
    try {
      writeFileAtomic(file, `${JSON.stringify({ version: 1, owner, accounts })}\n`, { mode: 0o600 });
    } catch (error) {
      console.warn(`connected accounts: could not save: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const change = (ids: readonly string[], patch: Partial<KnownAccount>): void => {
    keep(new Map([...known].map(([id, one]) => [id, ids.includes(id) ? { ...one, ...patch } : one])));
  };

  /** The accounts that `arrived` is the person's new sign-in to: signed-out ones, and a working one that it was exchanged
   *  for. That one may have been signed out while this server slept, and replaced from another that reaches the same accounts. */
  function replacedBy(arrived: KnownAccount, accounts: readonly KnownAccount[]): KnownAccount[] {
    const others = accounts.filter((one) => one.app === arrived.app && one.id !== arrived.id);
    const justNow = (at: number | undefined) => at !== undefined && now() - at <= RECONNECT_MS;
    const left = others.filter((one) => one.successor === undefined && !one.givenUp), signedOut = left.filter((one) => one.signedOutAt !== undefined);
    const named = (rows: readonly KnownAccount[]) => rows.filter((one) => sameLabel(one.alias, arrived.alias));
    const oneOf = (rows: readonly KnownAccount[]) => (rows.length === 1 ? rows : []);
    const again = named(signedOut), only = !arrived.alias && !others.some(works) ? oneOf(signedOut) : [];
    const removed = oneOf(signedOut.filter((one) => justNow(one.removedAt) && mayBeOne(one.alias, arrived.alias)));
    const exchanged = oneOf(named(left.filter((one) => one.worked && one.signedOutAt === undefined && justNow(one.goneAt))));
    return [...new Set([...(arrived.alias ? again : oneOf(again)), ...removed, ...exchanged, ...only])];
  }

  /** The account it goes on as: the last one the person signed in to in its place, or itself. */
  const latest = (id: string): string => {
    const successor = known.get(id)?.successor;
    return successor === undefined ? id : latest(successor);
  };
  const signedOut = (): KnownAccount[] => [...known.values()].filter((one) => one.signedOutAt !== undefined && one.goneAt === undefined && one.successor === undefined);

  return {
    /** Takes in what was read. Answers the accounts found signed out since the last read, and those that work again or
     *  are new here. The first full read only begins the record. */
    saw(read: AccountsRead): { signedOut: KnownAccount[]; works: KnownAccount[] } {
      const begins = read.owner !== owner;
      if (begins && !(read.all && read.complete)) {
        known = new Map();
        owner = undefined;
        return { signedOut: [], works: [] };
      }
      const next = new Map(begins ? [] : known), ended: string[] = [], working: string[] = [], listed = new Set<string>();
      for (const [app, service] of Object.entries(read.services)) for (const { id, alias, status } of service.accounts ?? []) {
        listed.add(id);
        // A list that came up short can be without the labels, and without another new one that could be the one signed in to again.
        if (!read.complete && !next.get(id)?.worked) continue;
        const { goneAt: _gone, alias: kept, ...was }: KnownAccount = next.get(id) ?? { id, app };
        const name = givenLabel(alias) ?? (read.complete ? undefined : kept), one: KnownAccount = { ...was, ...(name ? { alias: name } : {}) };
        if (accountWorks(status)) {
          if (!one.worked || one.signedOutAt !== undefined) working.push(id);
          const { signedOutAt: _signedOut, removedAt: _removed, signingIn: _signingIn, givenUp: _givenUp, successor: _successor, carried: _carried, ...fine } = one;
          next.set(id, { ...fine, worked: true });
        } else if (accountSignedOut(status) && (one.worked || begins)) {
          if (one.signedOutAt === undefined) ended.push(id);
          next.set(id, { ...one, signedOutAt: one.signedOutAt ?? now() });
        } else next.set(id, one);
      }
      if (read.complete) for (const one of next.values()) {
        if (!listed.has(one.id) && one.goneAt === undefined && (read.all || Object.hasOwn(read.services, one.app))) {
          // Removed on another computer that shares these apps, or at the service.
          const left = one.signedOutAt !== undefined && one.successor === undefined;
          next.set(one.id, { ...one, goneAt: now(), ...(left ? { removedAt: one.removedAt ?? now() } : {}) });
        }
      }
      const arrived = (id: string) => !known.get(id)?.worked && known.get(id)?.signedOutAt === undefined;
      const claims = new Map<string, KnownAccount[]>();
      if (!begins) for (const id of working.filter(arrived)) for (const old of replacedBy(next.get(id)!, [...next.values()])) claims.set(old.id, [...(claims.get(old.id) ?? []), next.get(id)!]);
      for (const [id, claimed] of claims) {
        // Two that arrived at once can both be it: then the one of its name is, and without one nobody can tell.
        const old = next.get(id)!, alike = claimed.filter((one) => sameLabel(one.alias, old.alias)), [successor, another] = alike.length ? alike : claimed;
        if (successor && !another) next.set(id, { ...old, successor: successor.id });
      }
      owner = read.owner;
      keep(next);
      const found = (ids: readonly string[]) => ids.flatMap((id) => known.get(id) ?? []);
      return { signedOut: found(ended), works: begins ? [] : found(working) };
    },
    /** The person removed it here. True when it was signed out: they may be about to sign in again. */
    removed(app: string, id: string): boolean {
      const one = known.get(id);
      if (one?.app !== app || one.signedOutAt === undefined) return false;
      change([id], { removedAt: now() });
      return true;
    },
    /** The person began to sign in to an app. */
    signingIn(app: string): void {
      change([...known.values()].filter((one) => one.app === app && one.removedAt !== undefined).map((one) => one.id), { signingIn: true });
    },
    /** Those the person removed and did not begin to sign in to again in time. Each is answered once. */
    givenUp(): KnownAccount[] {
      const over = [...known.values()].filter((one) => one.removedAt !== undefined && !one.signingIn && one.successor === undefined && now() - one.removedAt > RECONNECT_MS);
      if (over.length) change(over.map((one) => one.id), { removedAt: undefined, givenUp: true });
      return over;
    },
    account: (id: string): KnownAccount | undefined => known.get(id),
    latest,
    apps: (): string[] => [...new Set([...known.values()].map((one) => one.app))],
    /** The accounts of an app that work, as last read. */
    working: (app: string): KnownAccount[] => [...known.values()].filter((one) => one.app === app && works(one)),
    /** Those that are signed out, still there and not signed in to again. */
    signedOut,
    /** Those of them the person has not heard of. */
    toTell: (): KnownAccount[] => signedOut().filter((one) => one.toldAt === undefined || (one.signedOutAt! > one.toldAt && now() - one.toldAt >= TELL_AGAIN_MS)),
    told(ids: readonly string[]): void { change(ids, { toldAt: now() }); },
    /** What still has to go on with another account. Each goes to the latest, so their order does not matter. */
    successions: (): Succession[] => [...known.values()].flatMap((one) => {
      const to = one.successor && !one.carried ? known.get(latest(one.id)) : undefined;
      return to ? [{ app: one.app, from: one.id, to: { id: to.id, ...(to.alias ? { alias: to.alias } : {}) } }] : [];
    }),
    carried(from: string): void { change([from], { carried: true }); },
  };
}

export type ConnectedAccounts = ReturnType<typeof createConnectedAccounts>;
