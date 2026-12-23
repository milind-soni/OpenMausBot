import { loginLabel, loginOriginCheck, loginPageCheck, loginPlace, type LoginPlace } from "../shared/logins.ts";
import type { FillCandidate, FillLoginInput, FillLoginOutcome } from "./login-fill.ts";
import type { TotpKey } from "./totp.ts";

export type LoginChoice =
  | { kind: "done"; outcome: FillLoginOutcome }
  | { kind: "login"; login: FillCandidate; pageHost: string; addressOnly: boolean; wantedUsername?: string };

export type PreparedLogin =
  | { ok: true; login: FillCandidate; secrets: { password: string; totp: TotpKey | null } }
  | { ok: false; text: string };

function listed(logins: Array<LoginPlace & { username: string }>): string {
  if (!logins.length) return "You have no saved logins.";
  const shown = logins.slice(0, 12).map(loginLabel);
  return `Your saved logins: ${shown.join(", ")}${logins.length > shown.length ? ` and ${logins.length - shown.length} more` : ""}.`;
}

function hasUsername(login: FillCandidate): boolean {
  return login.username.trim() !== "";
}

function usernames(logins: FillCandidate[]): string {
  const named = logins.filter(hasUsername).map((login) => login.username);
  const blank = logins.length - named.length;
  if (!blank) return `${named.join(", ")}.`;
  return `${[...named, `${blank} with no username saved`].join(", ")}. A login with no username can't be chosen by name: ask the person to add its username where it is saved (Settings → Vault, or the password manager it comes from), or call request_sign_in so the person signs in.`;
}

const ADDRESS = /^[^\s@<>()",;:]{1,200}@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/iu;

/** A sign-in with no saved password: it fills on the page's own site. */
export function addressOnly(pageHost: string, email: string, botId?: string): FillCandidate {
  return { ...loginPlace(pageHost), id: "", username: email, source: "settings", ...(botId ? { botId } : {}), secrets: async () => ({ password: "", totp: null }) };
}

/**
 * Which login fills on `pageUrl`, or what the bot hears instead: the page must be one a login may ever fill on before any
 * login is looked at, and the one login chosen must fill on the page's host. `codeOnly`: a page with only a code box,
 * signed in with an emailed code and no saved login, or null when it is not one.
 */
export async function chooseLogin(input: FillLoginInput, pageUrl: string, options: { codeOnly?(pageHost: string): Promise<FillLoginOutcome | null> } = {}): Promise<LoginChoice> {
  const done = (outcome: FillLoginOutcome): LoginChoice => ({ kind: "done", outcome });
  const fillable = loginPageCheck(pageUrl);
  if (!fillable.ok) {
    return done({ ok: false, host: fillable.pageHost ?? undefined, text: fillable.reason === "insecure"
      ? `This page (${fillable.pageHost}) is not secure (http, not https). fill_login only fills https pages, or http on this computer.`
      : "The current page is not a web page fill_login can fill. Open the site's login page, then call fill_login." });
  }
  const pageHost = fillable.pageHost;
  const email = input.email?.trim();
  if (email !== undefined && email !== "") {
    if (!ADDRESS.test(email)) return done({ ok: false, host: pageHost, text: `${JSON.stringify(email.slice(0, 80))} is not an email address. Call fill_login with the person's whole address.` });
    return { kind: "login", login: addressOnly(pageHost, email, input.botId), pageHost, addressOnly: true };
  }
  const all = await input.candidates(pageHost, pageUrl);
  if (!all.length && options.codeOnly) {
    const outcome = await options.codeOnly(pageHost);
    if (outcome) return done(outcome);
  }
  if (!all.length) {
    const trouble = input.trouble?.();
    const missing = trouble ? ` 1Password could not be read just now, so its logins may be missing: ${trouble}` : "";
    return done({ ok: false, host: pageHost, text: `No saved login for ${pageHost}. A login fills on its own site and the sign-in hosts saved with it, never on another site. ${listed(await input.available())}${missing} Open that site's login page, or call request_sign_in so the person signs in.` });
  }
  let chosen = all;
  const wanted = input.username?.trim();
  if (wanted) {
    chosen = all.filter((login) => login.username.toLowerCase() === wanted.toLowerCase());
    if (!chosen.length) {
      const onlyBlank = all.length === 1 && !hasUsername(all[0]!) ? " Or call fill_login again without a username to use that one login." : "";
      return done({ ok: false, host: pageHost, text: `No saved login for ${pageHost} has the username ${JSON.stringify(wanted)}. The usernames saved there: ${usernames(all)}${onlyBlank}` });
    }
  }
  if (chosen.length > 1) {
    const byName = chosen.some(hasUsername) ? " Call fill_login again with the username to use." : "";
    return done({ ok: false, host: pageHost, text: `There are ${chosen.length} saved logins for ${pageHost}: ${usernames(chosen)}${byName}` });
  }
  const login = chosen[0]!;
  if (!loginOriginCheck(pageUrl, login).ok || login.acceptsPage?.(pageUrl) === false) {
    return done({ ok: false, host: pageHost, text: `This page's host (${pageHost}) is not one the saved login for ${loginLabel(login)} fills on.` });
  }
  return { kind: "login", login, pageHost, addressOnly: false, ...(wanted ? { wantedUsername: wanted } : {}) };
}

export async function prepareFillLogin(
  login: FillCandidate,
  options: { host: string; topUrl: string; urls?: readonly string[]; wantedUsername?: string },
): Promise<PreparedLogin> {
  if (!login.prepare) return { ok: true, login, secrets: await login.secrets() };
  const live = await login.prepare(options.topUrl);
  const checked = [options.topUrl, ...(options.urls ?? [])];
  if (!live || !checked.every((url) => loginOriginCheck(url, live.login).ok && live.login.acceptsPage?.(url) !== false)) {
    return { ok: false, text: `This page's host (${options.host}) is not one the saved login for ${loginLabel(login)} fills on.` };
  }
  if (options.wantedUsername && live.login.username.toLowerCase() !== options.wantedUsername.toLowerCase()) {
    return { ok: false, text: `No saved login for ${options.host} has the username ${JSON.stringify(options.wantedUsername)} anymore. Call fill_login again to use the current login.` };
  }
  return { ok: true, login: { ...live.login, ...(login.botId ? { botId: login.botId } : {}) }, secrets: live.secrets };
}
