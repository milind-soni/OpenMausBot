// Images under Codex's own ChatGPT login, on the endpoint Codex's image_gen uses. Adapted from hermes-agent (MIT)
// 66f987f4, plugins/image_gen/openai-codex/__init__.py and agent/codex_headers.py.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

import type { InstanceConfigMap } from "./contracts.ts";
import { codexAccountEmail, codexHome, refreshCodexLogin } from "./drivers/codex-identity.ts";
import { planAccountsFromInstances, readCodexCredential, readCredentialFile } from "./plan-usage.ts";

export const CHATGPT_IMAGES_BASE = "https://chatgpt.com/backend-api/codex/images";

export interface ChatGptSignIn {
  /** Security: the bearer for chatgpt.com only; never logged, shown or stored by OpenMausBot. */
  token: string;
  accountId: string | null;
  /** The signed-in person: the id token's `sub` and email. Two people in one ChatGPT workspace share an account id. */
  user: { subject: string; email: string } | null;
  /** The access token is past its expiry (the file's own, else the token's `exp`): Codex renews it before it is used. */
  expired: boolean;
  /** The Codex home the login was read from; a renewed login must come from the same one. */
  home: string;
  /** True only when Codex itself names the same ChatGPT account as the file: Codex can be signed in elsewhere. */
  confirm: (signal?: AbortSignal) => Promise<boolean>;
  /** Renews the login through Codex itself, which owns the file; resolves when Codex has answered. */
  refresh: (signal?: AbortSignal) => Promise<void>;
}

type AccountEmail = (cli: string, env: Record<string, string | undefined>, timeoutMs: number, refreshToken: boolean, signal?: AbortSignal) => Promise<string | null>;

/** Codex reads auth.json only with `cli_auth_credentials_store` unset or "file"; with "keyring" or "auto" (codex-cli
 * 0.171.0) the file can be an older login. */
function credentialsKeptInFile(home: string): boolean {
  const path = join(home, "config.toml");
  if (!existsSync(path)) return true;
  const text = readCredentialFile(path);
  if (text === null) return false;
  return [...text.matchAll(/^\s*cli_auth_credentials_store\s*=\s*(.*)$/gm)].every((match) => /^["']?file["']?\s*(#.*)?$/.test(match[1]!.trim()));
}

function fileLogin(home: string): { mode: unknown; email: string | null; subject: string | null } | null {
  try {
    const root = JSON.parse(readCredentialFile(join(home, "auth.json")) ?? "null") as { auth_mode?: unknown; tokens?: { id_token?: unknown } } | null;
    if (!root || typeof root !== "object") return null;
    const idToken = typeof root.tokens?.id_token === "string" ? root.tokens.id_token : "";
    const claims = jwtClaims(idToken);
    return { mode: root.auth_mode, email: nonEmpty(claims.email)?.toLowerCase() ?? null, subject: nonEmpty(claims.sub) ?? null };
  } catch {
    return null;
  }
}

/** Security: a hosted workspace or Team Cloud never makes images under the host computer's own ChatGPT login. */
export function hostLoginLendable(server: { hostedWorkspace: boolean; cloudTeam: boolean; hostedModels: boolean }): boolean {
  return !server.hostedWorkspace && !server.cloudTeam && !server.hostedModels;
}

/** The ChatGPT sign-in for images, read on every lookup, or null while `features.chatgptSignIn` is off.
 * Security: the login is the host's own, so a server where more than one person signs in (members, a team, a
 * workspace portal) never lends it: another person's image would spend the host's plan. */
export function imageSignInLookup(server: () => { switchedOn: boolean; shared: boolean }, read: () => ChatGptSignIn | null): () => ChatGptSignIn | null {
  return () => {
    const { switchedOn, shared } = server();
    return switchedOn && !shared ? read() : null;
  };
}

/** The ChatGPT login of the first Codex account whose login is on disk: Codex's own (`codex login`) or an added ChatGPT
 * account that signs in with a code. A ChatGPT plan signed in through OpenMausBot is left out: OpenAI's terms for that
 * sign-in leave image generation out. A login Codex keeps in the keyring, or a file that is not ChatGPT's, is not used. */
export function chatgptImageSignIn(instances: InstanceConfigMap, env: NodeJS.ProcessEnv = process.env, accountEmail: AccountEmail = codexAccountEmail): ChatGptSignIn | null {
  for (const account of planAccountsFromInstances(instances, env)) {
    if (account.driver !== "codex" || account.noUsage) continue;
    const merged = { ...env, ...account.environment };
    const home = codexHome(merged);
    if (!home || !credentialsKeptInFile(home)) continue;
    const login = fileLogin(home);
    if (!login?.email || (login.mode !== undefined && login.mode !== "chatgpt")) continue;
    const credential = readCodexCredential(merged, readCredentialFile, Date.now());
    const expired = credential.expired === true || accessTokenExpired(credential.token, Date.now());
    if (!credential.token && !expired) continue;
    const config = instances[account.id]?.config as { cli?: unknown } | undefined;
    const cli = typeof config?.cli === "string" && config.cli.trim() ? config.cli : "codex";
    const fileEmail = login.email;
    return {
      token: credential.token ?? "", expired, accountId: credential.accountId, home, user: login.subject ? { subject: login.subject, email: fileEmail } : null,
      confirm: async (signal) => (await accountEmail(cli, merged, 5_000, false, signal))?.toLowerCase() === fileEmail,
      refresh: (signal) => refreshCodexLogin(cli, merged, signal),
    };
  }
  return null;
}

function jwtClaims(token: string): Record<string, unknown> {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as unknown;
    return payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function jwtAuthClaims(token: string): Record<string, unknown> {
  const auth = jwtClaims(token)["https://api.openai.com/auth"];
  return auth && typeof auth === "object" ? auth as Record<string, unknown> : {};
}

/** The workspace the requests go to: the file's account id, else the one in the token. */
export function chatgptAccountId(signIn: Pick<ChatGptSignIn, "token" | "accountId">): string | null {
  return signIn.accountId ?? nonEmpty(jwtAuthClaims(signIn.token).chatgpt_account_id);
}

const nonEmpty = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : null;

/** The Codex backend reads the workspace from these; a residency-enforced workspace answers 401 without the residency one. */
export function chatgptImageHeaders(signIn: Pick<ChatGptSignIn, "token" | "accountId">): Record<string, string> {
  const claims = jwtAuthClaims(signIn.token);
  const accountId = chatgptAccountId(signIn);
  const residency = nonEmpty(claims.chatgpt_data_residency) ?? nonEmpty(claims.chatgpt_compute_residency);
  return {
    authorization: `Bearer ${signIn.token}`,
    "content-type": "application/json",
    originator: "openmausbot",
    "user-agent": "OpenMausBot",
    "x-codex-image-turn-id": randomUUID(),
    ...(accountId ? { "ChatGPT-Account-ID": accountId } : {}),
    ...(residency ? { "x-openai-internal-codex-residency": residency } : {}),
  };
}

/** True only when `renewed` is the same person on the same account as `before`: an image is never sent again under
 * someone else's login, and a login that names no person is never treated as the same one. */
export function samePersonAfterRenewal(before: Pick<ChatGptSignIn, "home" | "user" | "token" | "accountId">, renewed: Pick<ChatGptSignIn, "home" | "user" | "token" | "accountId">): boolean {
  return renewed.home === before.home && before.user !== null && renewed.user !== null
    && renewed.user.subject === before.user.subject && renewed.user.email === before.user.email
    && chatgptAccountId(renewed) === chatgptAccountId(before);
}

function accessTokenExpired(token: string | null, now: number): boolean {
  const exp = token ? jwtClaims(token).exp : undefined;
  return typeof exp === "number" && exp * 1000 <= now;
}
