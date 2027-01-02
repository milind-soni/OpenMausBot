import { afterEach, describe, expect, it } from "vitest";

import { loginMatchesHost, loginPlace, type LoginPlace } from "../shared/logins.ts";
import { fillLogin, SECRET_HOLD_MS, type FillCandidate, type FillLoginDeps } from "./login-fill.ts";
import { FakeLoginPage, LOGIN_FORM, openShadowRoot } from "./testing/fake-login-page.ts";
import { parseTotpKey, totpCode, type TotpKey } from "./totp.ts";

// Obvious fakes only.
const PASSWORD = "fake-S3cret!pass";
const KEY = parseTotpKey("JBSWY3DPEHPK3PXP")!;
const SECOND_KEY = parseTotpKey("GEZDGNBVGY3TQOJQ")!;
const NOW = 1_700_000_010_000; // 10 s into a 30 s step
const DASHBOARD = { url: "https://example.com/dashboard?session=abc", html: "<title>Dashboard</title><h1>Welcome back</h1>" };

let page: FakeLoginPage | null = null;
const embeddedPages: FakeLoginPage[] = [];
afterEach(() => {
  page?.close();
  page = null;
  for (const frame of embeddedPages.splice(0)) frame.close();
});

type Login = Partial<LoginPlace> & { id?: string; host?: string; username: string; password?: string; totp?: TotpKey | null };
function setup(url: string, html: string, saved: Login[], options: { submit?: boolean; frames?: FillLoginDeps["frames"]; afterSleep?: (now: number) => void; document?: () => string | null } = {}) {
  page = new FakeLoginPage(url, html);
  const remembered: Array<[string, string]> = [];
  const logins = saved.map((login, index): FillCandidate => ({
    ...loginPlace(login.host ?? login.site!, login.hosts ?? [], login.exactHost ?? false),
    ...(login.site ? { site: login.site } : {}),
    id: login.id ?? `login-${index}`, username: login.username, source: "settings",
    secrets: async () => ({ password: login.password ?? PASSWORD, totp: login.totp ?? null }),
  }));
  let clock = NOW;
  const deps: FillLoginDeps = {
    engine: (args) => page!.engine(args),
    frames: options.frames,
    insertText: (text) => page!.insertText(text),
    press: (key) => page!.press(key),
    click: (selector) => page!.click(selector),
    remember: (value, kind) => { remembered.push([kind, value]); },
    now: () => clock,
    sleep: async (ms) => { clock += ms; options.afterSleep?.(clock); },
    ...(options.document ? { document: options.document } : {}),
  };
  const fill = (username?: string) => fillLogin({
    username, submit: options.submit,
    candidates: async (host) => logins.filter((login) => loginMatchesHost(login, host)),
    available: async () => logins.map(({ site, hosts, exactHost, username: name }) => ({ site, hosts, exactHost, username: name })),
  }, deps);
  return { page, fill, remembered };
}

function embedded(url: string, { declaredUrl = url, origin = new URL(url).origin, parentId = null, id = "login" }: {
  declaredUrl?: string; origin?: string; parentId?: string | null; id?: string;
} = {}) {
  const page = new FakeLoginPage(url, LOGIN_FORM);
  embeddedPages.push(page);
  const window = page.window;
  Object.defineProperty(window, "origin", { value: origin });
  return { page, frame: {
    id, parentId, url: declaredUrl,
    evaluate: async (script: string) => page.window === window ? window.eval(script) as unknown : null,
    gone: async () => page.window !== window,
    click: async (selector: string) => page.click(selector),
  } };
}

function expectNoSecret(outcome: unknown, current: FakeLoginPage, secrets: string[]) {
  const said = JSON.stringify(outcome);
  const commands = JSON.stringify(current.engineCalls);
  for (const secret of secrets) {
    expect(said).not.toContain(secret);
    expect(commands).not.toContain(secret);
  }
}

describe("fill_login fills and submits in one call", () => {
  it("types the username and password as real input, presses Enter, and says where the page went, never a value", async () => {
    const { page, fill, remembered } = setup("https://accounts.example.com/login", LOGIN_FORM, [{ site: "example.com", hosts: ["example.com"], username: "alice@example.com" }]);
    page.answer = () => ({ navigate: DASHBOARD });
    const outcome = await fill();
    expect(outcome).toMatchObject({ ok: true, host: "accounts.example.com", filled: ["username", "password"] });
    expect(outcome.text).toBe("Filled the username and the password for alice@example.com on accounts.example.com and submitted it; the page is now https://example.com/dashboard (“Dashboard”). Check you are signed in.");
    expect(page.typed).toEqual(["alice@example.com", PASSWORD]);
    expect(page.pressed).toEqual(["Enter"]);
    expect(page.sent).toEqual([{ email: "alice@example.com", password: PASSWORD, csrf: "token-not-a-secret" }]);
    expect(page.clicked).toEqual([]);
    expect(remembered).toContainEqual(["password", PASSWORD]);
    expect(outcome.held).toEqual({ url: "https://accounts.example.com/login", ms: SECRET_HOLD_MS });
    expectNoSecret(outcome, page, [PASSWORD]);
  });

  it("ties the hold to the document the password was typed into when the engine names it", async () => {
    let documentId = "L1";
    const { page, fill } = setup("https://accounts.example.com/login", LOGIN_FORM, [{ site: "example.com", hosts: ["example.com"], username: "alice@example.com" }], { document: () => documentId });
    // The password is typed in L1; submitting it loads the next document (L2).
    page.answer = () => { documentId = "L2"; return { navigate: DASHBOARD }; };
    const outcome = await fill();
    expect(outcome.held).toMatchObject({ url: "https://accounts.example.com/login", ms: SECRET_HOLD_MS, document: "L1" });
  });

  it("presses the form's sign-in button when Enter sends nothing", async () => {
    const { page, fill } = setup("https://example.com/login",
      `<div><input name="email" type="email" autocomplete="username"><input name="password" type="password"><button type="button" id="go">Log in</button></div>`,
      [{ host: "example.com", username: "alice" }]);
    page.window.document.querySelector("#go")!.addEventListener("click", () => page.navigate(DASHBOARD.url, DASHBOARD.html));
    const outcome = await fill();
    expect(outcome).toMatchObject({ ok: true, filled: ["username", "password"] });
    expect(page.pressed).toEqual(["Enter"]);
    expect(page.clicked).toHaveLength(1);
    expect(page.clicked[0]).toMatch(/^\[data-omb-login="[0-9a-f]{24}:0:submit"\]$/u);
    expect(outcome.text).toContain("the page is now https://example.com/dashboard");
  });

  it("waits for a page that sends the login by its own script, instead of pressing its button as well", async () => {
    const { page, fill } = setup("https://example.com/login",
      `<div><input name="email" type="email" autocomplete="username"><input name="password" type="password"><button type="button" id="go">Log in</button></div>`,
      [{ host: "example.com", username: "alice@example.com" }]);
    let polls = 0;
    page.onKey = (key) => { if (key === "Enter") page.window.document.body.setAttribute("aria-busy", "true"); };
    const engine = page.engine.bind(page);
    page.engine = async (args) => {
      if (args[0] === "eval" && args[1]!.includes("present:") && page.window.document.body.getAttribute("aria-busy") === "true" && ++polls === 12) page.navigate(DASHBOARD.url, DASHBOARD.html);
      return engine(args);
    };
    const outcome = await fill();
    expect(outcome).toMatchObject({ ok: true, filled: ["username", "password"] });
    expect(page.clicked).toEqual([]);
    expect(polls).toBe(12);
    expect(outcome.text).toContain("the page is now https://example.com/dashboard");
  });

  it("goes through a two-step login in one call: the username, Next, then the password", async () => {
    const { page, fill } = setup("https://login.example.com/", `<form><input name="identifier" type="email" autocomplete="username"><button>Next</button></form>`,
      [{ host: "login.example.com", username: "alice@example.com" }]);
    page.answer = (fields) => fields.identifier
      ? { navigate: { url: "https://login.example.com/challenge", html: `<form><input name="Passwd" type="password"><button>Next</button></form>` } }
      : { navigate: DASHBOARD };
    const outcome = await fill();
    expect(outcome).toMatchObject({ ok: true, filled: ["username", "password"] });
    expect(page.sent).toEqual([{ identifier: "alice@example.com" }, { Passwd: PASSWORD }]);
    expect(page.pressed).toEqual(["Enter", "Enter"]);
    expect(page.window.location.href).toBe(DASHBOARD.url);
    expect(outcome.text).toContain("and submitted it; the page is now https://example.com/dashboard");
  });

  it("fills the one-time code made at fill time from the saved 2FA key on the step after the password", async () => {
    const { page, fill, remembered } = setup("https://example.com/login", LOGIN_FORM, [{ host: "example.com", username: "alice@example.com", totp: KEY }]);
    let code = "";
    page.answer = (fields) => {
      if (fields.password) return { navigate: { url: "https://example.com/2fa", html: `<form><input name="otp" autocomplete="one-time-code" inputmode="numeric"><button>Verify</button></form>` } };
      code = fields.otp ?? "";
      return { navigate: DASHBOARD };
    };
    const outcome = await fill();
    expect(outcome).toMatchObject({ ok: true, filled: ["username", "password", "code"] });
    expect(page.sent).toHaveLength(2);
    expect(code).toMatch(/^\d{6}$/u);
    expect(remembered).toContainEqual(["code", code]);
    expectNoSecret(outcome, page, [PASSWORD, code, KEY.secret]);
  });
});

describe("a login fills on its own site, and nowhere else", () => {
  it("fills the authorized iframe and holds the embedding tab until the password is cleared", async () => {
    const child = embedded("https://accounts.example.com/login");
    const { page, fill } = setup("https://app.example.com/login", "<h1>Sign in</h1>",
      [{ host: "example.com", username: "alice@example.com" }], { submit: false, frames: async () => [child.frame] });
    const result = await fill();
    expect(result).toMatchObject({ ok: true, filled: ["username", "password"], held: { url: "https://app.example.com/login", wholeTab: true, ms: SECRET_HOLD_MS } });
    expect(child.page.state).toMatchObject({ email: "alice@example.com", password: PASSWORD });
    expect(page.typed).toEqual([]);
    expectNoSecret(result, page, [PASSWORD]);
    await result.held?.clear?.();
    expect(child.page.field("#password").value).toBe("");
  });

  it("waits for a displayed iframe's login fields to load", async () => {
    const child = embedded("https://accounts.example.com/login");
    let ready = false;
    const { fill } = setup("https://app.example.com/login", `<iframe title="Sign in"></iframe>`,
      [{ host: "example.com", username: "alice@example.com" }], {
        submit: false,
        frames: async () => ready ? [child.frame] : [],
        afterSleep(now) { ready = now >= NOW + 5_000; },
      });

    const result = await fill();

    expect(result).toMatchObject({ ok: true, filled: ["username", "password"] });
    expect(child.page.state).toMatchObject({ email: "alice@example.com", password: PASSWORD });
  });

  it("waits for the next iframe step when the live region announces loading", async () => {
    const child = embedded("https://accounts.example.com/login");
    const doc = child.page.window.document;
    doc.body.innerHTML = `<main><input name="account" autocomplete="username"><button>Continue</button><div aria-live="polite"></div></main>`;
    doc.querySelector("button")!.addEventListener("click", () => {
      doc.querySelector("[aria-live]")!.textContent = "Loading...";
    });
    const { page, fill } = setup("https://app.example.com/login", "<h1>Sign in</h1>",
      [{ host: "example.com", username: "alice@example.com" }], {
        frames: async () => [child.frame],
        afterSleep(now) {
          if (now < NOW + 500 || !doc.querySelector("[aria-live]")?.textContent) return;
          doc.body.innerHTML = `<main><input name="password" type="password"><button>Sign in</button></main>`;
          doc.querySelector("button")!.addEventListener("click", () => {
            doc.body.innerHTML = "<h1>Signed in</h1>";
          });
        },
      });

    const result = await fill();

    expect(result).toMatchObject({ ok: true, filled: ["username", "password"] });
    expect(child.page.state).toEqual({ account: "alice@example.com", password: PASSWORD });
    expect(doc.querySelector("h1")?.textContent).toBe("Signed in");
    expect(page.typed).toEqual([]);
    expect(child.page.clicked).toHaveLength(2);
    expectNoSecret(result, page, [PASSWORD]);
  });

  it.each([true, false])("rechecks the origin of a replacement iframe (allowed: %s)", async (allowed) => {
    const first = embedded("https://accounts.example.com/username", { id: "first" });
    const second = embedded(allowed ? "https://accounts.example.com/password" : "https://unrelated.test/password", { id: "next" });
    const doc = first.page.window.document;
    doc.body.innerHTML = `<input autocomplete="username"><button>Continue</button>`;
    let replaced = false;
    first.frame.gone = async () => replaced;
    const evaluate = first.frame.evaluate;
    first.frame.evaluate = async (script) => replaced ? null : evaluate(script);
    doc.querySelector("button")!.addEventListener("click", () => { replaced = true; });
    const next = second.page.window.document;
    next.querySelector("form")!.addEventListener("submit", (event) => {
      event.preventDefault();
      next.body.innerHTML = "<h1>Signed in</h1>";
    });
    const { page, fill } = setup("https://app.example.com/login", "<h1>Sign in</h1>",
      [{ host: "example.com", username: "alice@example.com" }], {
        frames: async () => replaced ? [second.frame] : [first.frame],
      });

    const result = await fill();

    expect(result.ok).toBe(allowed);
    expect(result.filled).toEqual(allowed ? ["username", "password"] : ["username"]);
    expect(first.page.clicked).toHaveLength(1);
    expect(second.page.clicked).toHaveLength(allowed ? 1 : 0);
    expect(second.page.state.password).toBe(allowed ? PASSWORD : undefined);
    if (!allowed) expect(result.text).toContain("did not show a next sign-in step");
    expectNoSecret(result, page, [PASSWORD]);
  });

  it("uses one outcome wait and reports an unchanged embedded submission as unconfirmed", async () => {
    const child = embedded("https://accounts.example.com/login");
    let end = NOW;
    const { fill } = setup("https://app.example.com/login", "<h1>Sign in</h1>",
      [{ host: "example.com", username: "alice@example.com" }], {
        frames: async () => [child.frame],
        afterSleep: (time) => { end = time; },
      });

    const result = await fill();

    expect(end - NOW).toBe(8_000);
    expect(child.page.clicked).toHaveLength(1);
    expect(result).toMatchObject({ ok: false, filled: ["username", "password"] });
    expect(result.text).toContain("did not show a next sign-in step");
    expect(child.page.field("#password").value).toBe("");
  });

  it("finds a password input replaced during account entry and submits only the completed form", async () => {
    const child = embedded("https://accounts.example.com/login");
    const doc = child.page.window.document;
    doc.querySelector("#email")!.addEventListener("input", () => {
      doc.querySelector("#password")!.outerHTML = '<input id="password" name="password" type="password" autocomplete="current-password">';
    }, { once: true });
    const submissions: string[] = [];
    doc.querySelector("form")!.addEventListener("submit", (event) => {
      event.preventDefault();
      submissions.push(child.page.field("#password").value);
      if (submissions[0] === PASSWORD) doc.body.innerHTML = "<h1>Signed in</h1>";
    });
    const { fill } = setup("https://app.example.com/login", "<h1>Sign in</h1>",
      [{ host: "example.com", username: "alice@example.com" }], { frames: async () => [child.frame] });

    expect(await fill()).toMatchObject({ ok: true, filled: ["username", "password"] });
    expect(submissions).toEqual([PASSWORD]);
  });

  it.each(["ready", "disabled", "reset"] as const)("handles an embedded submit control that starts disabled (%s)", async (outcome) => {
    const child = embedded("https://accounts.example.com/login");
    const doc = child.page.window.document;
    const button = doc.querySelector("button")!;
    button.disabled = true;
    let submissions = 0;
    doc.querySelector("form")!.addEventListener("submit", (event) => {
      event.preventDefault();
      submissions++;
      doc.body.innerHTML = "<h1>Signed in</h1>";
    });
    const { page, fill } = setup("https://app.example.com/login", "<h1>Sign in</h1>",
      [{ host: "example.com", username: "alice@example.com" }], {
        frames: async () => [child.frame],
        afterSleep(now) {
          if (outcome === "disabled" || now < NOW + 500) return;
          if (outcome === "reset") child.page.field("#password").value = "";
          button.disabled = false;
        },
      });

    const result = await fill();
    expect(submissions).toBe(outcome === "ready" ? 1 : 0);
    expect(page.pressed).toEqual([]);
    if (outcome === "disabled") expect(result.text).toContain("could not submit this form");
    if (outcome === "reset") expect(result.text).toContain("reset a login field before submission");
  });

  it("does not claim progress if an iframe switches back to asking for a username", async () => {
    const child = embedded("https://accounts.example.com/login");
    const doc = child.page.window.document;
    doc.querySelector("form")!.addEventListener("submit", (event) => {
      event.preventDefault();
      doc.body.innerHTML = `<input autocomplete="username"><button>Continue</button>`;
    });
    const { fill } = setup("https://app.example.com/login", "<h1>Sign in</h1>",
      [{ host: "example.com", username: "alice@example.com" }], {
        frames: async () => [child.frame],
      });

    const result = await fill();

    expect(child.page.clicked).toHaveLength(1);
    expect(result).toMatchObject({ ok: false, filled: ["username", "password"] });
    expect(result.text).toContain("did not show a next sign-in step");
  });

  it("keeps the fields marked if the embedded password could not be cleared", async () => {
    const child = embedded("https://accounts.example.com/login");
    const evaluate = child.frame.evaluate;
    let failClear = true;
    child.frame.evaluate = async (script) => {
      if (failClear && script.includes("let cleared = 0")) throw new Error("Frame did not answer");
      return evaluate(script);
    };
    const { fill } = setup("https://app.example.com/login", "<h1>Sign in</h1>",
      [{ host: "example.com", username: "alice@example.com" }], { submit: false, frames: async () => [child.frame] });
    const result = await fill();

    await expect(result.held?.clear?.()).rejects.toThrow("Could not clear the embedded login");
    expect(child.page.field("#password").value).toBe(PASSWORD);
    failClear = false;
    await result.held?.clear?.();
    expect(child.page.field("#password").value).toBe("");
  });

  it.each([
    ["an unrelated host", "https://other.test/login", "https://other.test/login", "https://other.test"],
    ["a document that moved", "https://other.test/login", "https://accounts.example.com/login", "https://other.test"],
    ["an opaque origin", "https://accounts.example.com/login", "https://accounts.example.com/login", "null"],
  ])("does not fill an iframe with %s", async (_description, url, declaredUrl, origin) => {
    const child = embedded(url, { declaredUrl, origin });
    const { fill, remembered } = setup("https://app.example.com/login", "<h1>Sign in</h1>",
      [{ host: "example.com", username: "alice@example.com" }], { frames: async () => [child.frame] });
    expect(await fill()).toMatchObject({ ok: false, filled: [] });
    expect(remembered).toEqual([]);
    expect(child.page.field("#password").value).toBe("");
  });

  it("checks the iframe's ancestors before looking for login fields", async () => {
    const outer = embedded("https://other.test/login", { id: "outer" });
    const login = embedded("https://accounts.example.com/login", { parentId: "outer" });
    const { fill } = setup("https://app.example.com/login", "<h1>Sign in</h1>",
      [{ host: "example.com", username: "alice@example.com" }], { frames: async () => [outer.frame, login.frame] });
    expect(await fill()).toMatchObject({ ok: false, filled: [] });
    expect(login.page.field("#password").value).toBe("");
  });

  it.each([
    ["a subdomain", "https://accounts.example.com/login"],
    ["www", "https://www.example.com/login"],
    ["the site itself", "https://example.com/login"],
    ["a trailing-dot host", "https://login.example.com./"],
  ])("fills a login for example.com on %s", async (_name, url) => {
    const { page, fill } = setup(url, LOGIN_FORM, [{ host: "example.com", username: "alice" }], { submit: false });
    expect(await fill()).toMatchObject({ ok: true, filled: ["username", "password"] });
    expect(page.field("#password").value).toBe(PASSWORD);
  });

  it.each([
    ["a look-alike host", "https://example.com.evil.test/login"],
    ["a host that only ends the same", "https://myexample.com/login"],
    ["another public suffix", "https://example.co.uk/login"],
  ])("refuses %s", async (_name, url) => {
    const { page, fill } = setup(url, LOGIN_FORM, [{ host: "example.com", username: "alice" }]);
    const outcome = await fill();
    expect(outcome.ok).toBe(false);
    expect(outcome.text).toContain(`No saved login for ${new URL(url).hostname}.`);
    expect(outcome.text).toContain("Your saved logins: example.com (alice).");
    expect(page.typed).toEqual([]);
    expect(page.engineCalls).toEqual([["get", "url"]]);
  });

  it("never offers alice.github.io's login on bob.github.io: a name under a shared suffix is a site of its own", async () => {
    const { page, fill } = setup("https://bob.github.io/login", LOGIN_FORM, [{ host: "alice.github.io", username: "alice" }]);
    const outcome = await fill();
    expect(outcome.text).toContain("No saved login for bob.github.io.");
    expect(outcome.text).toContain("Your saved logins: alice.github.io (alice).");
    expect(page.engineCalls).toEqual([["get", "url"]]);
  });

  it("fills on a sign-in host on another site saved with the login, such as Microsoft's", async () => {
    const { page, fill } = setup("https://login.microsoftonline.com/common/login", LOGIN_FORM,
      [{ host: "example.com", hosts: ["example.com", "login.microsoftonline.com"], username: "alice@example.com" }], { submit: false });
    expect(await fill()).toMatchObject({ ok: true, host: "login.microsoftonline.com", filled: ["username", "password"] });
    expect(page.field("#password").value).toBe(PASSWORD);
    page.navigate("https://login.live.com/login", LOGIN_FORM);
    expect((await fill()).text).toContain("No saved login for login.live.com.");
  });

  it("keeps a login marked for its exact host to that host", async () => {
    const saved = [{ host: "acme.okta.com", username: "alice@example.com", exactHost: true }];
    const { page, fill } = setup("https://evil.okta.com/login", LOGIN_FORM, saved);
    const refused = await fill();
    expect(refused.text).toContain("No saved login for evil.okta.com.");
    expect(refused.text).toContain("Your saved logins: acme.okta.com (alice@example.com).");
    page.navigate("https://acme.okta.com/login", LOGIN_FORM);
    page.answer = () => ({ navigate: { url: "https://acme.okta.com/app", html: "<title>Apps</title>" } });
    expect(await fill()).toMatchObject({ ok: true, filled: ["username", "password"] });
  });

  it("refuses the saved host over plain http, and allows plain http on this computer", async () => {
    const insecure = setup("http://example.com/login", LOGIN_FORM, [{ host: "example.com", username: "alice" }]);
    const outcome = await insecure.fill();
    expect(outcome.text).toContain("not secure (http, not https)");
    expect(insecure.page.typed).toEqual([]);
    insecure.page.close();
    const local = setup("http://localhost:3000/login", LOGIN_FORM, [{ host: "localhost", username: "dev" }], { submit: false });
    expect(await local.fill()).toMatchObject({ ok: true, filled: ["username", "password"] });
  });

  it("stops when the page leaves the site between finding the fields and typing", async () => {
    const { page, fill } = setup("https://example.com/login", LOGIN_FORM, [{ host: "example.com", username: "alice" }]);
    const engine = page.engine.bind(page);
    let evals = 0;
    page.engine = async (args) => {
      if (args[0] === "eval" && ++evals === 2) page.navigate("https://evil.test/login", LOGIN_FORM);
      return engine(args);
    };
    const outcome = await fill();
    expect(outcome.ok).toBe(false);
    expect(outcome.text).toContain("moved away from example.com");
    expect(page.typed).toEqual([]);
  });

  it("says when no browser page is open", async () => {
    const { page, fill } = setup("about:blank", "", [{ host: "example.com", username: "alice" }]);
    expect((await fill()).text).toBe("The browser has no page open. Open the site's login page first, then call fill_login.");
    expect(page.typed).toEqual([]);
  });
});

describe("a login the site refuses is cleared from the page", () => {
  it("clears the password and repeats what the site said when it refuses the login on the same page", async () => {
    const { page, fill } = setup("https://example.com/login", LOGIN_FORM, [{ host: "example.com", username: "alice@example.com" }]);
    page.answer = () => ({ error: "Incorrect password." });
    const outcome = await fill();
    expect(outcome).toMatchObject({ ok: false, filled: ["username", "password"] });
    expect(outcome.text).toBe("The site did not accept the login for alice@example.com on example.com. It said: “Incorrect password.”. Check the saved login in Settings → Vault, or call request_sign_in. The password was cleared from the page.");
    expect(page.sent).toHaveLength(1);
    expect(page.field("#password").value).toBe("");
    expect(page.field("#email").value).toBe("alice@example.com");
    expect(page.window.document.querySelectorAll("[data-omb-login]")).toHaveLength(0);
  });

  it("does not say the password was cleared when clearing it failed", async () => {
    const { page, fill } = setup("https://example.com/login", LOGIN_FORM, [{ host: "example.com", username: "alice@example.com" }]);
    page.answer = () => ({ error: "Incorrect password." });
    const engine = page.engine.bind(page);
    page.engine = async (args) => {
      if (args[0] === "eval" && args[1]!.includes("let cleared = 0")) throw new Error("browser busy");
      return engine(args);
    };
    const outcome = await fill();
    expect(outcome.ok).toBe(false);
    expect(outcome.held?.clear).toBeTypeOf("function");
    expect(outcome.text).not.toContain("cleared from the page");
  });

  it.each(["verification", "write"])("keeps a clear after %s fails following password entry", async (failure) => {
    const { page, fill } = setup("https://example.com/login", LOGIN_FORM, [{ host: "example.com", username: "alice" }]);
    const insert = page.insertText.bind(page);
    page.insertText = async text => {
      await insert(text);
      if (text === PASSWORD && failure === "write") throw new Error("Missing acknowledgement");
    };
    const engine = page.engine.bind(page);
    page.engine = async args => {
      if (args[0] === "eval" && /let cleared = 0|const out = \{\}/.test(args[1]!)) return null;
      return engine(args);
    };
    const outcome = await fill();
    expect(outcome.ok).toBe(false);
    expect(page.field("#password").value).toBe(PASSWORD);
    expect(outcome.held?.clear).toBeTypeOf("function");
    page.engine = engine;
    await outcome.held!.clear!();
    expect(page.field("#password").value).toBe("");
  });

  it("never submits twice when the site answers with its login form again", async () => {
    const { page, fill } = setup("https://example.com/login", LOGIN_FORM, [{ host: "example.com", username: "alice@example.com" }]);
    page.answer = () => ({ navigate: { url: "https://example.com/login", html: `<div role="alert">Wrong email or password</div>${LOGIN_FORM}` } });
    const outcome = await fill();
    expect(outcome.ok).toBe(false);
    expect(outcome.text).toContain("it asked for it again, and nothing was submitted twice. It said: “Wrong email or password”.");
    expect(page.sent).toHaveLength(1);
    expect(page.typed).toEqual(["alice@example.com", PASSWORD]);
  });

  it("clears the password when the page does not answer the submit at all", async () => {
    const { page, fill } = setup("https://example.com/login", LOGIN_FORM, [{ host: "example.com", username: "alice@example.com" }]);
    const outcome = await fill();
    expect(outcome.ok).toBe(false);
    expect(outcome.text).toContain("The page did not change.");
    expect(page.sent).toHaveLength(1);
    expect(page.field("#password").value).toBe("");
  });
});

describe("what the page shows after the login is sent", () => {
  const CHECKBOX_CAPTCHA = `<iframe src="https://www.google.com/recaptcha/api2/anchor?k=fake"></iframe>`;

  it("leaves a form with a visible CAPTCHA for the person, filled but not sent", async () => {
    const { page, fill } = setup("https://example.com/login", `${CHECKBOX_CAPTCHA}${LOGIN_FORM}`, [{ host: "example.com", username: "alice" }]);
    page.frameSize = { width: 304, height: 78 };
    const outcome = await fill();
    expect(outcome).toMatchObject({ ok: true, filled: ["username", "password"] });
    expect(outcome.text).toContain("It was not submitted: the page shows a human check (CAPTCHA). Call request_sign_in");
    expect(outcome.held?.clear).toBeTypeOf("function");
    expect(page.pressed).toEqual([]);
  });

  it("ignores an invisible CAPTCHA badge, and reports one that appears after the password went in", async () => {
    const { page, fill } = setup("https://example.com/login", `<iframe src="https://www.google.com/recaptcha/api2/anchor?k=fake&size=invisible"></iframe>${LOGIN_FORM}`,
      [{ host: "example.com", username: "alice@example.com" }]);
    page.frameSize = { width: 304, height: 78 };
    page.answer = () => ({ navigate: { url: "https://example.com/verify", html: `<title>Verify</title>${CHECKBOX_CAPTCHA}` } });
    const outcome = await fill();
    expect(page.sent).toHaveLength(1);
    expect(outcome).toMatchObject({ ok: true, filled: ["username", "password"] });
    expect(outcome.text).toBe("Submitted the username and the password for alice@example.com, and a human check (CAPTCHA) appeared. Call request_sign_in so the person finishes signing in.");
  });

  it("after the password, a code the saved login cannot make is the bot's to read from the person's inbox, or the person's to enter", async () => {
    const { page, fill } = setup("https://example.com/login", LOGIN_FORM, [{ host: "example.com", username: "alice@example.com" }]);
    page.answer = () => ({ navigate: { url: "https://example.com/2fa", html: `<form><input name="otp" autocomplete="one-time-code"><button>Verify</button></form>` } });
    const outcome = await fill();
    expect(outcome).toMatchObject({ ok: true, filled: ["username", "password"] });
    expect(outcome.text).toBe("Submitted the username and the password for alice@example.com. The page now asks for a one-time code, and the saved login has no 2FA key. If the site sent it to the person's own email or phone, read it from their connected email or messages and type it in yourself; otherwise call request_sign_in so the person enters it.");
    expect(page.sent).toHaveLength(1);
  });
});

describe("filling without submitting", () => {
  it("leaves the form to the bot, and the clear it hands back empties the password once the hold ends", async () => {
    const { page, fill } = setup("https://example.com/login", LOGIN_FORM, [{ host: "example.com", username: "alice" }], { submit: false });
    const outcome = await fill();
    expect(outcome).toMatchObject({ ok: true, filled: ["username", "password"], held: { url: "https://example.com/login", ms: SECRET_HOLD_MS } });
    expect(outcome.text).toBe("Filled the username and the password for alice on example.com. Submit the form now (its sign-in button, or Enter). The password is cleared from the page in 60 seconds. You never see the password; do not read it back from the page.");
    expect(page.sent).toEqual([]);
    expect(page.field("#password").value).toBe(PASSWORD);
    await outcome.held!.clear!();
    expect(page.field("#password").value).toBe("");
    expect(page.window.document.querySelectorAll("[data-omb-login]")).toHaveLength(0);
  });

  it.each([false, true])("keeps markers if an input handler restores a password (embedded %s)", async (inside) => {
    const child = inside ? embedded("https://accounts.example.com/login") : undefined;
    const { page, fill } = setup("https://app.example.com/login", child ? "<h1>Sign in</h1>" : LOGIN_FORM,
      [{ host: "example.com", username: "alice" }], { submit: false, frames: async () => child ? [child.frame] : [] });
    const outcome = await fill();
    const password = (child?.page ?? page).field("#password");
    (child?.page ?? page).window.document.querySelector("#password")!.addEventListener("change", () => { password.value = PASSWORD; }, { once: true });
    await expect(outcome.held!.clear!()).rejects.toThrow("Could not clear");
    expect(password.value).toBe(PASSWORD);
    await outcome.held!.clear!();
    expect(password.value).toBe("");
  });

  it("keeps the hold when the page cannot be cleared, instead of reporting it cleared", async () => {
    const { page, fill } = setup("https://example.com/login", LOGIN_FORM, [{ host: "example.com", username: "alice" }], { submit: false });
    const outcome = await fill();
    const engine = page.engine.bind(page);
    page.engine = async (args) => {
      if (args[0] === "eval" && args[1]!.includes("let cleared = 0")) throw new Error("browser busy");
      return engine(args);
    };
    await expect(outcome.held!.clear!()).rejects.toThrow("Could not clear");
    expect(page.field("#password").value).toBe(PASSWORD);
  });

  it("leaves it to the bot when Enter sends nothing and the page has no sign-in button", async () => {
    const { page, fill } = setup("https://example.com/login", `<input name="user" autocomplete="username"><input name="pass" type="password">`,
      [{ host: "example.com", username: "alice" }]);
    const outcome = await fill();
    expect(outcome).toMatchObject({ ok: true, filled: ["username", "password"] });
    expect(outcome.text).toContain("It was not submitted: Enter did nothing and the page has no sign-in button to press.");
    expect(outcome.held?.clear).toBeTypeOf("function");
    expect(page.clicked).toEqual([]);
  });

  it("types over what a field already holds, and keeps a username that is already right", async () => {
    const { page, fill } = setup("https://accounts.example.com/login", LOGIN_FORM, [{ host: "accounts.example.com", username: "alice@example.com" }], { submit: false });
    page.field("#email").value = "alice@example.com";
    page.field("#password").value = "stale";
    expect(await fill()).toMatchObject({ ok: true, filled: ["username", "password"] });
    expect(page.typed).toEqual([PASSWORD]);
    expect(page.field("#password").value).toBe(PASSWORD);
    expect(page.state).toMatchObject({ password: PASSWORD });
  });
});

describe("one-time codes and fields", () => {
  it("fills six one-digit boxes one digit each", async () => {
    const boxes = Array.from({ length: 6 }, (_, index) => `<input name="d${index}" maxlength="1" inputmode="numeric" ${index === 0 ? 'autocomplete="one-time-code"' : ""}>`).join("");
    const { page, fill } = setup("https://example.com/2fa", `<form><div class="code">${boxes}</div></form>`, [{ host: "example.com", username: "alice", totp: KEY }], { submit: false });
    expect(await fill()).toMatchObject({ ok: true, filled: ["code"] });
    expect(Array.from({ length: 6 }, (_, index) => page.field(`input[name=d${index}]`).value).join("")).toBe(totpCode(KEY, NOW));
  });

  it.each([
    ["Verify Security Code", "alice@example.com", KEY],
    ["Verify Security Code", "bob@example.com", SECOND_KEY],
    ["Enter ZIP code", "alice@example.com", KEY],
  ])("uses the selected account's code on the verification screen (%s, %s)", async (prompt, username, key) => {
    const boxes = Array.from({ length: 6 }, (_, index) =>
      `<div><input name="d${index}" type="number" maxlength="1"></div>`
    ).join("");
    const shouldFill = prompt === "Verify Security Code";
    const { page, fill } = setup(
      "https://example.com/login",
      LOGIN_FORM,
      [
        { host: "example.com", username: "alice@example.com", totp: KEY },
        { host: "example.com", username: "bob@example.com", totp: SECOND_KEY },
      ],
    );
    page.answer = () => page.sent.length === 1
      ? { navigate: {
        url: "https://example.com/verify",
        html: `<h2>${prompt}</h2><form><div>${boxes}</div><button type="submit">Verify</button></form>`,
      } }
      : { navigate: DASHBOARD };

    const outcome = await fill(username);
    const code = totpCode(key, NOW);
    expect(outcome.filled).toEqual(shouldFill ? ["username", "password", "code"] : ["username", "password"]);
    expect(page.typed.slice(2).join("")).toBe(shouldFill ? code : "");
    expect(page.sent.slice(1)).toEqual(shouldFill
      ? [Object.fromEntries([...code].map((digit, index) => [`d${index}`, digit]))] : []);
    expectNoSecret(outcome, page, [code, PASSWORD, key.secret]);
  });

  it("points at the person's inbox, then the person, when a code is asked for and no 2FA key is saved", async () => {
    const { page, fill } = setup("https://example.com/2fa", `<input name="verification_code">`, [{ host: "example.com", username: "alice" }]);
    const outcome = await fill();
    expect(outcome.ok).toBe(false);
    expect(outcome.text).toContain("asks for a one-time code, and the saved login has no 2FA key. If the site sent it to the person's own email or phone, read it from their connected email or messages and type it in yourself; otherwise call request_sign_in");
    expect(outcome.held).toBeUndefined();
    expect(page.typed).toEqual([]);
  });

  it("never takes a sign-up form's new-password box for the login's password", async () => {
    const { page, fill } = setup("https://example.com/join", `<form><input name="email" type="email"><input name="new" type="password" autocomplete="new-password"></form>`,
      [{ host: "example.com", username: "alice@example.com" }], { submit: false });
    const outcome = await fill();
    expect(outcome).toMatchObject({ ok: true, filled: ["username"] });
    expect(outcome.held).toBeUndefined();
    expect(page.field("input[name=new]").value).toBe("");
  });

  it("takes a sign-in page's only password box even when it is marked new-password, as TikTok's is", async () => {
    const { page, fill } = setup("https://www.tiktok.com/login/phone-or-email/email", `<form><input type="text" placeholder="Email or username" autocomplete="webauthn" name="username"><input type="password" placeholder="Password" autocomplete="new-password"></form>`,
      [{ host: "tiktok.com", username: "alice@example.com" }]);
    page.answer = () => ({ navigate: DASHBOARD });
    const outcome = await fill();
    expect(outcome).toMatchObject({ ok: true, filled: ["username", "password"] });
    expect(page.typed).toEqual(["alice@example.com", PASSWORD]);
    expect(page.pressed).toEqual(["Enter"]);
  });

  it("takes the only new-password box on a sign-in page whose path ends in a file name (login.html), as ccopyright's does", async () => {
    const boxes = `<div><input type="text" placeholder="请输入用户名/手机号/邮箱" autocomplete="new-password"><input type="password" placeholder="请输入密码" autocomplete="new-password"></div>`;
    for (const url of ["https://register.example.cn/login.html", "https://example.com/account/signin.php", "https://example.com/Sign-In.aspx", "https://example.com/login.servlet", "https://example.com/login.do"]) {
      const { page, fill } = setup(url, boxes, [{ host: url.includes(".cn") ? "example.cn" : "example.com", username: "alice@example.com" }], { submit: false });
      const outcome = await fill();
      expect(outcome).toMatchObject({ ok: true, filled: ["username", "password"] });
      expect(page.field("input[type=text]").value).toBe("alice@example.com");
      expect(page.field("input[type=password]").value).toBe(PASSWORD);
      page.close();
    }
  });

  it("keeps new-password boxes empty on a sign-in page with two of them, or on a sign-up page under a sign-in path", async () => {
    const twoBoxes = `<form><input name="email" type="email"><input name="new" type="password" autocomplete="new-password"><input name="again" type="password" autocomplete="new-password"></form>`;
    const oneBox = `<form><input name="email" type="email"><input name="new" type="password" autocomplete="new-password"></form>`;
    for (const [url, html] of [["https://example.com/login", twoBoxes], ["https://example.com/login.html", twoBoxes], ["https://example.com/login/password.reset", oneBox], ["https://example.com/login.register", oneBox], ["https://example.com/login.signup", oneBox], ["https://example.com/login/signup.html", oneBox], ["https://example.com/login/signup", oneBox], ["https://example.com/signin/reset-password", oneBox], ["https://example.com/login/registration", oneBox], ["https://example.com/login/%72egistration", oneBox], ["https://example.com/login/%E0%A4%A", oneBox]]) {
      const { page, fill } = setup(url, html, [{ host: "example.com", username: "alice@example.com" }], { submit: false });
      const outcome = await fill();
      expect(outcome).toMatchObject({ ok: true, filled: ["username"] });
      expect(page.field("input[name=new]").value).toBe("");
      page.close();
    }
  });

  it("asks which login when a site has several, and fills the one named", async () => {
    const saved = [{ host: "example.com", username: "alice", password: "fake-alice-pw" }, { host: "example.com", username: "bob", password: "fake-bob-pw" }];
    const { page, fill } = setup("https://example.com/login", LOGIN_FORM, saved, { submit: false });
    const asked = await fill();
    expect(asked.ok).toBe(false);
    expect(asked.text).toBe("There are 2 saved logins for example.com: alice, bob. Call fill_login again with the username to use.");
    expect(await fill("Bob")).toMatchObject({ ok: true });
    expect(page.field("#password").value).toBe("fake-bob-pw");
    expect((await fill("carol")).text).toContain('has the username "carol"');
  });

  it("counts logins with no username instead of listing blanks, and says they can't be picked by name", async () => {
    const saved = [{ host: "example.com", username: "" }, { host: "example.com", username: "alice" }, { host: "example.com", username: "" }];
    const { page, fill } = setup("https://example.com/login", LOGIN_FORM, saved, { submit: false });
    const note = "A login with no username can't be chosen by name: ask the person to add its username where it is saved (Settings → Vault, or the password manager it comes from), or call request_sign_in so the person signs in.";
    expect((await fill()).text).toBe(`There are 3 saved logins for example.com: alice, 2 with no username saved. ${note} Call fill_login again with the username to use.`);
    expect((await fill("carol")).text).toBe(`No saved login for example.com has the username "carol". The usernames saved there: alice, 2 with no username saved. ${note}`);
    expect(page.typed).toEqual([]);
  });

  it("counts whitespace-only usernames as blank", async () => {
    const saved = [{ host: "example.com", username: "  " }, { host: "example.com", username: "alice" }];
    const { fill } = setup("https://example.com/login", LOGIN_FORM, saved, { submit: false });
    expect((await fill()).text).toMatch(/^There are 2 saved logins for example\.com: alice, 1 with no username saved\. /);
  });

  it("asks for no username when every saved login has none", async () => {
    const saved = [{ host: "example.com", username: "" }, { host: "example.com", username: "" }];
    const { page, fill } = setup("https://example.com/login", LOGIN_FORM, saved, { submit: false });
    const text = (await fill()).text;
    expect(text).toMatch(/^There are 2 saved logins for example\.com: 2 with no username saved\. /);
    expect(text).not.toContain("Call fill_login again with the username");
    expect(page.typed).toEqual([]);
  });

  it("offers a retry without a username when the only saved login has none", async () => {
    const { fill } = setup("https://example.com/login", LOGIN_FORM, [{ host: "example.com", username: "" }], { submit: false });
    expect((await fill("carol")).text).toMatch(/1 with no username saved\. .* Or call fill_login again without a username to use that one login\.$/);
    expect(await fill()).toMatchObject({ ok: true });
  });

  it("says when the page has no login fields", async () => {
    const { page, fill } = setup("https://example.com/", `<main><input type="search" name="q"><input type="hidden" name="x"></main>`, [{ host: "example.com", username: "alice" }]);
    const outcome = await fill();
    expect(outcome.ok).toBe(false);
    expect(outcome.text).toContain("No login fields found on example.com.");
    expect(page.typed).toEqual([]);
  });

  it("ignores fields that are hidden from view", async () => {
    const { page, fill } = setup("https://example.com/login",
      `<form style="display:none"><input name="email" type="email"><input name="password" type="password"></form><form><input name="user" type="text" autocomplete="username"></form>`,
      [{ host: "example.com", username: "alice" }], { submit: false });
    expect(await fill()).toMatchObject({ ok: true, filled: ["username"] });
    expect(page.field("input[name=password]").value).toBe("");
  });
});

describe("fill_login reaches fields inside open shadow roots", () => {
  it("fills a username and password that live inside an open shadow root", async () => {
    const { page, fill } = setup("https://accounts.example.com/login",
      `<form action="/session" method="post"><sdf-input id="user"></sdf-input><sdf-input id="pass"></sdf-input><button type="submit">Sign in</button></form>`,
      [{ host: "accounts.example.com", username: "alice@example.com" }], { submit: false });
    openShadowRoot(page.window, "#user", `<input id="email" name="email" type="email" autocomplete="username">`);
    openShadowRoot(page.window, "#pass", `<input id="password" name="password" type="password" autocomplete="current-password">`);
    const outcome = await fill();
    expect(outcome).toMatchObject({ ok: true, filled: ["username", "password"] });
    expect(outcome.text).not.toContain("No login fields found");
    expect(page.typed).toEqual(["alice@example.com", PASSWORD]);
    expect(page.deepField("input[name=email]").value).toBe("alice@example.com");
    expect(page.deepField("input[name=password]").value).toBe(PASSWORD);
  });

  it("recognises and fills a one-time code box named only by its shadow host", async () => {
    const { page, fill, remembered } = setup("https://example.com/2fa",
      `<form><sf-code label="Your Six-Digit Code"></sf-code></form>`,
      [{ host: "example.com", username: "alice", totp: KEY }], { submit: false });
    openShadowRoot(page.window, "sf-code", `<input type="text" inputmode="numeric">`);
    const code = totpCode(KEY, NOW);
    const outcome = await fill();
    expect(outcome).toMatchObject({ ok: true, filled: ["code"] });
    expect(page.typed).toEqual([code]);
    expect(page.deepField('input[inputmode="numeric"]').value).toBe(code);
    expect(remembered).toContainEqual(["code", code]);
  });

  it("does not treat a field inside a hidden shadow host as usable", async () => {
    const { page, fill } = setup("https://example.com/login",
      `<form><sdf-input id="hidden" style="display:none"></sdf-input></form>`,
      [{ host: "example.com", username: "alice" }], { submit: false });
    openShadowRoot(page.window, "#hidden", `<input name="password" type="password" autocomplete="current-password">`);
    const outcome = await fill();
    expect(outcome.ok).toBe(false);
    expect(outcome.text).toContain("No login fields found");
    expect(page.typed).toEqual([]);
    expect(page.deepField("input[name=password]").value).toBe("");
  });
});

describe("fill_login re-reads a login before typing", () => {
  function runWithCandidate(url: string, html: string, candidate: FillCandidate, options: { username?: string; frames?: FillLoginDeps["frames"] } = {}) {
    page = new FakeLoginPage(url, html);
    const remembered: Array<[string, string]> = [];
    let clock = NOW;
    const fill = () => fillLogin({
      username: options.username,
      candidates: async () => [candidate],
      available: async () => [candidate],
    }, {
      engine: (args) => page!.engine(args),
      frames: options.frames,
      insertText: (text) => page!.insertText(text),
      press: (key) => page!.press(key),
      click: (selector) => page!.click(selector),
      remember: (value, kind) => { remembered.push([kind, value]); },
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
    });
    return { page, fill, remembered };
  }

  const exactAppLogin = (username: string, password = PASSWORD): FillCandidate => ({
    ...loginPlace("app.example.com", [], true), id: "bw:1", username, source: "bitwarden", bots: "all",
    acceptsPage: (url) => url === "https://app.example.com/login",
    secrets: async () => ({ password, totp: null }),
  });

  it("fills the updated username and stops on step two when the narrowed rule rejects the next page", async () => {
    let secretsCalls = 0;
    const { page: current, fill, remembered } = runWithCandidate(
      "https://app.example.com/login",
      `<form><input name="username" autocomplete="username"><button type="submit">Next</button></form>`,
      {
        ...loginPlace("example.com"), id: "bw:1", username: "stale-user", source: "bitwarden", bots: "all",
        acceptsPage: () => true,
        prepare: async () => ({ login: exactAppLogin("fresh-user", "fake-fresh-password"), secrets: { password: "fake-fresh-password", totp: null } }),
        secrets: async () => { secretsCalls++; return { password: PASSWORD, totp: null }; },
      },
    );
    current.answer = () => ({ navigate: { url: "https://other.example.com/password", html: `<form><input name="password" type="password" autocomplete="current-password"><button type="submit">Sign in</button></form>` } });
    const outcome = await fill();
    expect(secretsCalls).toBe(0);
    expect(current.typed).toEqual(["fresh-user"]);
    expect(outcome.filled).toEqual(["username"]);
    expect(outcome.text).toContain("fresh-user");
    expect(outcome.text).toContain("where this login is not used");
    expect(remembered).toContainEqual(["password", "fake-fresh-password"]);
    expectNoSecret(outcome, current, ["fake-fresh-password"]);
  });

  it("stops before typing when the live item no longer matches the page", async () => {
    const { page: current, fill } = runWithCandidate("https://app.example.com/login", LOGIN_FORM, {
      ...loginPlace("example.com"), id: "bw:1", username: "alice", source: "bitwarden", bots: "all",
      acceptsPage: () => true,
      prepare: async () => null,
      secrets: async () => ({ password: PASSWORD, totp: null }),
    });
    const outcome = await fill();
    expect(outcome.ok).toBe(false);
    expect(outcome.text).toContain("is not one the saved login");
    expect(current.typed).toEqual([]);
    expect(current.field("#email").value).toBe("");
    expect(current.field("#password").value).toBe("");
  });

  it("stops an embedded iframe fill when the live rule rejects the iframe URL", async () => {
    const inner = embedded("https://auth.example.com/embed");
    const { fill } = runWithCandidate("https://app.example.com/login", `<iframe src="https://auth.example.com/embed"></iframe>`, {
      ...loginPlace("example.com"), id: "bw:1", username: "alice", source: "bitwarden", bots: "all",
      acceptsPage: () => true,
      prepare: async () => ({ login: exactAppLogin("alice"), secrets: { password: PASSWORD, totp: null } }),
      secrets: async () => ({ password: PASSWORD, totp: null }),
    }, { frames: async () => [inner.frame] });
    const outcome = await fill();
    expect(outcome.ok).toBe(false);
    expect(inner.page.field("#email").value).toBe("");
    expect(inner.page.field("#password").value).toBe("");
  });

  it("stops a nested iframe fill when the live rule rejects an ancestor frame", async () => {
    const middle = embedded("https://untrusted.example.com/wrap", { id: "mid", parentId: null });
    middle.page.window.document.body.innerHTML = `<iframe src="https://app.example.com/login"></iframe>`;
    const inner = embedded("https://app.example.com/login", { id: "leaf", parentId: "mid" });
    const { fill } = runWithCandidate("https://app.example.com/login", `<iframe src="https://untrusted.example.com/wrap"></iframe>`, {
      ...loginPlace("example.com"), id: "bw:1", username: "alice", source: "bitwarden", bots: "all",
      acceptsPage: () => true,
      prepare: async () => ({ login: exactAppLogin("alice"), secrets: { password: PASSWORD, totp: null } }),
      secrets: async () => ({ password: PASSWORD, totp: null }),
    }, { frames: async () => [middle.frame, inner.frame] });
    const outcome = await fill();
    expect(outcome.ok).toBe(false);
    expect(inner.page.field("#email").value).toBe("");
    expect(inner.page.field("#password").value).toBe("");
  });

  it("stops when the caller asked for a specific username and the live item has another", async () => {
    const { page: current, fill } = runWithCandidate("https://app.example.com/login", LOGIN_FORM, {
      ...exactAppLogin("alice"),
      prepare: async () => ({ login: exactAppLogin("admin"), secrets: { password: PASSWORD, totp: null } }),
    }, { username: "alice" });
    const outcome = await fill();
    expect(outcome.ok).toBe(false);
    expect(outcome.text).toContain("has the username");
    expect(current.typed).toEqual([]);
  });

  it("refuses step two when a previously prepared vault login becomes unavailable before the password step", async () => {
    let available = true;
    const { page: current, fill } = runWithCandidate(
      "https://app.example.com/login",
      `<form><input name="username" autocomplete="username"><button type="submit">Next</button></form>`,
      {
        ...exactAppLogin("alice"),
        prepare: async () => ({
          login: {
            ...exactAppLogin("alice", "fake-live-password"),
            acceptsPage: (url) => url.startsWith("https://app.example.com/"),
            revalidate: () => available ? null : "This login is no longer in Bitwarden, or has no password there.",
          },
          secrets: { password: "fake-live-password", totp: null },
        }),
      },
    );
    current.answer = () => {
      available = false;
      return { navigate: { url: "https://app.example.com/password", html: `<form><input name="password" type="password" autocomplete="current-password"><button type="submit">Sign in</button></form>` } };
    };
    const outcome = await fill();
    expect(outcome.ok).toBe(false);
    expect(outcome.text).toContain("no longer in Bitwarden");
    expect(current.typed).toEqual(["alice"]);
    expectNoSecret(outcome, current, ["fake-live-password"]);
  });
});
