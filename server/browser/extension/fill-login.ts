// fill_login in the person's Chrome: the place chooses the login and checks the page's site as it does for a bot's own
// browser, then sends one fillLogin op. The extension checks the site again and types; the bot hears what was filled.
// Security: values are never logged or put in the bot's text; they leave this process only inside the one op.
import { loginLabel, loginSite } from "../../../shared/logins.ts";
import { refusalText, type FillLoginResult } from "../../../shared/browser-link.ts";
import { chooseLogin, prepareFillLogin } from "../../login-choose.ts";
import {
  CODE_MISS, EMAIL_LOGIN, FIELD_WORDS, FROM_MAILBOX, joinWords, NO_PAGE, pageAddress, SECRET_HOLD_MS, TURN_ENDED,
  type EmailCodeAnswer, type EmailCodeAsk, type FillCandidate, type FilledField, type FillLoginDeps, type FillLoginInput, type FillLoginOutcome,
} from "../../login-fill.ts";
import { totpCode } from "../../totp.ts";
import { outcomeText } from "./dispatch.ts";
import type { Grant, LiveLink } from "./links.ts";
import type { OpOutcome } from "./ops.ts";

/** fillLogin's own budget, inside the place's call budget: the page's answers and an emailed code's wait. */
export const FILL_IN_CHROME_MS = 110_000;
const NO_MAILBOX = "No email account is connected for OpenMausBot to read it.";
/** MausBot refuses the bot's typing into a code field, so only the person can enter a code fill_login could not. */
export const CODE_FROM_PERSON = "You can't type the code in the person's Chrome: call request_sign_in so the person enters it.";
const NO_TAB = "No tab is open for you in the person's Chrome. Open the site's login page with agent_browser_open, then call fill_login.";

export interface ChromeFillDeps {
  link: LiveLink;
  botId: string;
  threadId: string;
  /** The bot's tab in front in this Chrome, or null when it has none. */
  tab(): Grant | null;
  remember: FillLoginDeps["remember"];
  /** Looks in the person's connected mailbox for the code the page asks for; absent when none can be read in this turn. */
  emailCode?(ask: EmailCodeAsk): Promise<EmailCodeAnswer>;
  turnActive?(): boolean;
  signal?: AbortSignal;
  now?(): number;
  sleep?(ms: number): Promise<void>;
}

const FILLED: Record<FillLoginResult["filled"][number], FilledField> = { username: "username", password: "password", otp: "code" };

export async function fillLoginInChrome(input: FillLoginInput, deps: ChromeFillDeps): Promise<FillLoginOutcome> {
  if (deps.turnActive?.() === false) return { ok: false, text: TURN_ENDED };
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const tab = deps.tab();
  if (!tab) return { ok: false, text: NO_TAB };
  if (deps.link.personControl.held(tab.grant)) return { ok: false, text: refusalText("held-by-person") };
  deps.link.noteThread(tab.grant, deps.threadId);
  const read = await deps.link.ops.request({ op: "status", args: {}, tab: { grant: tab.grant }, botId: deps.botId, threadId: deps.threadId, remainingMs: 15_000, ...(deps.signal ? { signal: deps.signal } : {}) });
  if (!read.ok) return { ok: false, text: outcomeText(read) };
  const pageUrl = (read.value as { url?: unknown } | null)?.url;
  if (typeof pageUrl !== "string" || !pageUrl || pageUrl === "about:blank") return { ok: false, text: NO_PAGE };
  const choice = await chooseLogin(input, pageUrl);
  if (choice.kind === "done") return choice.outcome;
  const { pageHost, addressOnly, wantedUsername } = choice;
  const prepared = addressOnly
    ? { ok: true as const, login: choice.login, secrets: { password: "", totp: null } }
    : await prepareFillLogin(choice.login, { host: pageHost, topUrl: pageUrl, wantedUsername });
  if (deps.turnActive?.() === false) return { ok: false, host: pageHost, text: TURN_ENDED };
  if (!prepared.ok) return { ok: false, host: pageHost, text: prepared.text };
  const { login, secrets } = prepared;
  if (secrets.password) deps.remember(secrets.password, "password", login.bots);
  if (secrets.totp) deps.remember(secrets.totp.secret, "password", login.bots);
  let otp: string | undefined;
  if (secrets.totp) {
    const left = secrets.totp.period * 1000 - (now() % (secrets.totp.period * 1000));
    if (left < 3_000) await sleep(left + 250);
    otp = totpCode(secrets.totp, now());
    deps.remember(otp, "code", login.bots);
  }
  const mail: { supplied: Extract<EmailCodeAnswer, { kind: "code" }> | null; miss: string | null; wanted: boolean } = { supplied: null, miss: null, wanted: false };
  const askedAt = now();
  const emailed = async (): Promise<{ otp: string | null; miss?: string }> => {
    if (!deps.emailCode) return { otp: null, miss: NO_MAILBOX };
    const answer = await deps.emailCode({ site: loginSite(pageHost), boxes: 1, askedAt, via: "unknown", now, sleep });
    if (answer.kind === "code") {
      mail.supplied = answer;
      deps.remember(answer.code, "code", login.bots);
      return { otp: answer.code };
    }
    if (answer.kind === "miss") mail.miss = `${CODE_MISS[answer.why]} ${CODE_FROM_PERSON}`;
    if (answer.kind === "no-mailbox") { mail.wanted = true; mail.miss = NO_MAILBOX; }
    return { otp: null, ...(mail.miss ? { miss: mail.miss } : {}) };
  };
  // Security: a stopped turn cancels the op, so the person's Chrome stops typing and submitting the login.
  const stop = new AbortController();
  const onAbort = () => stop.abort();
  deps.signal?.addEventListener("abort", onAbort, { once: true });
  const watch = deps.turnActive ? setInterval(() => { if (deps.turnActive?.() === false) stop.abort(); }, 1_000) : null;
  watch?.unref?.();
  let outcome: OpOutcome;
  try {
    outcome = await deps.link.ops.request({
      op: "fillLogin",
      args: {
        loginSite: login.site, hosts: login.hosts, exact: login.exactHost, username: login.username, password: secrets.password,
        ...(otp ? { otp } : {}), ...(!secrets.totp && deps.emailCode ? { emailedOtp: true } : {}), submit: input.submit !== false,
      },
      tab: { grant: tab.grant }, botId: deps.botId, threadId: deps.threadId, remainingMs: FILL_IN_CHROME_MS, otp: emailed, signal: stop.signal,
    });
  } finally {
    if (watch) clearInterval(watch);
    deps.signal?.removeEventListener("abort", onAbort);
  }
  const base = { host: pageHost, ...(addressOnly ? {} : { loginId: login.id }), ...(mail.wanted ? { wantsMailbox: true } : {}) };
  if (!outcome.ok && deps.turnActive?.() === false) return { ok: false, ...base, text: TURN_ENDED };
  if (!outcome.ok) return { ok: false, ...base, text: outcomeText(outcome, { site: loginLabel(login) }) };
  const result = outcome.value as FillLoginResult | null;
  if (!result || !Array.isArray(result.filled)) return { ok: false, ...base, text: refusalText("bad-op") };
  const filled = [...new Set(result.filled.map((field) => FILLED[field]))];
  const fromMailbox = mail.supplied !== null && filled.includes("code");
  if (fromMailbox) mail.supplied?.typed();
  const said = fillSentence(result, { login, pageHost, addressOnly, filled, hasTotp: Boolean(secrets.totp), help: mail.miss ?? CODE_FROM_PERSON });
  return { ...base, ok: said.ok, filled, text: `${said.text}${fromMailbox ? FROM_MAILBOX : ""}` };
}

/** The sentence the bot hears for a fill's result: the same words as a fill in its own browser. */
export function fillSentence(result: FillLoginResult, about: { login: FillCandidate; pageHost: string; addressOnly: boolean; filled: FilledField[]; hasTotp: boolean; help: string }): { ok: boolean; text: string } {
  const { login, pageHost: host, addressOnly, filled } = about;
  const who = `${login.username || (addressOnly ? EMAIL_LOGIN : "the saved login")}${login.source === "1password" ? " (from 1Password)" : ""}`;
  const words = joinWords(filled.map((field) => FIELD_WORDS[field]));
  const cleared = addressOnly ? "The code was cleared from the page." : "The password was cleared from the page.";
  const named = result.title ? ` (“${result.title.slice(0, 120)}”)` : "";
  const signedIn = `Filled ${words} for ${who} on ${host} and submitted it; the page is now ${pageAddress(result.url)}${named}. Check you are signed in.`;
  const leave = (next: string) => ({ ok: true, text: `Filled ${words} for ${who} on ${host}. ${next}${filled.some((field) => field !== "username") ? ` The password is cleared from the page in ${SECRET_HOLD_MS / 1000} seconds.` : ""} You never see the password; do not read it back from the page.` });
  const noKey = addressOnly || about.hasTotp ? "" : ", and the saved login has no 2FA key";
  switch (result.stopped) {
    case undefined:
      return { ok: true, text: signedIn };
    case "moved":
      return { ok: false, text: `The page moved away from ${host} before anything was filled. Open its login page again, then call fill_login.` };
    case "no-fields":
      return { ok: false, text: `No login fields found on ${host}. Open its sign-in page (the one with the username, password or code box), then call fill_login again.` };
    case "not-taken":
      return { ok: false, text: `Could not fill the login fields on ${host}: the page did not take the typing. Click the field once, then call fill_login again, or call request_sign_in.` };
    case "rejected": {
      const alert = result.alert ? ` It said: “${result.alert.slice(0, 300)}”.` : "";
      return { ok: false, text: `The site did not accept the login for ${who} on ${host}: it asked for it again, and nothing was submitted twice.${alert} Check the saved login in Settings → Vault, or call request_sign_in. ${cleared}` };
    }
    case "human":
      return result.submitted
        ? { ok: true, text: `Submitted ${words} for ${who}, and a human check (CAPTCHA) appeared. Call request_sign_in so the person finishes signing in.` }
        : leave("It was not submitted: the page shows a human check (CAPTCHA). Call request_sign_in so the person completes it and presses the sign-in button.");
    case "code-needed":
      return filled.length && result.submitted
        ? { ok: true, text: `Submitted ${words} for ${who}. The page now asks for a one-time code${noKey}. ${about.help}` }
        : { ok: false, text: `This page on ${host} asks for a one-time code${noKey}. ${about.help}` };
    case "no-control":
      return leave("It was not submitted: Enter did nothing and the page has no sign-in button to press. Press the page's own sign-in button now.");
    case "not-submitted":
      return leave("Submit the form now (its sign-in button, or Enter).");
    case "no-password-box":
      return addressOnly
        ? { ok: true, text: `Submitted ${words} for ${who}, but no code box followed on ${host}. Look at the page: if it asks for something else, or sent a link, call request_sign_in so the person finishes.` }
        : { ok: true, text: `Submitted ${words} for ${who}, but no password box followed on ${host}. Look at the page, then call fill_login again once it shows the password box.` };
    case "no-answer":
      return result.submitted
        ? { ok: true, text: `Submitted ${words} for ${who}; the page has not answered since. Check you are signed in.` }
        : { ok: false, text: "The browser closed or did not answer. Open the login page again, then call fill_login." };
  }
}
