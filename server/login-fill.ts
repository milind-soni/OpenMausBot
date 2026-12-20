// The bot never holds the password. Values go through private browser input, and the bot hears what was filled or why not.
import { randomBytes } from "node:crypto";

import { loginLabel, loginOriginCheck, loginPageCheck, loginPlace, loginSite, type LoginBots, type LoginPlace, type LoginSource } from "../shared/logins.ts";
import { scrubHeldSecrets } from "../shared/redact.ts";
import type { SecretHold } from "./browser-secret-hold.ts";
import type { CodeMiss } from "./email-code.ts";
import { totpCode, type TotpKey } from "./totp.ts";

/** Its secrets are read only when it is about to be filled. */
export interface FillCandidate extends LoginPlace {
  id: string;
  username: string;
  source: LoginSource;
  /** Which bots may use this login; a value filled from it is masked only in their text. */
  bots?: LoginBots;
  /** The bot whose turn is filling it. */
  botId?: string;
  secrets(): Promise<{ password: string; totp: TotpKey | null }>;
  /** When set, this page address must match too. Bitwarden URI match modes. */
  acceptsPage?(pageUrl: string): boolean;
}

export interface FillLoginDeps {
  engine(args: string[]): Promise<Record<string, unknown> | null>;
  frames?(): Promise<LoginFrame[]>;
  closeFrames?(): Promise<void>;
  insertText(text: string): Promise<void>;
  /** A key pressed at the focused element, as real input. */
  press(key: string): Promise<void>;
  /** A real click on the element a CSS selector names. */
  click(selector: string): Promise<void>;
  remember(value: string, kind: "password" | "code", bots?: LoginBots): void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  turnActive?(): boolean;
  /** Looks in the person's connected mailbox for a code the page asks for. Absent: no mailbox can be read in this turn. */
  emailCode?(ask: EmailCodeAsk): Promise<EmailCodeAnswer>;
}

/** An embedded document evaluated through the driver's private, isolated world. */
export interface LoginFrame {
  id: string;
  parentId: string | null;
  url: string;
  evaluate(script: string, topOrigin: string): Promise<unknown>;
  click(selector: string, topOrigin: string): Promise<void>;
  gone(topOrigin: string): Promise<boolean>;
}

export type LoginBrowserInput = Pick<FillLoginDeps, "engine" | "frames" | "closeFrames" | "insertText" | "press" | "click">;

/** What the page says about where its code went. */
export type CodeVia = "email" | "other" | "unknown";

export interface EmailCodeAsk {
  site: string;
  /** Boxes the code goes into; more than one means one character each. */
  boxes: number;
  /** When this fill submitted the step that asked for it; null when the box was already there. */
  askedAt: number | null;
  via: CodeVia;
  now(): number;
  sleep(ms: number): Promise<void>;
}

export type EmailCodeAnswer =
  | { kind: "code"; code: string; typed(): void }
  | { kind: "miss"; why: CodeMiss }
  | { kind: "no-mailbox" }
  | { kind: "skip" };

export interface FillLoginInput {
  username?: string;
  /** Sign in with only this address: for a site that sends a code instead of asking for a password. */
  email?: string;
  /** Submit what was filled; false leaves that to the bot. */
  submit?: boolean;
  /** The bot whose turn is filling it; the outcome text is scrubbed for that bot. */
  botId?: string;
  candidates(pageHost: string, pageUrl?: string): Promise<FillCandidate[]>;
  available(): Promise<Array<LoginPlace & { username: string }>>;
  /** Why 1Password's logins may be missing just now. */
  trouble?(): string | undefined;
}

export type FilledField = "username" | "password" | "code";

export interface FillLoginOutcome {
  ok: boolean;
  /** What the bot is told. Never a value. */
  text: string;
  host?: string;
  loginId?: string;
  filled?: FilledField[];
  held?: SecretHold;
  /** The page wants an emailed code and no mailbox is connected: the person can be offered one. */
  wantsMailbox?: boolean;
}

/** How long a filled secret may stay on a page before it is cleared, with page scripts refused there meanwhile. */
export const SECRET_HOLD_MS = 60_000;
const ENTER_WAIT_MS = 2_000;
const OUTCOME_WAIT_MS = 8_000;
const NEXT_STEP_WAIT_MS = 10_000;
const FRAME_WAIT_MS = 10_000;
const FILL_BUDGET_MS = 25_000;
const FIELD_RETRY_WAIT_MS = 1_500;
const CONTROL_READY_WAIT_MS = 1_500;
const POLL_MS = 250;
const MAX_STEPS = 3;
export const TURN_ENDED = "Stopped filling this login because the turn ended.";

class LoginTurnEnded extends Error {}

const MARK = "data-omb-login";

// Shared by every page script: what a person could see, which fields this fill marked, a site's error line, a CAPTCHA.
const PAGE_HELPERS = `
  const MARK = ${JSON.stringify(MARK)};
  const queryAllDeep = (root, selector) => {
    const found = Array.from(root.querySelectorAll(selector));
    for (const host of root.querySelectorAll("*")) {
      if (host.shadowRoot) found.push(...queryAllDeep(host.shadowRoot, selector));
    }
    return found;
  };
  const all = (selector) => queryAllDeep(document, selector);
  const pendingText = /^(?:loading|please wait|signing in|processing)[.!…]*$/i;
  const hostOf = (el) => {
    const root = el.getRootNode ? el.getRootNode() : null;
    return root && root.host ? root.host : null;
  };
  const visible = (el) => {
    if (!(el instanceof Element) || !el.isConnected || el.getClientRects().length === 0) return false;
    for (let node = el; node; node = node.parentElement || hostOf(node)) {
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" || style.opacity === "0") return false;
    }
    return true;
  };
  const usableInput = (el) => {
    if (!(el instanceof HTMLInputElement) || el.disabled || el.readOnly || el.type === "hidden" || !visible(el)) return false;
    const bounds = el.getBoundingClientRect();
    const clips = (overflow) => overflow === "hidden" || overflow === "clip";
    for (let node = el; node; node = node.parentElement || hostOf(node)) {
      if (node.inert || node.getAttribute("aria-hidden") === "true") return false;
      const style = getComputedStyle(node);
      if (node === el || (!clips(style.overflowX) && !clips(style.overflowY))) continue;
      const clip = node.getBoundingClientRect();
      if ((clips(style.overflowX) && (clip.width <= 0 || bounds.right <= clip.left || bounds.left >= clip.right)) ||
          (clips(style.overflowY) && (clip.height <= 0 || bounds.bottom <= clip.top || bounds.top >= clip.bottom))) return false;
    }
    return true;
  };
  const marked = (prefix) => all("[" + MARK + "]").filter((el) => (el.getAttribute(MARK) || "").startsWith(prefix));
  const secretField = (el) => /:(?:password|code\\d+)$/.test(el.getAttribute(MARK) || "");
  const alertText = () => {
    for (const el of document.querySelectorAll('[role="alert"], [aria-live="assertive"], [aria-live="polite"], .error, .alert, [class*="error" i]')) {
      if (!visible(el) || el.querySelector("input, select, textarea")) continue;
      const text = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
      if (pendingText.test(text)) continue;
      if (text && text.length <= 300) return text.slice(0, 200);
    }
    return "";
  };
  const pending = () => Boolean(document.querySelector('[aria-busy="true"]')) ||
    all('[role="status"], [role="alert"], [aria-live]').some((el) => visible(el) && pendingText.test((el.innerText || el.textContent || "").trim()));
  // A page sending a login by script shows no submit event: it marks itself busy or disables the form's submit control.
  const sending = (fields) => {
    const form = fields.map((el) => el.form).find(Boolean);
    const controls = form ? Array.from(form.querySelectorAll("button, input[type=submit], input[type=image]")).filter((el) => el.type === "submit" || el.type === "image") : [];
    return pending() || controls.some((el) => el.disabled);
  };
  const humanCheck = () => Array.from(document.querySelectorAll("iframe")).some((frame) => {
    const src = frame.getAttribute("src") || "";
    if (!/recaptcha|hcaptcha|challenges\\.cloudflare\\.com|arkoselabs|funcaptcha/i.test(src) || /size=invisible|checkbox-invisible/i.test(src)) return false;
    const box = frame.getBoundingClientRect();
    return visible(frame) && box.width > 100 && box.height > 60;
  });
`;

// Marks this step's username, password and one-time-code boxes `<nonce>:<step>:<name>`; marks an earlier step left stay,
// so a failure can still clear them.
const FIND_FIELDS = `((nonce, step) => {
  ${PAGE_HELPERS}
  const key = nonce + ":" + step + ":";
  for (const old of all("[" + MARK + "]")) {
    const owner = old.getAttribute(MARK) || "";
    if (!owner.startsWith(nonce + ":") || owner.startsWith(key)) old.removeAttribute(MARK);
  }
  const tokens = (el) => (el.getAttribute("autocomplete") || "").toLowerCase().split(/\\s+/);
  const hint = (el) => {
    const host = hostOf(el);
    const labels = el.labels ? Array.from(el.labels).map((label) => label.innerText || label.textContent || "").join(" ") : "";
    return [el.name, el.id, el.getAttribute("aria-label"), el.placeholder, el.getAttribute("autocomplete"),
      host && host.getAttribute("name"), host && host.getAttribute("id"), host && host.getAttribute("label"),
      host && host.getAttribute("aria-label"), host && host.getAttribute("placeholder"), host && host.getAttribute("autocomplete"),
      labels].join(" ").toLowerCase();
  };
  const plain = (el) => el.type === "text" || el.type === "email" || el.type === "tel";
  // A strong hint makes even a password-type box a code box; a weak one
  // ("verify", "code") only a plain one, so a sign-up form's "verify
  // password" box is never taken for a code.
  const STRONG = /(?:^|[^a-z])t?otp|2fa|mfa|two[-_ ]?factor|one[-_ ]?time/;
  const WEAK = /verif|security[-_ ]?code|auth\\w*[-_ ]?code|passcode|\\bcode\\b/;
  const NOT_CODE = /zip|postal|promo|coupon|country|area|invite|referr/;
  const isCode = (el) => tokens(el).includes("one-time-code") ||
    ((plain(el) || el.type === "number" || el.type === "password") && STRONG.test(hint(el)) && !NOT_CODE.test(hint(el))) ||
    ((plain(el) || el.type === "number") && WEAK.test(hint(el)) && !NOT_CODE.test(hint(el)));
  const inputs = all("input").filter(usableInput);
  const codes = inputs.filter(isCode);
  const rest = inputs.filter((el) => !codes.includes(el));
  const isNew = (el) => tokens(el).includes("new-password");
  const passwords = rest.filter((el) => el.type === "password" && !isNew(el));
  const fresh = rest.filter((el) => el.type === "password" && isNew(el));
  // Some sign-in forms (TikTok's) mark their only password box new-password.
  const steps = (() => { try { return location.pathname.split("/").map((step) => decodeURIComponent(step).toLowerCase()); } catch { return []; } })();
  const PAGE = /\\.(?:html?|xhtml|shtml|php|aspx?|jspx?|do|action|cgi|cfm|servlet)$/;
  const signIn = steps.some((step) => ["login", "log-in", "signin", "sign-in"].includes(step.replace(PAGE, ""))) &&
    !steps.some((step) => ["signup", "sign-up", "register", "registration", "join", "reset", "forgot", "change"].some((word) => step.includes(word)));
  const password = passwords.find((el) => tokens(el).includes("current-password")) || passwords[0] ||
    (signIn && fresh.length === 1 ? fresh[0] : null);
  const USER = /user|e-?mail|login|account|identifier|phone|mobile/;
  const userLike = (el) => tokens(el).includes("username") || tokens(el).includes("email") || el.type === "email" || (plain(el) && USER.test(hint(el)));
  let username = null;
  if (password) {
    const scope = rest.filter((el) => el !== password && plain(el) && (password.form ? el.form === password.form : !el.form));
    const before = scope.filter((el) => el.compareDocumentPosition(password) & Node.DOCUMENT_POSITION_FOLLOWING);
    username = before.filter(userLike).pop() || before.pop() || scope.find(userLike) || null;
  } else {
    username = rest.find((el) => tokens(el).includes("username")) || rest.find((el) => plain(el) && userLike(el)) || null;
  }
  let boxes = [];
  if (codes.length) {
    const first = codes[0];
    const near = (el) => el.parentElement === first.parentElement || (el.parentElement && first.parentElement && el.parentElement.parentElement === first.parentElement.parentElement);
    const group = first.maxLength === 1 ? inputs.filter((el) => el.maxLength === 1 && near(el)) : [];
    boxes = group.length >= 4 ? group : [first];
  } else if (inputs.length === 6 && inputs.every((el) =>
    el.type === "number" && el.getAttribute("maxlength") === "1" &&
    !NOT_CODE.test(hint(el)) && el.parentElement?.parentElement === inputs[0].parentElement?.parentElement
  ) && all("h1, h2, h3, h4, h5, h6, [role=heading], legend").some((el) =>
    visible(el) && /^verify security code$/i.test((el.textContent || "").trim())
  )) {
    boxes = inputs;
  }
  if (username) username.setAttribute(MARK, key + "username");
  if (password) password.setAttribute(MARK, key + "password");
  boxes.forEach((el, index) => el.setAttribute(MARK, key + "code" + index));
  const words = ((document.body && (document.body.innerText || document.body.textContent)) || "").toLowerCase().slice(0, 8000);
  const emailed = /(?:sent|check|enter|emailed).{0,60}(?:e-?mail|inbox|\\S@\\S)|(?:e-?mail|inbox).{0,60}(?:code|sent)|code.{0,60}(?:e-?mail|inbox|\\S@\\S)/.test(words);
  const via = emailed ? "email" : /authenticator|text message|\\bsms\\b|whatsapp/.test(words) ? "other" : "unknown";
  return JSON.stringify({ href: location.href, username: Boolean(username), password: Boolean(password), code: boxes.length, via, human: humanCheck(), alert: alertText(), embedded: all("iframe, frame").some(visible) });
})`;

/** "type" empties the field the way typing over it would, so a React-style form's state follows; "submit" only focuses it,
 * and listens for the form being sent. */
const FOCUS_FIELD = `((nonce, key, mode, keep) => {
  ${PAGE_HELPERS}
  const activeElement = () => {
    let node = document.activeElement;
    while (node && node.shadowRoot && node.shadowRoot.activeElement) node = node.shadowRoot.activeElement;
    return node;
  };
  const el = all("[" + MARK + "=\\"" + key + "\\"]")[0] || null;
  if (!(el instanceof HTMLInputElement)) return JSON.stringify({ href: location.href, focused: false, same: false });
  if (mode === "type" && typeof keep === "string" && el.value === keep) return JSON.stringify({ href: location.href, focused: true, same: true });
  if (mode === "submit" && !window["__ombLogin" + nonce]) {
    const sent = window["__ombLogin" + nonce] = { submitted: false, leaving: false };
    addEventListener("submit", () => { sent.submitted = true; }, true);
    addEventListener("beforeunload", () => { sent.leaving = true; }, true);
  }
  try { el.scrollIntoView({ block: "center" }); } catch {}
  el.focus();
  if (mode === "type" && el.value) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(el, "");
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }
  const busy = mode === "submit" && sending(marked(nonce + ":").filter((field) => field instanceof HTMLInputElement));
  return JSON.stringify({ href: location.href, focused: activeElement() === el, same: false, busy });
})`;

// Chromium's Input.insertText follows focus without a DOM node ID. Keep embedded secrets bound to the marked field.
const WRITE_FRAME_FIELD = `((key, text, keep) => {
  ${PAGE_HELPERS}
  const el = marked(key).find((field) => field.getAttribute(MARK) === key);
  if (!usableInput(el)) return JSON.stringify({ written: false });
  if (typeof keep === "string" && el.value === keep) return JSON.stringify({ written: true, same: true });
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  setter.call(el, text);
  el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText" }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return JSON.stringify({ written: true });
})`;

const CHECK_FIELDS = `((key) => {
  ${PAGE_HELPERS}
  const out = {};
  for (const el of marked(key)) out[(el.getAttribute(MARK) || "").slice(key.length)] = typeof el.value === "string" && el.value.length > 0;
  return JSON.stringify(out);
})`;

/** The form's own submit button first, else a button named for signing in anywhere on the page. */
const MARK_SUBMIT = `((key, last) => {
  ${PAGE_HELPERS}
  const field = marked(key + last).find((el) => el instanceof HTMLInputElement && el.getAttribute(MARK) === key + last);
  if (!usableInput(field) || !field.value) return JSON.stringify({ found: false, stale: true });
  const label = (el) => {
    const host = hostOf(el);
    return (el.innerText || el.value || el.getAttribute("aria-label") || el.title ||
      (host && (host.innerText || host.textContent || host.getAttribute("aria-label"))) || "").replace(/\\s+/g, " ").trim();
  };
  const NAMED = /^(?:sign ?in|log ?in|log ?on|sign ?on|continue|next|submit|verify|confirm)$/i;
  const enabled = (el) => !el.disabled && el.getAttribute("aria-disabled") !== "true";
  const inForm = field && field.form
    ? Array.from(field.form.querySelectorAll("button, input[type=submit], input[type=image]")).filter((el) => visible(el) && (el.type === "submit" || el.type === "image"))
    : [];
  const control = inForm.find((el) => NAMED.test(label(el))) || inForm[0] ||
    all('button, [role="button"], input[type=submit], input[type=button]').find((el) => visible(el) && NAMED.test(label(el)));
  if (!control || !enabled(control)) return JSON.stringify({ found: false, pending: Boolean(control) || pending() });
  control.setAttribute(MARK, key + "submit");
  return JSON.stringify({ found: true });
})`;

const PAGE_STATE = `((nonce, key, expectPassword) => {
  ${PAGE_HELPERS}
  const ours = marked(key).filter((el) => el instanceof HTMLInputElement);
  const sent = window["__ombLogin" + nonce] || {};
  return JSON.stringify({
    href: location.href, title: document.title, present: ours.some(visible), busy: sending(ours),
    passwordReady: expectPassword && !pending() && all('input[type="password"]').some(usableInput),
    submitted: sent.submitted === true, leaving: sent.leaving === true, alert: alertText(), human: humanCheck(),
  });
})`;

const CLEAR_SECRETS = `((nonce) => {
  ${PAGE_HELPERS}
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  let cleared = 0;
  const fields = marked(nonce + ":").filter(el => el instanceof HTMLInputElement && secretField(el));
  for (const el of fields) {
    if (!el.value) continue;
    setter.call(el, "");
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    cleared++;
  }
  if (fields.some(el => el.value)) return null;
  return JSON.stringify({ href: location.href, cleared, matched: fields.length });
})`;

const UNMARK = `((nonce) => {
  ${PAGE_HELPERS}
  for (const el of marked(nonce + ":")) el.removeAttribute(MARK);
  try { delete window["__ombLogin" + nonce]; } catch {}
  return JSON.stringify({ href: location.href });
})`;

function call(script: string, ...args: unknown[]): string {
  return `${script}(${args.map((arg) => JSON.stringify(arg ?? null)).join(", ")})`;
}

/** agent-browser hands back the expression's result, which these scripts make a JSON string. */
function evaluated(data: Record<string, unknown> | null): Record<string, unknown> | null {
  let value: unknown = data?.result;
  for (let depth = 0; depth < 2 && typeof value === "string"; depth++) {
    try { value = JSON.parse(value); } catch { return null; }
  }
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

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

export function joinWords(words: string[]): string {
  return words.length <= 1 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/** Without its query or fragment, where sign-in pages carry codes and tokens. */
export function pageAddress(href: string): string {
  try { const url = new URL(href); return `${url.origin}${url.pathname}`; } catch { return "the next page"; }
}

function siteOf(href: string): string | null {
  const page = loginPageCheck(href);
  return page.ok ? loginSite(page.pageHost) : null;
}

function sameDocumentUrl(a: string, b: string): boolean {
  return a.split("#", 1)[0] === b.split("#", 1)[0];
}

export const FIELD_WORDS: Record<FilledField, string> = { username: "the username", password: "the password", code: "the one-time code" };
export const EMAIL_LOGIN = "An email sign-in";
export const CODE_FROM_INBOX = "If the site sent it to the person's own email or phone, read it from their connected email or messages and type it in yourself; otherwise call request_sign_in so the person enters it.";

export const CODE_MISS: Record<CodeMiss, string> = {
  "wrong-sender": "An email that looked like a sign-in code arrived, but not from an address of this site, so OpenMausBot did not use it.",
  ambiguous: "The site's email held more than one possible code, or two different codes arrived, so OpenMausBot typed none rather than guess.",
  used: "The only code in the site's email had already been tried here, so OpenMausBot did not type it again.",
  "not-found": "No email with a code from this site arrived in the connected mailbox within about a minute.",
  unreadable: "OpenMausBot could not read the connected mailbox just now.",
};
export const FROM_MAILBOX = " OpenMausBot read the code from the person's connected email and typed it; you never see it or the email.";

interface PageState { href: string; title: string; present: boolean; busy: boolean; passwordReady: boolean; submitted: boolean; leaving: boolean; alert: string; human: boolean }

function pageState(value: Record<string, unknown> | null): PageState | null {
  if (!value || typeof value.href !== "string") return null;
  return {
    href: value.href, title: typeof value.title === "string" ? value.title : "", present: value.present === true, busy: value.busy === true,
    passwordReady: value.passwordReady === true,
    submitted: value.submitted === true, leaving: value.leaving === true,
    alert: typeof value.alert === "string" ? value.alert : "", human: value.human === true,
  };
}

export async function fillLogin(input: FillLoginInput, deps: FillLoginDeps): Promise<FillLoginOutcome> {
  if (deps.turnActive?.() === false) return { ok: false, text: TURN_ENDED };
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const page = await deps.engine(["get", "url"]);
  const pageUrl = typeof page?.url === "string" ? page.url : "";
  if (!page || !pageUrl || pageUrl === "about:blank") return { ok: false, text: NO_PAGE };
  const runOptions = (host: string) => ({ submit: input.submit !== false, host, topUrl: pageUrl, deps, now, sleep });
  const choice = await chooseLogin(input, pageUrl, deps.emailCode ? { codeOnly: async (pageHost: string) => {
    const run = new LoginRun(addressOnly(pageHost, "", input.botId), { ...runOptions(pageHost), addressOnly: true });
    return await run.onlyWantsACode() ? run.run() : null;
  } } : {});
  if (choice.kind === "done") return choice.outcome;
  return new LoginRun(choice.login, { ...runOptions(choice.pageHost), addressOnly: choice.addressOnly }).run();
}

export const NO_PAGE = "The browser has no page open. Open the site's login page first, then call fill_login.";

export type LoginChoice =
  | { kind: "done"; outcome: FillLoginOutcome }
  | { kind: "login"; login: FillCandidate; pageHost: string; addressOnly: boolean };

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
  return { kind: "login", login, pageHost, addressOnly: false };
}

const ADDRESS = /^[^\s@<>()",;:]{1,200}@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/iu;

/** A sign-in with no saved password: it fills on the page's own site. */
function addressOnly(pageHost: string, email: string, botId?: string): FillCandidate {
  return { ...loginPlace(pageHost), id: "", username: email, source: "settings", ...(botId ? { botId } : {}), secrets: async () => ({ password: "", totp: null }) };
}

interface Found {
  href: string;
  username: boolean;
  password: boolean;
  code: number;
  via: CodeVia;
  human: boolean;
  alert: string;
  embedded: boolean;
}

function found(value: Record<string, unknown> | null): Found | null {
  if (!value || typeof value.href !== "string") return null;
  return {
    href: value.href, username: value.username === true, password: value.password === true,
    code: typeof value.code === "number" ? Math.min(Math.max(0, value.code), 12) : 0,
    via: value.via === "email" || value.via === "other" ? value.via : "unknown",
    human: value.human === true, alert: typeof value.alert === "string" ? value.alert : "", embedded: value.embedded === true,
  };
}

type Submitted = { kind: "no-control" } | { kind: "reset" } | { kind: "unconfirmed" } | { kind: "done"; changed: boolean; href: string; title: string; alert: string; human: boolean };
type StepFill = { kind: "typed"; last: string } | { kind: "none" } | { kind: "moved" } | { kind: "incomplete" };

/** One fill_login call on one login: each step fills what the page shows and submits it, then reads what the page did. */
class LoginRun {
  private readonly nonce = randomBytes(12).toString("hex");
  private readonly login: FillCandidate;
  private readonly submit: boolean;
  private readonly deps: FillLoginDeps;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly host: string;
  private readonly topUrl: string;
  private readonly topOrigin: string;
  private readonly embeddedSecrets = new Set<LoginFrame>();
  private frame: LoginFrame | undefined;
  private usedFrame = false;
  private deadline: number;
  private readonly addressOnly: boolean;
  private submittedAt: number | null = null;
  private codeHelp: string = CODE_FROM_INBOX;
  private fromMailbox = false;
  private wantsMailbox = false;
  private readonly done = new Set<FilledField>();
  private secrets: { password: string; totp: TotpKey | null } | null = null;
  private clearPending = false;
  private secretUrl: string | null = null;

  constructor(login: FillCandidate, options: { submit: boolean; host: string; topUrl: string; deps: FillLoginDeps; now: () => number; sleep: (ms: number) => Promise<void>; addressOnly?: boolean }) {
    this.login = login;
    this.addressOnly = options.addressOnly === true;
    this.submit = options.submit;
    this.host = options.host;
    this.topUrl = options.topUrl;
    this.topOrigin = new URL(options.topUrl).origin;
    this.deps = options.deps;
    this.now = options.now;
    this.sleep = options.sleep;
    this.deadline = this.now() + FILL_BUDGET_MS;
  }

  private stillHere(href: string): boolean {
    return loginOriginCheck(href, this.login).ok && this.login.acceptsPage?.(href) !== false;
  }

  private checkActive(): void {
    if (this.deps.turnActive?.() === false) throw new LoginTurnEnded(TURN_ENDED);
  }

  private page(script: string, ...args: unknown[]): Promise<Record<string, unknown> | null> {
    return this.inDocument(this.frame, script, ...args);
  }

  private async inDocument(frame: LoginFrame | undefined, script: string, ...args: unknown[]): Promise<Record<string, unknown> | null> {
    try {
      const expression = call(script, ...args);
      if (!frame) return evaluated(await this.deps.engine(["eval", expression]));
      const origin = JSON.stringify(new URL(frame.url).origin);
      const guarded = `(() => globalThis.origin === ${origin} && location.origin === ${origin} ? (${expression}) : null)()`;
      return evaluated({ result: await frame.evaluate(guarded, this.topOrigin) });
    } catch { return null; }
  }

  private who(): string {
    return `${this.login.username || (this.addressOnly ? EMAIL_LOGIN : "the saved login")}${this.login.source === "1password" ? " (from 1Password)" : ""}`;
  }

  private filledWords(): string {
    return joinWords([...this.done].map((field) => FIELD_WORDS[field]));
  }

  private outcome(ok: boolean, text: string, held?: SecretHold): FillLoginOutcome {
    const hold = held ?? this.secretHold();
    const said = `${text}${this.fromMailbox ? FROM_MAILBOX : ""}`;
    return { ok, host: this.host, ...(this.addressOnly ? {} : { loginId: this.login.id }), filled: [...this.done], ...(hold ? { held: hold } : {}), ...(this.wantsMailbox ? { wantsMailbox: true } : {}), text: scrubHeldSecrets(said, this.login.botId) };
  }

  /** Every password and code this run filled, on whatever document still has them. */
  private async clear(): Promise<boolean> {
    const remaining = [...this.embeddedSecrets];
    for (const frame of remaining) {
      const cleared = await this.inDocument(frame, CLEAR_SECRETS, this.nonce);
      if (!cleared && !await frame.gone(this.topOrigin).catch(() => false)) continue;
      await this.inDocument(frame, UNMARK, this.nonce);
      this.embeddedSecrets.delete(frame);
    }
    let topCleared = true;
    if (!this.frame || this.secretUrl) {
      const result = await this.inDocument(undefined, CLEAR_SECRETS, this.nonce);
      topCleared = result !== null && (!this.secretUrl || Number(result.matched) > 0);
      this.clearPending = !topCleared;
      if (topCleared) {
        this.secretUrl = null;
        await this.inDocument(undefined, UNMARK, this.nonce);
      }
    }
    if (this.frame && !this.embeddedSecrets.has(this.frame)) await this.page(UNMARK, this.nonce);
    return topCleared && this.embeddedSecrets.size === 0;
  }

  private async finish(ok: boolean, text: string): Promise<FillLoginOutcome> {
    if (this.embeddedSecrets.size) await this.clear();
    else if (!this.clearPending) await this.page(UNMARK, this.nonce);
    return this.outcome(ok, text);
  }

  private async failed(text: string): Promise<FillLoginOutcome> {
    const cleared = await this.clear();
    return this.outcome(false, cleared ? `${text} ${this.addressOnly ? "The code was" : "The password was"} cleared from the page.` : text);
  }

  private async findFrame(step: number, replaced?: LoginFrame): Promise<Found | null> {
    const frames = await this.deps.frames?.().catch(() => []) ?? [];
    const allowed = new Set<string>();
    let sameFrame: Found | null = null;
    for (const frame of frames) {
      if ((frame.parentId !== null && !allowed.has(frame.parentId)) || !this.stillHere(frame.url)) continue;
      allowed.add(frame.id);
      const fields = found(await this.inDocument(frame, FIND_FIELDS, this.nonce, step));
      if (fields && this.stillHere(fields.href)) {
        if (fields.password || fields.code > 0 || fields.human || (step === 0 && fields.username)) {
          this.frame = frame;
          this.usedFrame = true;
          return fields;
        }
        if (frame.id === replaced?.id) sameFrame = fields;
      }
      await this.inDocument(frame, UNMARK, this.nonce);
    }
    return sameFrame;
  }

  /** The fields a page shows; for a later step, waits up to `waitMs` for a password or code box. */
  private async find(step: number, waitMs: number): Promise<Found | null> {
    const started = this.now();
    let until = Math.min(this.deadline, started + waitMs);
    let replaced: LoginFrame | undefined;
    for (;;) {
      this.checkActive();
      if (this.frame && await this.frame.gone(this.topOrigin).catch(() => false)) {
        replaced = this.frame;
        this.frame = undefined;
      }
      let fields = found(await this.page(FIND_FIELDS, this.nonce, step));
      if ((step === 0 || replaced) && this.deps.frames && !this.frame && fields && this.stillHere(fields.href) && !fields.username && !fields.password && !fields.code && !fields.human) {
        const embedded = await this.findFrame(step, replaced);
        if (embedded && this.frame) return embedded;
        if (replaced && sameDocumentUrl(fields.href, this.topUrl)) fields = embedded;
        if (fields?.embedded && step === 0) until = Math.min(this.deadline, Math.max(until, started + FRAME_WAIT_MS));
      }
      const ready = fields && (fields.password || fields.code > 0 || fields.human || !this.stillHere(fields.href));
      if (ready || this.now() >= until) return fields;
      await this.sleep(POLL_MS);
    }
  }

  /** The page shows only a code box, so a code is all it needs: nothing here asks for a saved login. */
  async onlyWantsACode(): Promise<boolean> {
    const fields = await this.find(0, 0);
    const only = Boolean(fields && fields.code > 0 && !fields.password && !fields.username && this.stillHere(fields.href));
    if (!only) {
      await this.page(UNMARK, this.nonce);
      await this.deps.closeFrames?.();
    }
    return only;
  }

  async run(): Promise<FillLoginOutcome> {
    try {
      this.checkActive();
      return await this.steps();
    } catch (error) {
      const cleared = await this.clear();
      if (error instanceof LoginTurnEnded) return this.outcome(false, TURN_ENDED);
      if (!cleared && this.secretHold()) return this.outcome(false, "The login was interrupted. Check the form before trying again.");
      throw error;
    } finally {
      this.secrets = null;
      await this.deps.closeFrames?.().catch(() => undefined);
    }
  }

  private async steps(): Promise<FillLoginOutcome> {
    let fields = await this.find(0, 0);
    let step = 0;
    let retriedFields = false;
    for (;;) {
      if (!fields) {
        return step === 0
          ? this.outcome(false, "The browser closed or did not answer. Open the login page again, then call fill_login.")
          : this.usedFrame ? this.finish(false, this.unconfirmedSubmission())
          : this.finish(true, `Submitted ${this.filledWords()} for ${this.who()}; the page has not answered since. Check you are signed in.`);
      }
      if (!this.stillHere(fields.href)) {
        if (step === 0) return this.outcome(false, `The page moved away from ${this.host} before anything was filled. Open its login page again, then call fill_login.`);
        return this.finish(true, `Submitted ${this.filledWords()} for ${this.who()}; the page is now ${pageAddress(fields.href)}, where this login is not used. Check you are signed in, or call request_sign_in.`);
      }
      if (this.addressOnly && fields.password) {
        return this.finish(false, step > 0
          ? `Submitted ${this.filledWords()} for ${this.who()}, and ${this.host} now asks for a password, which this sign-in does not have. Call fill_login without email if a login is saved, or call request_sign_in.`
          : `This page on ${this.host} asks for a password, which a sign-in with only an address does not have. Call fill_login without email if a login is saved, or call request_sign_in.`);
      }
      if ((fields.password && this.done.has("password")) || (fields.code > 0 && this.done.has("code"))) {
        const said = fields.alert ? ` It said: “${fields.alert}”.` : "";
        return this.failed(`The site did not accept the login for ${this.who()} on ${this.host}: it asked for it again, and nothing was submitted twice.${said} Check the saved login in Settings → Vault, or call request_sign_in.`);
      }
      if (step > 0 && !fields.password && fields.code === 0) {
        if (fields.human) return this.finish(true, `Submitted ${this.filledWords()} for ${this.who()}, and a human check (CAPTCHA) appeared. Call request_sign_in so the person finishes signing in.`);
        if (this.usedFrame && fields.username) return this.failed(this.unconfirmedSubmission());
        if (this.addressOnly && this.done.has("code")) return this.finish(true, this.signedIn(fields.href, ""));
        if (this.addressOnly) return this.finish(true, `Submitted ${this.filledWords()} for ${this.who()}, but no code box followed on ${this.host}. Look at the page: if it asks for something else, or sent a link, call request_sign_in so the person finishes.`);
        if (!this.done.has("password")) return this.finish(true, `Submitted ${this.filledWords()} for ${this.who()}, but no password box followed on ${this.host}. Look at the page, then call fill_login again once it shows the password box.`);
        return this.finish(true, this.signedIn(fields.href, ""));
      }
      const typed = await this.fillStep(step, fields);
      if (typed.kind === "moved" || typed.kind === "incomplete") {
        const cleared = await this.clear();
        if (cleared && !retriedFields && fields.code === 0 && !fields.human) {
          const current = await this.find(step, FIELD_RETRY_WAIT_MS);
          if (current && this.stillHere(current.href) && current.password === fields.password && (current.username || current.password)
              && current.code === 0 && !current.human && (!current.alert || current.alert === fields.alert)) {
            fields = current;
            retriedFields = true;
            continue;
          }
          if (current && !this.stillHere(current.href)) {
            return this.outcome(false, `The page moved away from ${this.host} before the login was filled. Open its login page again, then call fill_login.`);
          }
        }
        return this.finish(false, `Could not finish filling the login on ${this.host}: the page changed or reset a field while it was being filled. Check the sign-in page before trying again.`);
      }
      if (typed.kind === "none") {
        if (this.embeddedSecrets.size) await this.clear();
        else if (!this.clearPending) await this.page(UNMARK, this.nonce);
        if (fields.code > 0 && !this.secretsHaveTotp()) {
          const noKey = this.addressOnly ? "" : ", and the saved login has no 2FA key";
          return step > 0
            ? this.outcome(true, `Submitted ${this.filledWords()} for ${this.who()}. The page now asks for a one-time code${noKey}. ${this.codeHelp}`)
            : this.outcome(false, `This page on ${this.host} asks for a one-time code${noKey}. ${this.codeHelp}`);
        }
        return !fields.username && !fields.password && fields.code === 0
          ? this.outcome(false, `No login fields found on ${this.host}. Open its sign-in page (the one with the username, password or code box), then call fill_login again.`)
          : this.outcome(false, `Could not fill the login fields on ${this.host}: the page did not take the typing. Click the field once, then call fill_login again, or call request_sign_in.`);
      }
      const codeMissing = fields.code > 0 && !this.secretsHaveTotp() && !this.done.has("code");
      const codeNote = codeMissing ? ` The page also asks for a one-time code, and the saved login has no 2FA key: if it still needs one after the form is sent, ${this.codeHelp[0]!.toLowerCase()}${this.codeHelp.slice(1)}` : "";
      if (!this.submit) return this.leave(`Submit the form now (its sign-in button, or Enter).${codeNote}`);
      if (fields.human) return this.leave(`It was not submitted: the page shows a human check (CAPTCHA). Call request_sign_in so the person completes it and presses the sign-in button.${codeNote}`);
      let sent: Submitted;
      try {
        sent = await this.submitStep(step, typed.last, fields.alert, typed.last === "username" && !fields.password);
      } catch (error) {
        if (error instanceof LoginTurnEnded) throw error;
        return this.failed(`Filled ${this.filledWords()} for ${this.who()} on ${this.host}, but the browser did not take the Enter key or the click to submit it.`);
      }
      if (sent.kind === "no-control") return this.leave(this.frame
        ? `OpenMausBot could not submit this form. Press the page's own sign-in button now.${codeNote}`
        : `It was not submitted: Enter did nothing and the page has no sign-in button to press. Press the page's own sign-in button now.${codeNote}`);
      if (sent.kind === "reset") return this.failed(`The page replaced or reset a login field before submission on ${this.host}. Check the sign-in page before trying again.`);
      if (sent.kind === "unconfirmed") return this.failed(this.unconfirmedSubmission());
      if (sent.human) return this.failed(`A human check (CAPTCHA) appeared on ${this.host} after the login for ${this.who()} was submitted. Call request_sign_in so the person finishes signing in.`);
      if (!sent.changed) {
        if (this.frame && !sent.alert) return this.failed(this.unconfirmedSubmission());
        const said = sent.alert ? ` It said: “${sent.alert}”.` : " The page did not change.";
        return this.failed(`The site did not accept the login for ${this.who()} on ${this.host}.${said} Check the saved login in Settings → Vault, or call request_sign_in.`);
      }
      if (step + 1 >= MAX_STEPS) return this.finish(true, this.signedIn(sent.href, sent.title));
      const waitMs = !this.done.has("password") && !(this.addressOnly && this.done.has("code")) ? NEXT_STEP_WAIT_MS : this.secretsHaveTotp() && !this.done.has("code") ? 5_000 : 1_500;
      fields = await this.find(++step, waitMs);
      retriedFields = false;
      if (fields && this.stillHere(fields.href) && !fields.password && fields.code === 0 && !fields.human && this.done.has("password") && (!this.usedFrame || !fields.username)) {
        if (this.usedFrame && fields.href !== sent.href) return this.finish(true, this.signedIn(fields.href, ""));
        return this.finish(true, this.signedIn(sent.href, sent.title));
      }
    }
  }

  private secretsHaveTotp(): boolean {
    return Boolean(this.secrets?.totp);
  }

  private unconfirmedSubmission(): string {
    return `Tried submitting ${this.filledWords()} for ${this.who()} on ${this.host}, but the browser did not show a next sign-in step. Check the page before trying again.`;
  }

  private signedIn(href: string, title: string): string {
    const named = title ? ` (“${title.slice(0, 120)}”)` : "";
    return `Filled ${this.filledWords()} for ${this.who()} on ${this.host} and submitted it; the page is now ${pageAddress(href)}${named}. Check you are signed in.`;
  }

  /** The filled values stay for the bot or the person to submit, and are cleared if they are still there when the hold ends. */
  private leave(next: string): FillLoginOutcome {
    const held = this.secretHold(true);
    const kept = held ? ` The password is cleared from the page in ${SECRET_HOLD_MS / 1000} seconds.` : "";
    return this.outcome(true, `Filled ${this.filledWords()} for ${this.who()} on ${this.host}. ${next}${kept} You never see the password; do not read it back from the page.`, held);
  }

  private secretHold(expire = false): SecretHold | undefined {
    if (!this.secretUrl && !this.embeddedSecrets.size) return undefined;
    const embedded = this.embeddedSecrets.size > 0;
    return {
      url: this.secretUrl ?? this.topUrl,
      ms: SECRET_HOLD_MS,
      ...(embedded ? { wholeTab: true } : {}),
      ...(expire || embedded || this.clearPending ? { clear: async () => {
        try {
          if (!await this.clear()) throw new Error("Could not clear the embedded login.");
        } finally { await this.deps.closeFrames?.(); }
      } } : {}),
    };
  }

  private async type(key: string, text: string, keep?: string): Promise<"typed" | "kept" | "missed" | "moved"> {
    this.checkActive();
    if (this.frame) {
      if (!key.endsWith(":username")) this.embeddedSecrets.add(this.frame);
      const result = await this.page(WRITE_FRAME_FIELD, key, text, keep ?? null);
      this.checkActive();
      return result === null ? "moved" : result.same === true ? "kept" : result.written === true ? "typed" : "missed";
    }
    const focus = await this.page(FOCUS_FIELD, this.nonce, key, "type", keep ?? null);
    this.checkActive();
    if (!focus || typeof focus.href !== "string" || !this.stillHere(focus.href)) return "moved";
    if (focus.same === true) return "kept";
    if (focus.focused !== true) return "missed";
    if (!key.endsWith(":username")) this.secretUrl = focus.href;
    await this.deps.insertText(text);
    this.checkActive();
    return "typed";
  }

  private async fillStep(step: number, fields: Found): Promise<StepFill> {
    this.checkActive();
    const key = `${this.nonce}:${step}:`;
    const typed: Array<[FilledField, string]> = [];
    let moved = false;
    const typeCode = async (code: string) => {
      this.deps.remember(code, "code", this.login.bots);
      const boxes = fields.code === 1 ? 1 : Math.min(fields.code, code.length);
      let last = "";
      for (let index = 0; index < boxes && !moved; index++) if (await fill(`code${index}`, boxes === 1 ? code : code[index]!)) last = `code${index}`;
      if (last) typed.push(["code", last]);
    };
    const fill = async (name: string, text: string, keep?: string) => {
      if (moved) return false;
      const result = await this.type(key + name, text, keep);
      if (result === "moved") moved = true;
      return result === "typed" || result === "kept";
    };
    if (fields.username && this.login.username && await fill("username", this.login.username, this.login.username)) typed.push(["username", "username"]);
    if (!moved && (fields.password || fields.code > 0)) {
      this.secrets ??= await this.login.secrets();
      this.checkActive();
      this.deps.remember(this.secrets.password, "password", this.login.bots);
      if (this.secrets.totp) this.deps.remember(this.secrets.totp.secret, "password", this.login.bots);
    }
    if (!moved && fields.password && this.secrets && await fill("password", this.secrets.password)) typed.push(["password", "password"]);
    if (!moved && fields.code > 0 && this.secrets?.totp) {
      const totp = this.secrets.totp;
      const left = totp.period * 1000 - (this.now() % (totp.period * 1000));
      if (left < 3_000) await this.sleep(left + 250);
      const code = totpCode(totp, this.now());
      await typeCode(code);
    }
    let emailed: Extract<EmailCodeAnswer, { kind: "code" }> | undefined;
    if (!moved && fields.code > 0 && this.secrets && !this.secrets.totp && !fields.password && (!fields.username || this.done.has("username"))) {
      const answer = await this.emailedCode(fields);
      if (answer?.kind === "code") {
        emailed = answer;
        await typeCode(answer.code);
      }
    }
    const checked = await this.page(CHECK_FIELDS, key);
    const held = checked ? typed.filter(([field]) => checked[field === "code" ? "code0" : field] === true) : [];
    if (moved) return { kind: "moved" };
    const missingUsername = fields.username && this.login.username && !this.done.has("username") && !held.some(([field]) => field === "username");
    if (missingUsername || (fields.password && !held.some(([field]) => field === "password"))) return { kind: "incomplete" };
    if (!held.length) return { kind: "none" };
    for (const [field] of held) this.done.add(field);
    if (emailed && held.some(([field]) => field === "code")) {
      emailed.typed();
      this.fromMailbox = true;
    }
    return { kind: "typed", last: held.at(-1)![1] };
  }

  /** The waited time is added to the run's own budget, which is for the page's answers. */
  private async emailedCode(fields: Found): Promise<EmailCodeAnswer | null> {
    const site = siteOf(fields.href);
    if (!this.deps.emailCode || site === null) return null;
    const waitStarted = this.now();
    const answer = await this.deps.emailCode({ site, boxes: fields.code, askedAt: this.submittedAt, via: fields.via, now: this.now, sleep: this.sleep });
    this.checkActive();
    this.deadline += this.now() - waitStarted;
    if (answer.kind === "miss") this.codeHelp = `${CODE_MISS[answer.why]} ${CODE_FROM_INBOX}`;
    if (answer.kind === "no-mailbox") {
      this.wantsMailbox = true;
      this.codeHelp = "No email account is connected for OpenMausBot to read it.";
    }
    return answer;
  }

  private async submitControl(key: string, last: string): Promise<Record<string, unknown> | null> {
    const until = Math.min(this.deadline, this.now() + CONTROL_READY_WAIT_MS);
    for (;;) {
      this.checkActive();
      const control = await this.page(MARK_SUBMIT, key, last);
      if (control?.pending !== true || this.now() >= until) return control;
      await this.sleep(POLL_MS);
    }
  }

  /** Enter in the step's last field; when that sends nothing within two seconds, the form's sign-in button. */
  private async submitStep(step: number, last: string, alertBefore: string, expectPassword: boolean): Promise<Submitted> {
    this.checkActive();
    const key = `${this.nonce}:${step}:`;
    const frame = this.frame;
    const focus = await this.page(FOCUS_FIELD, this.nonce, key + last, "submit", null);
    this.checkActive();
    const before = typeof focus?.href === "string" ? focus.href : "";
    const busyBefore = focus?.busy === true;
    const sending = (state: PageState) => state.submitted || (state.busy && !busyBefore);
    const fresh = (alert: string) => Boolean(alert) && alert !== alertBefore;
    const moved = (state: PageState) => state.passwordReady || !sameDocumentUrl(state.href, before) || (!state.present && !state.busy) || (!frame && state.leaving);
    const settled = (state: PageState | "silent" | "replaced") => typeof state === "string" || moved(state) || state.human || fresh(state.alert);
    // A page that stops answering is loading its next document.
    const watch = async (ms: number, untilSent: boolean): Promise<PageState | "silent" | "replaced"> => {
      const until = Math.min(this.deadline, this.now() + ms);
      for (;;) {
        await this.sleep(POLL_MS);
        this.checkActive();
        const state = pageState(await this.page(PAGE_STATE, this.nonce, key, expectPassword));
        this.checkActive();
        if (!state && frame && await frame.gone(this.topOrigin).catch(() => false)) return "replaced";
        if (state && (settled(state) || (untilSent && sending(state)))) return state;
        if (this.now() >= until) return state ?? "silent";
      }
    };
    let state: PageState | "silent" | "replaced";
    if (frame) {
      const control = await this.submitControl(key, last);
      this.checkActive();
      if (!control || control.stale === true) return { kind: "reset" };
      this.submittedAt = this.now();
      if (control.found === true) await frame.click(`[${MARK}="${key}submit"]`, this.topOrigin);
      else if (control.pending !== true && focus?.focused === true) await this.deps.press("Enter");
      else return { kind: "no-control" };
      state = await watch(OUTCOME_WAIT_MS, false);
    } else {
      this.submittedAt = this.now();
      await this.deps.press("Enter");
      state = await watch(ENTER_WAIT_MS, true);
      if (typeof state !== "string" && !settled(state) && !sending(state)) {
        const control = await this.submitControl(key, last);
        this.checkActive();
        if (control?.stale === true) return { kind: "unconfirmed" };
        if (control?.found !== true) return { kind: "no-control" };
        await this.deps.click(`[${MARK}="${key}submit"]`);
      }
      if (!settled(state)) state = await watch(OUTCOME_WAIT_MS, false);
    }
    if (state === "replaced") return { kind: "done", changed: true, href: "", title: "", alert: "", human: false };
    if (state === "silent" && frame) return { kind: "unconfirmed" };
    if (state === "silent") return { kind: "done", changed: true, href: before, title: "", alert: "", human: false };
    return { kind: "done", changed: moved(state), href: state.href, title: state.title, alert: fresh(state.alert) ? state.alert : "", human: !moved(state) && state.human };
  }
}
