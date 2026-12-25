// A Claude account on a Team Cloud that signs in with a Claude subscription: each person's own (own-sign-ins.ts). Each
// person signs in and out in their own engine home, Settings reads each person's own status, and a turn in a
// conversation that is not its person's own, or whose person has not signed in, is refused before it starts with the
// sign-in hint. What the server's own HOME says of such an account is nobody's: it never reads as signed out for everyone
// and never shows anyone's address. An account on an API key, an endpoint or Bedrock is the team's, as before.
import { randomUUID } from "node:crypto";

import { TurnAuthenticationRefusedError, type InstanceConfig, type ProviderInstance, type ProviderSnapshot } from "../contracts.ts";
import { memberAudience } from "../audience.ts";
import { audienceHomeKey } from "./layout.ts";
import { claudeAuthStatus, personalLogin, type claudeLogins } from "../drivers/claude-auth-status.ts";
import { ClaudeLoginController } from "../drivers/claude-login-auth.ts";
import { CLAUDE_ACCOUNT_ENV_KEYS, resolveClaudeConfigDir } from "../drivers/claude.ts";
import { decodeInjectId } from "../drivers/local-inject.ts";
import { augmentedPath } from "../env-path.ts";
import { userError, userErrorFields } from "../user-errors.ts";
import { engineHomes, type EngineHomes } from "./engine-homes.ts";
import { adminByActivity, moveTeamSignIn, ownSignInIn, signedInBy, teamSignInPending } from "./own-sign-ins.ts";

/** What makes Claude bill an API key, an endpoint or a cloud provider rather than a subscription sign-in. */
const KEY_ENV = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"] as const;

/** A Claude account whose sign-in is a subscription's: not set to an API key, an endpoint, Bedrock or a company's models. */
export function claudeSubscriptionAccount(driverKind: string, entry: InstanceConfig | undefined): boolean {
  if (driverKind !== "claudeAgent" || entry?.access === "api" || entry?.access === "custom") return false;
  const config = (entry?.config ?? {}) as Record<string, unknown>;
  if (config.requireApiKey === true || config.bedrock === true || config.managed === true || config.endpointModels !== undefined) return false;
  return !KEY_ENV.some((key) => entry?.environment?.[key]);
}

/** The account's environment as its engine starts, before an engine home moves it: never a parent's key or token. */
export function claudeAccountEnv(entry: InstanceConfig | undefined, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...source, ...entry?.environment, PATH: augmentedPath(), NO_COLOR: "1" };
  for (const key of CLAUDE_ACCOUNT_ENV_KEYS) delete env[key];
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  const configDir = (entry?.config as { configDir?: unknown } | undefined)?.configDir;
  const named = typeof configDir === "string" && configDir.trim() ? configDir : undefined;
  if (named || env.CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = resolveClaudeConfigDir(named, env);
  return env;
}

type Login = Pick<ProviderInstance, "instanceId" | "driverKind" | "authenticationMethod" | "startAuthentication" | "getAuthentication" | "completeAuthentication" | "cancelAuthentication" | "signOut">;
export type OwnStatus = { authenticated: boolean; account?: ProviderSnapshot["account"] };

export interface OwnClaudeAccount {
  instanceId: string;
  /** This person's own sign-in flow, as ProviderAuthSessions takes one: its id is the account's and the person's. */
  login(person: string): Login;
  /** This person's own sign-in, as `claude auth status` reads it in their home. */
  status(person: string): Promise<OwnStatus>;
}

const accounts = new Map<string, OwnClaudeAccount>();

/** The account, when it is a subscription Claude account on this Team Cloud. */
export function ownClaudeAccount(instanceId: string): OwnClaudeAccount | undefined {
  return accounts.get(instanceId);
}

/** Whether turns on this account run on one person's own subscription. Its limits and sign-outs are then that person's,
 * so none may become a hold, a note or a reset time in anyone else's conversation. */
export function runsOnOwnSubscription(instanceId: string | undefined): boolean {
  return Boolean(instanceId && accounts.has(instanceId));
}

/** The id a person's own sign-in flow goes by: never another person's or the account's own. */
export const ownFlowId = (instanceId: string, person: string) => `${instanceId}.own-${person}`;

const STATUS_MS = 60_000;

/** The refusal of a turn the account cannot run: the person signs in with their own account, or, where no one person's
 * own sign-in may serve (a shared chat, a group chat), an admin connects an API key. */
export function ownSignInRefusal(name: string, own: boolean): TurnAuthenticationRefusedError {
  const error = userError(own ? "serverError.engine.ownSignIn" : "serverError.engine.ownSignInShared", { name });
  return Object.assign(new TurnAuthenticationRefusedError(`own-sign-in-${randomUUID()}`, error.error, true), userErrorFields(error));
}

export interface OwnSignInsInput {
  entry: InstanceConfig | undefined;
  /** The account's decoded settings (its CLI). */
  config: unknown;
  log?: (line: string) => void;
  /** The server's environment; process.env by default. */
  env?: NodeJS.ProcessEnv;
  /** How long after a failed move of the team's sign-in from before it is tried again; a minute by default. */
  upgradeRetryMs?: number;
}

/** On a Team Cloud, a subscription Claude account becomes each person's own; anything else is returned as it is. */
export function withOwnSignIns(instance: ProviderInstance, input: OwnSignInsInput, homes: EngineHomes = engineHomes): ProviderInstance {
  const place = homes.place();
  if (!place || !claudeSubscriptionAccount(instance.driverKind, input.entry)) return instance;
  const cli = typeof (input.config as { cli?: unknown } | null)?.cli === "string" ? (input.config as { cli: string }).cli : "claude";
  const base = () => claudeAccountEnv(input.entry, input.env);
  const name = instance.displayName || "Claude";
  const log = input.log ?? console.log;
  const retryMs = input.upgradeRetryMs ?? 60_000;
  let upgrading = upgrade(instance.instanceId, name, cli, base(), place, log);
  let upgradeTried = Date.now();
  // Security: until the team's sign-in from before is moved, a copy of it may still sit in any member's home, where it
  // would read as their own: no turn runs on the account and nobody reads as signed in.
  const ready = async (): Promise<boolean> => {
    if (await upgrading) return true;
    if (Date.now() - upgradeTried < retryMs) return false;
    upgradeTried = Date.now();
    upgrading = upgrade(instance.instanceId, name, cli, base(), place, log);
    return upgrading;
  };
  const logins = (instance as { [personalLogin]?: ReturnType<typeof claudeLogins> })[personalLogin];
  const loginState = (person: string) => logins?.(audienceHomeKey(memberAudience(person)));
  const controllers = new Map<string, ClaudeLoginController>();
  const statuses = new Map<string, { at: number; status: Promise<OwnStatus> }>();
  const personEnv = (person: string) => homes.forPerson(base(), person)?.env ?? base();
  const controller = (person: string) => {
    let found = controllers.get(person);
    if (!found) {
      found = new ClaudeLoginController({ cli, environment: () => personEnv(person), onAuthenticated: async () => { loginState(person)?.renewed(); statuses.delete(person); } });
      controllers.set(person, found);
    }
    return found;
  };
  const account: OwnClaudeAccount = {
    instanceId: instance.instanceId,
    login: (person) => ({
      instanceId: ownFlowId(instance.instanceId, person), driverKind: instance.driverKind, ...(instance.authenticationMethod ? { authenticationMethod: instance.authenticationMethod } : {}),
      startAuthentication: async () => { await ready(); statuses.delete(person); return controller(person).start(); },
      getAuthentication: (flowId) => controller(person).get(flowId),
      completeAuthentication: (flowId, code) => controller(person).complete(flowId, code).finally(() => { statuses.delete(person); }),
      cancelAuthentication: () => controller(person).cancel(),
      signOut: async () => { try { await controller(person).signOut(); loginState(person)?.renewed(); } finally { statuses.delete(person); } },
    }),
    status: async (person) => {
      const upgraded = await ready();
      const homed = homes.forPerson(base(), person);
      if (!upgraded || !homed || !ownSignInIn(homed.personal)) { statuses.delete(person); if (upgraded && homed) loginState(person)?.renewed(); return { authenticated: false }; }
      const known = statuses.get(person);
      const login = loginState(person);
      if (known && !login?.pending() && Date.now() - known.at < STATUS_MS) return known.status;
      const status = claudeAuthStatus(cli, homed.env).then((read) => {
        if (login?.standsAfterTerminal(read, homed.env, true) || login?.pending()) {
          statuses.delete(person);
          return { authenticated: false };
        }
        return { authenticated: read.authenticated !== false, ...(read.account ? { account: read.account } : {}) };
      });
      statuses.set(person, { at: Date.now(), status });
      return status;
    },
  };
  accounts.set(instance.instanceId, account);
  const refusal = async (threadId: string, model: string | undefined) => {
    const upgraded = await ready();
    if (decodeInjectId(model)) return null;
    const here = homes.ownSignIn(threadId, base());
    return !here || (upgraded && here.signedIn) ? null : ownSignInRefusal(name, here.own);
  };
  const adapter = instance.adapter;
  const snapshot = instance.snapshot.bind(instance);
  // Security: a call made outside any conversation runs in the server's HOME, for no one person: never on a subscription.
  const nobodys = async (): Promise<never> => { throw new Error(`${name} runs on each person's own Claude subscription here, which serves only their own chats.`); };
  const dispose = instance.dispose.bind(instance);
  return Object.assign(instance, {
    // The server's HOME holds nobody's sign-in of it: its status is never "signed out" for everyone, nor anyone's address.
    snapshot: async (): Promise<ProviderSnapshot> => {
      const read = await snapshot();
      if (read.account?.method === "api-key") return read;
      const { account: _account, authenticated, ...rest } = read;
      return authenticated === true ? { ...rest, authenticated } : rest;
    },
    ...(instance.generateText ? { generateText: nobodys } : {}),
    ...(instance.reviewPermission ? { reviewPermission: nobodys } : {}),
    adapter: {
      ...adapter,
      sendTurn: async (turn: Parameters<typeof adapter.sendTurn>[0]) => {
        const refused = await refusal(turn.threadId, turn.model);
        if (refused) throw refused;
        // One person's sign-in running out says nothing of anyone else's: it never holds the account for everyone.
        return adapter.sendTurn(turn).catch((error: unknown) => {
          if (!(error instanceof TurnAuthenticationRefusedError) || error.known) throw error;
          throw Object.assign(new TurnAuthenticationRefusedError(error.turnId, error.message, true), userErrorFields(userError("serverError.engine.ownSignIn", { name })));
        });
      },
      ...(adapter.prestart ? { prestart: { ...adapter.prestart, start: async (turn: Parameters<NonNullable<typeof adapter.prestart>["start"]>[0], waitMs?: number) =>
        (await refusal(turn.threadId, turn.model)) ? false : adapter.prestart!.start(turn, waitMs) } } : {}),
    },
    dispose: async () => {
      if (accounts.get(instance.instanceId) === account) accounts.delete(instance.instanceId);
      await Promise.allSettled([...controllers.values()].map((one) => one.dispose()));
      await dispose();
    },
  });
}

/** The team's sign-in from before, once. It becomes an admin's own only when the account's own address is that admin's:
 * the one the admin activity log names as having finished its sign-in, or, when the log names nobody, any admin who
 * changed anything here. Otherwise nobody's. False when it could not be moved. */
async function upgrade(instanceId: string, name: string, cli: string, env: NodeJS.ProcessEnv, place: { dataDir: string; serverHome: string }, log: (line: string) => void): Promise<boolean> {
  try {
    const at = { dataDir: place.dataDir, serverHome: place.serverHome, env };
    if (!teamSignInPending(at)) { moveTeamSignIn({ ...at, claimant: null, name, log }); return true; }
    const read = await claudeAuthStatus(cli, { ...env, HOME: env.HOME || place.serverHome }).catch(() => null);
    const email = read?.account?.method !== "api-key" ? read?.account?.email?.trim().toLowerCase() : undefined;
    const finisher = signedInBy(place.dataDir, instanceId);
    const claimant = email && (finisher ? finisher === email : adminByActivity(place.dataDir, email)) ? email : null;
    moveTeamSignIn({ ...at, claimant, name, log });
    return true;
  } catch (error) {
    log(`own sign-ins: ${name}'s team sign-in could not be moved, so no turn runs on it until it is: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}
