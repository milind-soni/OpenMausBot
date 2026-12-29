// Where a person enters the one-time code that signs an engine's CLI in on
// the machine running OpenMausBot (`codex login --device-auth`, `grok login
// --device-auth`, `kimi login`, `mcode login`, `copilot login`),
// or, for a sign-in that shows no code, the one link that finishes it (Grok
// Build's SDK login) or whose page ends on something to paste back into the app
// (`devin auth login`). The server reads the page and
// the code from the CLI's output with these rules, and the app checks them again
// before it shows a link. Neither ever turns arbitrary output into a link, or lets
// a token ride along in one.

export type DeviceSignInProvider = "codex" | "grok" | "kimi" | "minimax" | "copilot" | "grokBuild" | "devin";

const CODEX_PAGE = "https://auth.openai.com/codex/device";

/** An https page on one of the provider's hosts, with no login, port or fragment. */
function providerPage(value: string, hosts: RegExp): URL | null {
  if (!/^https:\/\/[^\s#]+$/.test(value)) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  return url.username || url.password || url.port || !hosts.test(url.hostname) ? null : url;
}

/** The SDK's browser sign-in page ("Open a browser and navigate to this link: https://cursor.com/loginDeepControl?…").
 * Its query names the sign-in request (a PKCE challenge and a request id) the login then collects, never a token;
 * only those and Cursor's own flags may ride in it. */
function cursorLoginPage(value: string): string | null {
  const url = providerPage(value, /^(www\.)?cursor\.com$/);
  if (!url || url.pathname !== "/loginDeepControl") return null;
  const keys = [...url.searchParams.keys()];
  const known = keys.every((key) => ["challenge", "uuid", "mode", "redirectTarget", "supportsSelectedTeamLogin"].includes(key));
  const request = /^[\w-]{16,128}$/.test(url.searchParams.get("challenge") ?? "") && /^[\w-]{8,64}$/.test(url.searchParams.get("uuid") ?? "");
  return known && request && new Set(keys).size === keys.length ? url.href : null;
}

const RULES: Record<DeviceSignInProvider, {
  page(value: string): string | null;
  /** null: the link alone finishes the sign-in, and no code is shown. */
  code: RegExp | null;
  /** The words a CLI prints before the page or the code on the same line. */
  label?: RegExp;
  /** One line that holds the page as its first group, and the code as its second where there is one. */
  line?: RegExp;
  /** The page ends on something the person pastes back into the app. */
  pastedBack?: true;
}> = {
  codex: {
    page: (value) => (/^https:\/\/auth\.openai\.com\/codex\/device\/?$/.test(value) ? CODEX_PAGE : null),
    code: /^[A-Z0-9]{4,8}-[A-Z0-9]{4,8}$/,
  },
  grok: {
    // xAI's own sign-in hosts. The page may carry the code itself (the
    // provider's "complete" link); nothing else may ride in its query.
    page: (value) => {
      const url = providerPage(value, /(^|\.)(x\.ai|grok\.com)$/);
      return url && [...url.searchParams.keys()].every((key) => key === "user_code") ? url.href : null;
    },
    code: /^[A-Z0-9]{4,12}(?:-[A-Z0-9]{2,12}){0,3}$/,
  },
  kimi: {
    // Moonshot's hosts for both Kimi Code regions (kimi.com, kimi.ai). Its
    // OAuth server writes the "complete" link, so only the code is kept of
    // its query. kimi-code 2.4.1 prints "…device login: <page>" and "…enter
    // code: <code>".
    page: (value) => {
      const url = providerPage(value, /(^|\.)kimi\.(com|ai)$/);
      if (!url) return null;
      const code = url.searchParams.get("user_code");
      url.search = "";
      if (code !== null) url.searchParams.set("user_code", code);
      return url.href;
    },
    code: /^[A-Z0-9]{4,12}(?:-[A-Z0-9]{2,12}){0,3}$/,
    label: /^[^:]*\b(?:login|code):\s+/i,
  },
  minimax: {
    // MiniMax's account hosts for both regions (minimax.io, minimax.cn, minimaxi.com). @minimax-ai/code 0.8.8 prints
    // "Open: <page>" and "Code: <code>"; the page is MiniMax's complete link plus the CLI's own tracking values, so
    // only a user_code is kept of its query, as for Kimi.
    page: (value) => {
      const url = providerPage(value, /(^|\.)(minimax\.(io|cn)|minimaxi\.com)$/);
      if (!url) return null;
      const code = url.searchParams.get("user_code");
      url.search = "";
      if (code !== null) url.searchParams.set("user_code", code);
      return url.href;
    },
    code: /^[A-Za-z0-9]{4,12}(?:-[A-Za-z0-9]{2,12}){0,3}$/,
    label: /^(?:open|code):\s+/i,
  },
  copilot: {
    // github.com, or a GitHub Enterprise Cloud address with its own sign-in (<name>.ghe.com, picked with GH_HOST). The
    // engine process prints both in the words of `copilot login` (server/drivers/copilot/bridge.ts).
    page: (value) => {
      const url = providerPage(value, /^(github\.com|[a-z0-9-]+\.ghe\.com)$/);
      return url && url.pathname === "/login/device" && !url.search ? url.href : null;
    },
    code: /^[A-Z0-9]{4}-[A-Z0-9]{4}$/,
    line: /^To authenticate, visit (\S+) and enter code (\S+)$/,
  },
  // `@cursor/sdk` 1.5.3's login, as Grok Build's engine prints it.
  grokBuild: { page: cursorLoginPage, code: null, label: /^[^:]*\blink:\s+/i },
  devin: {
    // Devin CLI 3000.18.13 prints "Visit <page> to sign in, then copy the code and paste it below.", on app.devin.ai, or on
    // windsurf.com while it cannot read its own settings from the network. The PKCE challenge marks the page as a sign-in.
    page: (value) => {
      const url = providerPage(value, /(^|\.)(devin\.ai|windsurf\.com)$/);
      return url?.searchParams.has("code_challenge") ? url.href : null;
    },
    code: null,
    line: /^Visit (\S+) to sign in\b/,
    pastedBack: true,
  },
};

/** Whether this provider's CLI prints a code to enter, or only a link that finishes the sign-in. */
export function deviceSignInHasCode(provider: DeviceSignInProvider): boolean {
  return RULES[provider].code !== null;
}

/** Whether the sign-in ends on something the person pastes back into the app. */
export function deviceSignInPastedBack(provider: DeviceSignInProvider): boolean {
  return RULES[provider].pastedBack === true;
}

/** The provider's own page for entering `userCode`, or null for anything
 * else. A code carried in the page's link must be that same code. */
export function deviceSignInLink(provider: DeviceSignInProvider, value: string | null | undefined, userCode?: string): string | null {
  const page = value ? RULES[provider].page(value) : null;
  if (!page) return null;
  if (!deviceSignInHasCode(provider)) return userCode === undefined ? page : null;
  return [...new URL(page).searchParams.values()].every((carried) => carried === userCode) ? page : null;
}

/** A one-time code as this provider formats it. */
export function isDeviceSignInCode(provider: DeviceSignInProvider, value: string | null | undefined): value is string {
  const code = RULES[provider].code;
  return typeof value === "string" && code !== null && code.test(value);
}

/** The newest page and code from a CLI's output, once both lines have
 * arrived whole: output arrives in chunks that may stop halfway through a
 * code, so the last, unfinished line is never read. A CLI can print a new
 * pair when its code expires (kimi-code 2.4.1 does). `text` is already free
 * of terminal styling. */
export function deviceSignInPrompt(provider: DeviceSignInProvider, text: string): { authorizationUrl: string; userCode?: string } | null {
  const { page, label, line: both } = RULES[provider];
  const lines = text.split(/\r?\n/).slice(0, -1).map((line) => (label ? line.trim().replace(label, "") : line.trim()));
  let prompt: { authorizationUrl: string; userCode?: string } | null = null;
  for (const [at, line] of lines.entries()) {
    if (both) {
      const [, address, userCode] = both.exec(line) ?? [];
      const authorizationUrl = deviceSignInLink(provider, address, userCode);
      if (!authorizationUrl) continue;
      if (!deviceSignInHasCode(provider)) prompt = { authorizationUrl };
      else if (isDeviceSignInCode(provider, userCode)) prompt = { authorizationUrl, userCode };
      continue;
    }
    if (page(line) === null) continue;
    if (!deviceSignInHasCode(provider)) {
      prompt = { authorizationUrl: page(line)! };
      continue;
    }
    const userCode = lines.slice(at + 1).map((next) => next.replace(/^code:\s*/i, "")).find((next) => isDeviceSignInCode(provider, next));
    const authorizationUrl = userCode ? deviceSignInLink(provider, line, userCode) : null;
    if (authorizationUrl && userCode) prompt = { authorizationUrl, userCode };
  }
  return prompt;
}
