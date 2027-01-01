// Who cannot do their work without one connected account: what was set up on it, and what last worked through it.
import type { AppTrigger } from "../../shared/app-triggers.ts";
import { accountLimit } from "../../shared/connector-scopes.ts";
import { connectorCallsIn, type ConnectorCall } from "../../shared/outbound.ts";
import type { Routine } from "../../shared/routines.ts";
import { sameLabel, type ConnectedAccounts, type KnownAccount } from "../connected-accounts.ts";
import { canonicalToolkitSlug } from "../composio-project.ts";
import { READ_APPS, type ReadApp } from "../connected-reads.ts";
import { serviceSlugForCandidates } from "../connector-verdict.ts";
import type { RoutineManager } from "../routines.ts";
import type { Store } from "../store.ts";

/** An app used this long ago is still in use: an automation that runs once a month uses it. */
const USED_MS = 35 * 24 * 60 * 60_000;
const SLUG_IN_PREVIEW = /"(?:tool_slug|slug)"\s*:\s*"([A-Z][A-Z0-9_]+)"/g;

type AppCall = Pick<ConnectorCall, "slug" | "account">;

/** A connected-app call that worked. `input`: only of one that runs several tools, and cut short when it is long. */
export interface PastCall { at: number; threadId: string; name: string; input: string | null }

export interface Need { botId: string; automation?: string }

export interface AccountNeedsDeps {
  store: Pick<Store, "bot" | "botByThread">;
  accounts: Pick<ConnectedAccounts, "working" | "apps">;
  /** The calls that worked since a time and mention an app, oldest first. */
  calls(since: number, app: string): readonly PastCall[];
  routines(): Pick<RoutineManager, "listRoutines" | "listRuns"> | null;
  /** The automations that start on an app's event. */
  automations(): { list(): AppTrigger[] } | null;
  /** The account a routine's checks last read an app with. */
  readAs(routineId: string, app: ReadApp): string | undefined;
  now(): number;
}

export const isReadApp = (app: string): app is ReadApp => (READ_APPS as readonly string[]).includes(app);

function toolsIn({ name, input }: PastCall): AppCall[] {
  if (input === null) return [{ slug: name.split("__").at(-1)!.toUpperCase() }];
  try {
    return connectorCallsIn("COMPOSIO_MULTI_EXECUTE_TOOL", JSON.parse(input));
  } catch {
    return [...input.matchAll(SLUG_IN_PREVIEW)].map((match) => ({ slug: match[1]! }));
  }
}

const names = (account: KnownAccount, named: string): boolean => named === account.id || (account.alias !== undefined && sameLabel(named, account.alias));

export function createAccountNeeds(deps: AccountNeedsDeps) {
  const { store, accounts } = deps;
  /** By routine: the calls of a run that an app refused for want of a sign-in. */
  const refused = new Map<string, readonly AppCall[]>();

  const mayUse = (botId: string, { app, id }: KnownAccount): boolean => {
    const allowed = accountLimit(store.bot(botId)?.connectorScopes, app);
    return !allowed || allowed.includes(id);
  };
  const usable = (botId: string, app: string): KnownAccount[] => accounts.working(app).filter((one) => mayUse(botId, one));
  const ofApp = (slug: string, app: string): boolean => serviceSlugForCandidates(slug, accounts.apps()) === app;
  /** One that names no account went through this one only when the bot has no other. */
  const through = (calls: readonly AppCall[], account: KnownAccount, botId: string): boolean => calls.some((call) =>
    ofApp(call.slug, account.app) && (call.account ? names(account, call.account) : !usable(botId, account.app).length));

  function lastRunUsed(routine: Routine, account: KnownAccount, calls: readonly PastCall[]): boolean {
    const run = deps.routines()?.listRuns().find((one) => one.routineId === routine.id && one.status === "completed" && one.threadId);
    return Boolean(run && calls.some((call) => call.threadId === run.threadId && call.at >= (run.startedAt ?? run.createdAt) && through(toolsIn(call), account, routine.botId)));
  }
  const checksRead = (routine: Routine, { app, id }: KnownAccount): boolean => isReadApp(app)
    && (routine.accounts?.[app] === id || (Boolean(routine.checks?.length) && deps.readAs(routine.id, app) === id));
  const scriptUses = ({ script, botId }: Routine, { app }: KnownAccount): boolean =>
    Boolean(script?.uses.some((use) => use.startsWith("app:") && canonicalToolkitSlug(use.slice(4)) === app)) && !usable(botId, app).length;
  /** Whether it was set up to use this account, run or not. */
  const setUpOn = (routine: Routine, account: KnownAccount): boolean => checksRead(routine, account) || scriptUses(routine, account);
  const past = (account: KnownAccount): readonly PastCall[] => deps.calls(deps.now() - USED_MS, account.app);

  return {
    usable,
    /** An app refused a run's calls for want of a sign-in. */
    refusedRun(routineId: string, calls: readonly AppCall[]): void { refused.set(routineId, calls); },
    past,
    /** The automations on a schedule that cannot do their work without this account. `calls`: what worked through its app. */
    routines(account: KnownAccount, calls: readonly PastCall[]): Routine[] {
      return (deps.routines()?.listRoutines() ?? []).filter((routine) => {
        if (!routine.enabled) return false;
        const met = refused.get(routine.id)?.some((call) => ofApp(call.slug, account.app) && (!call.account || names(account, call.account)));
        if (met) refused.delete(routine.id);
        return met || setUpOn(routine, account) || (calls.length > 0 && lastRunUsed(routine, account, calls));
      });
    },
    /** Everyone who cannot work without it, the surest first: an automation on its events, one on a schedule, and the bot that used it last. */
    of(account: KnownAccount): Need[] {
      const waits = ({ signedOut, botId }: Routine) => signedOut?.some((one) => one.app === account.app && (one.account ? one.account === account.id : !usable(botId, account.app).length));
      const automations = [
        ...(deps.automations()?.list() ?? []).filter((one) => one.enabled && one.accountId === account.id),
        ...(deps.routines()?.listRoutines() ?? []).filter((one) => one.enabled && (setUpOn(one, account) || waits(one))),
      ];
      const users = [...past(account)].reverse().flatMap((call) => {
        const bot = store.botByThread(call.threadId);
        return bot && through(toolsIn(call), account, bot.id) ? [bot.id] : [];
      });
      return [...automations.map(({ botId, name }) => ({ botId, automation: name })), ...[...new Set(users)].map((botId) => ({ botId }))];
    },
  };
}
