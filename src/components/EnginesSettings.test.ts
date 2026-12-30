import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo } from "@/state/store";
import { EnginesSettings } from "./EnginesSettings";
import { NoEngines } from "./NoEngines";
import { heldSnapshot } from "../../server/harness/probe-hold";
import { accountActions } from "./EngineAccounts";
import { AntigravityFreeSpace, formatDiskSize } from "./AntigravityFreeSpace";

const fixture = vi.hoisted(() => ({ instances: [] as InstanceInfo[], bots: [] as Bot[], config: undefined as Record<string, unknown> | undefined }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  useStore: () => ({ state: fixture, refreshInstances: async () => {}, refreshModels: async () => {} }),
}));
afterEach(() => vi.unstubAllGlobals());

function render(authenticated: boolean, options: { email?: string; signOut?: boolean; assigned?: boolean } = {}): string {
  vi.stubGlobal("window", {});
  vi.stubGlobal("navigator", { userAgent: "Linux" });
  fixture.instances = [{
    instanceId: "codex",
    driverKind: "codexAgent",
    displayName: "Codex",
    cliDefault: "codex",
    snapshot: { state: "available", authenticated, ...(options.email ? { account: { email: options.email } } : {}) },
    models: { default: "model", options: [] },
    authentication: { method: "device-code", ...(options.signOut ? { signOut: true } : {}) },
    install: { signInCommand: "codex login" },
  }];
  fixture.bots = options.assigned ? [{ modelSelection: { instanceId: "codex" } } as Bot] : [];
  return renderToStaticMarkup(createElement(EnginesSettings));
}

describe("Settings → Engines → ChatGPT accounts", () => {
  it("lists a signed-out account with one Sign in button", () => {
    const html = render(false);
    expect(html).toContain('data-account="codex" data-account-state="signedOut"');
    expect(html).toContain("Not signed in");
    expect(html.match(/<button[^>]*>Sign in<\/button>/g)).toHaveLength(1);
    expect(html).not.toContain("Provider icon");
    expect(html).not.toContain("Check account");
  });

  it("warns about a signed-out account only while a bot is set to use it", () => {
    const row = (html: string) => html.slice(html.indexOf('data-account="codex"')).split("</span></span>")[0];
    expect(row(render(false))).toContain("bg-ink-tertiary");
    expect(row(render(false))).not.toContain("bg-warning");
    expect(row(render(false, { assigned: true }))).toContain("bg-warning");
  });

  it("gives the card's own dot the same rule, also for an AI with no account rows", () => {
    const header = (html: string, id: string) => html.slice(html.indexOf(`data-engine-card="${id}"`)).split("</summary>")[0]!;
    expect(header(render(false), "codex")).toContain("rounded-full bg-ink-tertiary");
    expect(header(render(false), "codex")).not.toContain("bg-warning");
    expect(header(render(false, { assigned: true }), "codex")).toContain("bg-warning");
    fixture.instances = [{ ...fixture.instances[0]!, instanceId: "grokBuild", driverKind: "grokBuild", displayName: "Grok Build", cliDefault: "grok" }];
    expect(header(renderToStaticMarkup(createElement(EnginesSettings)), "grokBuild")).not.toContain("bg-warning");
    fixture.bots = [{ modelSelection: { instanceId: "grokBuild" } } as Bot];
    expect(header(renderToStaticMarkup(createElement(EnginesSettings)), "grokBuild")).toContain("bg-warning");
  });

  it("shows a signed-in account by its email and offers nothing to replace it", () => {
    const html = render(true, { email: "ada@example.test", signOut: true });
    expect(html).toContain('data-account-state="signedIn"');
    expect(html).toContain("ada@example.test");
    expect(html).not.toMatch(/<button[^>]*>Sign in<\/button>/);
    expect(render(true)).toContain(">Signed in<");
  });

  it("names a Codex API-key login as an API key and offers no ChatGPT sign-out it cannot confirm", () => {
    render(true, { signOut: true });
    const keyed = fixture.instances[0]!;
    keyed.snapshot.account = { method: "api-key" };
    const html = renderToStaticMarkup(createElement(EnginesSettings));
    expect(html).toContain("Uses an API key");
    expect(html).not.toContain(">Signed in<");
    expect(accountActions("chatgpt", keyed).signOut).toBe(false);
  });

  it("offers sign-out only for a signed-in account the server can sign out, and removal only for added accounts", () => {
    const account = (instanceId: string, authenticated: boolean, signOut: boolean): InstanceInfo => ({
      instanceId, driverKind: "codex", displayName: "Plan", snapshot: { state: "available", authenticated, chatgptPlan: true },
      models: { default: "gpt", options: [] }, authentication: { method: "browser-pkce", signOut },
    });
    expect(accountActions("chatgpt", account("chatgpt", true, true))).toEqual({ signOut: true, remove: false, hide: true });
    expect(accountActions("chatgpt", account("chatgpt-work", true, false))).toEqual({ signOut: false, remove: true, hide: false });
    expect(accountActions("chatgpt", account("chatgpt-work", false, true))).toEqual({ signOut: false, remove: true, hide: false });
    fixture.instances = [{ ...account("chatgpt-work", true, false), cliDefault: "codex" }];
    fixture.bots = [];
    expect(renderToStaticMarkup(createElement(EnginesSettings))).toContain(">Remove<");
  });
});

describe("Settings → Engines → a Cloud's ChatGPT accounts", () => {
  const device = (instanceId: string, displayName: string, email: string): InstanceInfo => ({
    instanceId, driverKind: "codex", displayName, cliDefault: "codex",
    snapshot: { state: "available", authenticated: true, account: { email } },
    models: { default: "gpt", options: [] }, authentication: { method: "device-code", signOut: true },
  });

  it("lists each device-code account by the ChatGPT account it is signed in as, each with its own sign-out", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    const first = device("codex", "Codex", "first@example.test"), work = device("chatgpt-work", "Work", "work@example.test");
    fixture.instances = [first, work];
    fixture.bots = [];
    const html = renderToStaticMarkup(createElement(EnginesSettings));
    expect(html).toContain('data-account="codex" data-account-state="signedIn"');
    expect(html).toContain('data-account="chatgpt-work" data-account-state="signedIn"');
    expect(html).toContain("first@example.test");
    expect(html).toContain("work@example.test");
    expect(html).toContain("Add another ChatGPT account");
    // OpenAI's organization refusal is about the browser sign-in, which a Cloud never uses.
    expect(html).not.toContain("3p_delegated_access_policy_denied");
    expect(accountActions("chatgpt", first)).toEqual({ signOut: true, remove: false, hide: true });
    expect(accountActions("chatgpt", work)).toEqual({ signOut: true, remove: true, hide: false });

    fixture.instances = [first, { ...work, snapshot: { state: "available", authenticated: true, chatgptPlan: true }, authentication: { method: "browser-pkce", signOut: true } }];
    expect(renderToStaticMarkup(createElement(EnginesSettings))).toContain("3p_delegated_access_policy_denied");
  });
});

describe("Settings → Engines → Grok Build", () => {
  function renderGrok(authenticated: boolean, paidPlanRequired?: "login" | "api-key"): string {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.instances = [{
      instanceId: "grokBuild", driverKind: "grokBuild", displayName: "Grok Build", cliDefault: "grok-build",
      snapshot: { state: "available", authenticated, version: "1.5.3", ...(paidPlanRequired ? { paidPlanRequired, account: { method: paidPlanRequired } } : {}) },
      models: { default: "auto", options: [] },
      authentication: { method: "device-code", signOut: true },
      install: { docsUrl: "https://cursor.com/docs/api/sdk/typescript" },
    }];
    fixture.bots = [];
    return renderToStaticMarkup(createElement(EnginesSettings));
  }

  it("says an account without a paid plan needs one, and keeps Sign out to change accounts, but never for a key set on the server", () => {
    const html = renderGrok(false, "login");
    expect(html).toContain("Grok Build needs a paid plan.");
    expect(html).toContain('data-engine-sign-out="grokBuild"');
    expect(html).not.toContain("Grok Build connected");
    expect(renderGrok(false, "api-key")).not.toContain('data-engine-sign-out="grokBuild"');
  });

  it("signs in from Settings with its link, never ChatGPT's card", () => {
    const html = renderGrok(false);
    expect(html).toContain('data-device-sign-in="grokBuild"');
    expect(html).toContain("Sign in to Grok Build");
    expect(html).not.toContain("ChatGPT");
  });

  it("says Grok Build is connected once it is, in its own words", () => {
    const html = renderGrok(true);
    expect(html).toContain("Grok Build connected");
    expect(html).not.toContain("ChatGPT");
    expect(html).not.toContain("Sign in to Grok Build");
  });
});

describe("Settings → Engines → GitHub Copilot", () => {
  const NPM = "npm install -g @github/copilot";
  function renderCopilot(snapshot: Partial<InstanceInfo["snapshot"]>, authentication: InstanceInfo["authentication"] | null = { method: "device-code", signOut: true }): string {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.instances = [{
      instanceId: "githubCopilot", driverKind: "copilotAgent", displayName: "GitHub Copilot", cliDefault: "copilot",
      snapshot: { state: "available", authenticated: true, version: "GitHub Copilot CLI 1.0.129.", ...snapshot },
      models: { default: "auto", options: [] }, ...(authentication ? { authentication } : {}),
      install: { command: { darwin: NPM, linux: NPM }, signInCommand: "copilot login", platform: "linux" },
    }];
    fixture.bots = [];
    return renderToStaticMarkup(createElement(EnginesSettings));
  }

  it("names the account, and switches it or signs it out", () => {
    const html = renderCopilot({ account: { method: "login", email: "octo" } });
    for (const shown of ["octo", "GitHub Copilot connected", "Switch account", 'data-engine-sign-out="githubCopilot"']) expect(html).toContain(shown);
    expect(html).not.toContain("GitHub CLI login");
  });

  it("says why the GitHub CLI's login cannot be signed out, and offers another account", () => {
    const html = renderCopilot({ account: { method: "login", email: "octo" } }, { method: "device-code", signOut: false });
    for (const shown of ["GitHub Copilot is using your GitHub CLI login", "Switch account"]) expect(html).toContain(shown);
    expect(html).not.toContain("data-engine-sign-out");
  });

  it("offers neither for a token", () => {
    const html = renderCopilot({ account: { method: "token", email: "octo" } }, null);
    expect(html).toContain("octo");
    expect(html).not.toMatch(/Switch account|data-engine-sign-out|data-device-sign-in/);
  });

  it("offers GitHub's models beside the person's own", () => {
    const html = renderCopilot({ ownModelsOnly: true }, { method: "device-code", signOut: false });
    expect(html).toContain("Using your own models. Sign in to use GitHub&#x27;s models too.");
    expect(html).toContain('data-device-sign-in="copilot"');
    expect(html).not.toMatch(/GitHub Copilot connected|Switch account/);
  });

  it("says an account without a plan adds no models to the person's own", () => {
    const html = renderCopilot({ ownModelsOnly: true, account: { method: "login", email: "octo" } });
    expect(html).toContain("Using your own models. This GitHub account has no GitHub Copilot plan.");
    expect(html).toContain("Switch account");
    expect(html).not.toMatch(/GitHub Copilot connected|data-device-sign-in/);
  });
});

describe("Settings → Engines → setup cards", () => {
  it.each([true, false])("offers exactly one way to add an account, inside its provider card (authenticated: %s)", (authenticated) => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.bots = [];
    const claude: InstanceInfo = {
      instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", cliDefault: "claude",
      snapshot: { state: "available", authenticated }, models: { default: "sonnet", options: [] },
    };
    const chatgpt: InstanceInfo = {
      instanceId: "chatgpt", driverKind: "codex", displayName: "ChatGPT", cliDefault: "codex",
      snapshot: { state: "available", authenticated, chatgptPlan: true }, models: { default: "gpt", options: [] },
    };
    for (const [instance, label, other] of [
      [claude, "Add another Claude account", "Add another ChatGPT account"],
      [chatgpt, "Add another ChatGPT account", "Add another Claude account"],
      [{ instanceId: "antigravity", driverKind: "antigravityAgent", displayName: "Antigravity", cliDefault: "agy_acp_server", snapshot: { state: "available", authenticated }, models: { default: "gemini", options: [] } } as InstanceInfo, "Add Google account", "Add another ChatGPT account"],
    ] as const) {
      fixture.instances = [instance];
      const html = renderToStaticMarkup(createElement(EnginesSettings));
      expect(html.split(label)).toHaveLength(2);
      expect(html.indexOf(label)).toBeGreaterThan(html.indexOf(`data-engine-card="${instance.instanceId}"`));
      expect(html.indexOf(label)).toBeLessThan(html.lastIndexOf("</details>"));
      expect(html).not.toContain(other);
      expect(html).not.toContain("Provider icon");
      fixture.instances = [{ ...instance, readOnly: true }];
      expect(renderToStaticMarkup(createElement(EnginesSettings))).not.toContain(label);
    }
    fixture.instances = [{ ...claude, access: "custom" }, {
      ...chatgpt, snapshot: { ...chatgpt.snapshot, authenticated: false, authenticationUnavailableReason: "Not supported on this server" },
    }];
    const unsupported = renderToStaticMarkup(createElement(EnginesSettings));
    expect(unsupported).not.toContain("Add another Claude account");
    expect(unsupported).not.toContain("Add another ChatGPT account");
    expect(unsupported).toContain("Not supported on this server");
    expect(unsupported).not.toMatch(/<button[^>]*>Sign in<\/button>/);
  });

  it("says under Add another ChatGPT account that Business and Enterprise organizations can block it, on the ChatGPT card only", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.bots = [];
    const note = "ChatGPT Business and Enterprise organizations can block adding an account here";
    const chatgpt: InstanceInfo = {
      instanceId: "chatgpt", driverKind: "codex", displayName: "ChatGPT", cliDefault: "codex",
      snapshot: { state: "available", authenticated: true, chatgptPlan: true }, models: { default: "gpt", options: [] },
    };
    fixture.instances = [chatgpt];
    const html = renderToStaticMarkup(createElement(EnginesSettings));
    expect(html.split(note)).toHaveLength(2);
    expect(html).toContain("3p_delegated_access_policy_denied");
    expect(html.indexOf(note)).toBeGreaterThan(html.indexOf("Add another ChatGPT account"));
    const noteId = html.match(/<p id="([^"]+)"[^>]*>ChatGPT Business and Enterprise organizations/)?.[1];
    expect(noteId).toBeTruthy();
    expect(html).toMatch(new RegExp(`<button[^>]*aria-describedby="${noteId}"[^>]*>.*?Add another ChatGPT account`));
    fixture.instances = [{ instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", cliDefault: "claude", snapshot: { state: "available", authenticated: true }, models: { default: "sonnet", options: [] } }];
    expect(renderToStaticMarkup(createElement(EnginesSettings))).not.toContain(note);
    fixture.instances = [{ ...chatgpt, readOnly: true }];
    expect(renderToStaticMarkup(createElement(EnginesSettings))).not.toContain(note);
  });

  it("shows the actual Google account email, and only that it is signed in with Google when the email is not known", () => {
    vi.stubGlobal("window", {});
    fixture.bots = [];
    const instance: InstanceInfo = { instanceId: "google-work", driverKind: "antigravityAgent", displayName: "Work", cliDefault: "agy_acp_server", snapshot: { state: "available", authenticated: true, account: { email: "work@example.test" } }, models: { default: "gemini", options: [] } };
    fixture.instances = [instance];
    expect(renderToStaticMarkup(createElement(EnginesSettings))).toContain("work@example.test");
    delete instance.snapshot.account;
    expect(renderToStaticMarkup(createElement(EnginesSettings))).toContain("Signed in with Google");
    expect(renderToStaticMarkup(createElement(EnginesSettings))).not.toContain("unavailable");
    instance.snapshot.authenticated = false;
    expect(renderToStaticMarkup(createElement(EnginesSettings))).not.toContain("Signed in with Google");
  });

  it("offers removal for an added Antigravity account only", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.bots = [];
    const account = (instanceId: string): InstanceInfo => ({
      instanceId, driverKind: "antigravityAgent", displayName: "Google account", cliDefault: "agy_acp_server",
      snapshot: { state: "available", authenticated: true }, models: { default: "gemini", options: [] },
    });
    fixture.instances = [account("antigravity")];
    expect(renderToStaticMarkup(createElement(EnginesSettings))).not.toContain(">Remove<");
    fixture.instances = [account("antigravity-work")];
    expect(renderToStaticMarkup(createElement(EnginesSettings))).toContain(">Remove<");
  });

  it("offers Sign out for a signed-in Antigravity account, including the first one", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.bots = [];
    const account = (instanceId: string, authenticated: boolean, signOut: boolean): InstanceInfo => ({
      instanceId, driverKind: "antigravityAgent", displayName: "Google account", cliDefault: "agy_acp_server",
      snapshot: { state: "available", authenticated }, models: { default: "gemini", options: [] },
      authentication: { method: "callback-url", signOut },
    });
    expect(accountActions("antigravity", account("antigravity", true, true)).signOut).toBe(true);
    expect(accountActions("antigravity", account("antigravity-work", true, true)).signOut).toBe(true);
    expect(accountActions("antigravity", account("antigravity", false, true)).signOut).toBe(false);
    expect(accountActions("antigravity", account("antigravity", true, false)).signOut).toBe(false);
    fixture.instances = [account("antigravity", true, true), account("antigravity-work", true, true)];
    const html = renderToStaticMarkup(createElement(EnginesSettings));
    expect(html.match(/data-account="antigravity[^"]*"/g)).toEqual(['data-account="antigravity"', 'data-account="antigravity-work"']);
    expect(html.match(/aria-label="Options for Google account"/g)).toHaveLength(2);
  });

  it("shows every Company provider as read-only while preserving personal controls", () => {
    vi.stubGlobal("window", {});
    fixture.bots = [];
    fixture.instances = ["claudeAgent", "codex", "openai-compat"].map((driverKind) => ({
      instanceId: `company.fixture.${driverKind}`, displayName: `Company ${driverKind}`, driverKind, readOnly: true,
      snapshot: { state: "available", authenticated: true }, models: { default: "model", options: [] },
      authentication: { method: "device-code", signOut: true }, install: { signInCommand: "fixture login" },
    }));
    const companyOnly = renderToStaticMarkup(createElement(EnginesSettings));
    for (const driver of ["claudeAgent", "codex", "openai-compat"]) expect(companyOnly).toContain(`Company ${driver}`);
    expect(companyOnly).toContain("managed by your organization");
    for (const control of ["Set CLI", "CLI path and updates", "Sign out of ChatGPT", "Update Claude", "fixture login", "Add another Claude account", "Add another ChatGPT account"]) expect(companyOnly).not.toContain(control);
    fixture.instances.push({ instanceId: "personal", displayName: "Personal Claude", driverKind: "claudeAgent", cliDefault: "claude",
      snapshot: { state: "available" }, models: { default: "sonnet", options: [] } });
    const withPersonal = renderToStaticMarkup(createElement(EnginesSettings));
    expect(withPersonal).toContain("Set CLI"); expect(withPersonal).toContain("CLI path and updates"); expect(withPersonal).toContain("Update Claude");
  });

  it("preserves one-click server installs and updates inside engine cards", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.bots = [];
    fixture.instances = [{
      instanceId: "kimi", displayName: "Kimi", driverKind: "kimiAgent", cliDefault: "kimi",
      snapshot: { state: "unavailable" }, models: { default: "model", options: [] },
      install: { server: { package: "kimi-fixture" }, command: { linux: "npm install -g kimi-fixture" } },
    }];
    expect(renderToStaticMarkup(createElement(EnginesSettings))).toContain("Install Kimi here");
    fixture.instances[0].snapshot = {
      state: "available", authenticated: true,
      update: { title: "Kimi update available", message: "A newer version is available.", command: "npm install -g kimi-fixture@latest" },
    };
    const html = renderToStaticMarkup(createElement(EnginesSettings));
    expect(html).toContain("Update Kimi here");
    expect(html).not.toContain("Install Kimi here");
  });

  it("shows a standing warning from the snapshot without a command to run", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.bots = [];
    fixture.instances = [{
      instanceId: "claude", displayName: "Claude", driverKind: "claudeAgent", cliDefault: "claude",
      snapshot: {
        state: "available", authenticated: true,
        warning: { title: "Bots inherit this machine's Claude Code setup", message: "OMB_CLAUDE_INHERIT_USER_CONFIG=1 is set." },
      },
      models: { default: "model", options: [] },
    }];
    const html = renderToStaticMarkup(createElement(EnginesSettings));
    expect(html).toContain("data-engine-warning-notice");
    expect(html).toContain("Bots inherit this machine&#x27;s Claude Code setup");
    expect(html).toContain("OMB_CLAUDE_INHERIT_USER_CONFIG=1 is set.");
    expect(html).not.toContain("data-engine-update-notice");
    delete fixture.instances[0].snapshot.warning;
    expect(renderToStaticMarkup(createElement(EnginesSettings))).not.toContain("data-engine-warning-notice");
  });

  it("exposes managed Antigravity setup and keeps custom engines free of cloud sign-in", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.bots = [];
    fixture.instances = [{
      instanceId: "agy", displayName: "Antigravity", driverKind: "antigravityAgent", cliDefault: "agy",
      snapshot: { state: "available", authenticated: false }, models: { default: "model", options: [] },
      install: { managed: { label: "Install Antigravity", downloadBytes: 10 } },
    }];
    const html = renderToStaticMarkup(createElement(EnginesSettings));
    expect(html).toMatch(/data-account="agy"[\s\S]*<button[^>]*>Sign in<\/button>/);
    expect(html).toContain("Sign-in required");
    expect(html).toContain("CLI path and updates");
    fixture.instances[0].access = "custom";
    const custom = renderToStaticMarkup(createElement(EnginesSettings));
    expect(custom).not.toContain("Sign in with Google");
    expect(custom).not.toContain("data-account=");
  });

  it("keeps an API-key engine listed after its key is saved, with the key masked and Replace beside it", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.bots = [];
    const openai = (snapshot: InstanceInfo["snapshot"]): InstanceInfo => ({
      instanceId: "openai", displayName: "OpenAI", driverKind: "openai-compat", access: "api",
      snapshot, models: { default: "gpt-5", options: [] },
    });
    fixture.instances = [openai({ state: "unavailable", reason: "No API key" })];
    const before = renderToStaticMarkup(createElement(EnginesSettings));
    expect(before).toContain("OpenAI needs an API key");
    expect(before).toContain('data-key-row="openai"');
    expect(before).toContain('placeholder="sk-…"');
    expect(before).not.toContain("data-key-replace");

    fixture.instances = [openai({ state: "available", authenticated: true, version: null })];
    fixture.config = { openai: { configured: true, last4: "a1b2" } };
    const saved = renderToStaticMarkup(createElement(EnginesSettings));
    expect(saved).toContain('data-engine-card="openai"');
    expect(saved).toContain('data-engine-setup-api-key="configured"');
    expect(saved).toContain("OpenAI uses your API key");
    expect(saved).toContain("••••••••a1b2");
    expect(saved).toContain("data-key-replace");
    expect(saved).not.toContain("OpenAI needs an API key");

    vi.stubGlobal("window", { ogb: { remoteClient: { active: true } } });
    const remote = renderToStaticMarkup(createElement(EnginesSettings));
    expect(remote).toContain("open Settings → AI on the computer running MausBot");
    expect(remote).not.toContain("data-key-row");

    vi.stubGlobal("window", {});
    fixture.instances = [{ ...openai({ state: "available", authenticated: true, version: null }), managed: { organizationId: "org", organizationName: "Acme" } }];
    expect(renderToStaticMarkup(createElement(EnginesSettings))).not.toContain("data-key-row");
    fixture.config = undefined;
  });
});

describe("Settings → Engines → Antigravity → Free up space", () => {
  const antigravity = (freeUpSpace?: boolean): InstanceInfo => ({
    instanceId: "agy", displayName: "Antigravity", driverKind: "antigravityAgent", cliDefault: "agy",
    snapshot: { state: "available", authenticated: true }, models: { default: "model", options: [] },
    ...(freeUpSpace ? { freeUpSpace } : {}),
  });

  it("appears only where the server says the engine leaves files behind (Antigravity on Windows)", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.bots = [];
    fixture.instances = [antigravity(true)];
    const html = renderToStaticMarkup(createElement(EnginesSettings));
    expect(html).toContain("Leftover files");
    expect(html).toContain("Free up space");
    expect(html).toContain("Nothing is deleted until you confirm.");
    fixture.instances = [antigravity()];
    expect(renderToStaticMarkup(createElement(EnginesSettings))).not.toContain("Free up space");
  });

  it("says how much it found before offering to delete", () => {
    const found = renderToStaticMarkup(createElement(AntigravityFreeSpace, {
      instance: antigravity(true), initial: { kind: "found", bytes: 2.5 * 1024 ** 3, complete: true },
    }));
    expect(found).toContain("Found 2.5 GB of leftover files.");
    expect(found).toContain("Delete them");
    expect(found).toContain("Cancel");
    const partial = renderToStaticMarkup(createElement(AntigravityFreeSpace, {
      instance: antigravity(true), initial: { kind: "found", bytes: 340 * 1024 ** 2, complete: false },
    }));
    expect(partial).toContain("Found at least 340 MB of leftover files.");
  });

  it("reports what it freed and what it had to leave", () => {
    const done = renderToStaticMarkup(createElement(AntigravityFreeSpace, {
      instance: antigravity(true), initial: { kind: "done", freedBytes: 1.26 * 1024 ** 3, remaining: 1 },
    }));
    expect(done).toContain("Freed 1.3 GB.");
    expect(done).toContain("Some files are still in use and were left alone.");
    const nothing = renderToStaticMarkup(createElement(AntigravityFreeSpace, {
      instance: antigravity(true), initial: { kind: "done", freedBytes: 0, remaining: 2 },
    }));
    expect(nothing).not.toContain("Freed");
    expect(nothing).toContain("Some files are still in use and were left alone.");
    expect(formatDiskSize(10)).toBe("less than 1 MB");
  });
});

describe("Settings → Engines → Claude accounts", () => {
  function claude(instanceId: string, displayName: string, authenticated?: boolean, extra: Partial<InstanceInfo> = {}): InstanceInfo {
    return {
      instanceId,
      driverKind: "claudeAgent",
      displayName,
      cliDefault: "claude",
      access: "subscription",
      snapshot: { state: "available", authenticated, ...(authenticated ? { account: { email: `${displayName.toLowerCase()}@example.test`, organization: "Studio" } } : {}) },
      models: { default: "sonnet", options: [] },
      authentication: { method: "paste-code", signOut: true },
      claudeAccount: { configDir: `/profiles/${instanceId}`, signInCommand: `CLAUDE_CONFIG_DIR=/profiles/${instanceId} claude auth login`, signInShell: "sh", isDefault: instanceId === "claude" },
      ...extra,
    };
  }
  function renderClaude(...instances: InstanceInfo[]) {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.instances = instances;
    fixture.bots = [];
    return renderToStaticMarkup(createElement(EnginesSettings));
  }

  it("lists every Claude account on one Claude card", () => {
    const html = renderClaude(claude("claude", "Personal", true), claude("claude-work", "Work", false));
    expect(html.match(/data-engine-card=/g)).toHaveLength(1);
    expect(html).toContain('data-engine-card="claude"');
    expect(html).toContain("2 accounts · 1 signed in");
    expect(html).toContain('data-account="claude" data-account-state="signedIn"');
    expect(html).toContain('data-account="claude-work" data-account-state="signedOut"');
  });

  it("gives each account one clear action and no terminal steps until asked", () => {
    const html = renderClaude(claude("claude", "Personal", true), claude("claude-work", "Work", false), claude("claude-team", "Team", undefined));
    expect(html).toContain("Signed in as personal@example.test");
    expect(html).toContain("Not signed in");
    expect(html).toContain("Sign-in not confirmed yet");
    expect(html.match(/<button[^>]*>Sign in<\/button>/g)).toHaveLength(2);
    for (const gone of ["Check account", "Manage account and sign-in", "claude auth login", "Default account"]) expect(html).not.toContain(gone);
  });

  it("names an API key instead of a person and never signs it out", () => {
    const keyed = claude("claude-work", "Work", true);
    keyed.snapshot.account = { method: "api-key" };
    expect(renderClaude(keyed)).toContain("Uses an API key");
    expect(accountActions("claude", keyed).signOut).toBe(false);
  });

  it("keeps the default account and signs out only a signed-in account the server can sign out", () => {
    expect(accountActions("claude", claude("claude", "Personal", true))).toEqual({ signOut: true, remove: false, hide: false });
    expect(accountActions("claude", claude("claude-work", "Work", false))).toEqual({ signOut: false, remove: true, hide: false });
    expect(accountActions("claude", claude("claude-work", "Work", true, { authentication: { method: "paste-code", signOut: false } }))).toEqual({ signOut: false, remove: true, hide: false });
    expect(renderClaude(claude("claude-work", "Work", true))).toContain(">Remove<");
  });

  it("signs out an account signed in at the computer, which offers no sign-in calls, but never a token from its environment", () => {
    expect(accountActions("claude", claude("claude", "Personal", true, { authentication: undefined })).signOut).toBe(true);
    const token = claude("claude", "Personal", true);
    token.snapshot.account = { method: "token" };
    expect(accountActions("claude", token).signOut).toBe(false);
  });

  it("names the plan, says when the sign-in ends, and asks to sign in again in its last week", () => {
    const soon = claude("claude", "Personal", true);
    soon.snapshot.account = { email: "personal@example.test", method: "login", plan: "max", signInEndsAt: new Date(Date.now() + 2.5 * 86_400_000).toISOString() };
    const html = renderClaude(soon);
    expect(html).toContain("Signed in as personal@example.test · Claude Max");
    expect(html).toContain("Sign-in ends around");
    expect(html).toContain("Your Claude sign-in ends in 3 days");
    expect(html).toContain(">Sign in again</button>");
    soon.snapshot.account = { ...soon.snapshot.account, signInEndsAt: new Date(Date.now() + 30 * 86_400_000).toISOString() };
    expect(renderClaude(soon)).not.toContain("Sign in again");
  });

  it("shows Claude Code's setup instead of accounts while it is missing", () => {
    const html = renderClaude(claude("claude", "Personal", undefined, { snapshot: { state: "unavailable", reason: "`claude` CLI not found" } }));
    expect(html).not.toContain("data-accounts");
    expect(html).toContain("CLI not found");
    expect(html).toContain("Needs setup");
  });

});

describe("Settings → AI in Simple mode", () => {
  const engine = (instanceId: string, driverKind: string, authenticated: boolean, extra: Partial<InstanceInfo> = {}): InstanceInfo => ({
    instanceId, driverKind, displayName: instanceId, cliDefault: instanceId,
    snapshot: { state: "available", authenticated }, models: { default: "model", options: [] }, ...extra,
  });
  const simple = (open = false) => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.bots = [];
    return renderToStaticMarkup(createElement(EnginesSettings, { simple: true, more: { id: "ai-more", open, onToggle: () => {} } }));
  };
  const rows = (html: string) => [...html.matchAll(/data-simple-engine="([^"]+)"/g)].map((match) => match[1]);

  it("lists each ready provider, and each one signed in by subscription, as a row with Manage or Set up", () => {
    fixture.instances = [
      engine("claude", "claudeAgent", true),
      engine("codex", "codexAgent", false, { authentication: { method: "device-code" } }),
      engine("kimi", "kimiAgent", false),
    ];
    const html = simple();
    expect(html).toContain(">Providers</h3>");
    expect(rows(html)).toEqual(["claude", "codex", "google-ai-studio"]);
    expect(html).toMatch(/data-simple-engine="claude"[\s\S]*?>Manage<\/button>/);
    expect(html).toMatch(/data-simple-engine="codex"[\s\S]*?>Set up<\/button>/);
    expect(html).not.toContain("Model providers and accounts");
  });

  it("says an account without a plan is signed in, and what it lacks", () => {
    const account = { authentication: { method: "device-code", signOut: true } } as const;
    fixture.instances = [
      engine("copilot", "copilotAgent", false, { ...account, snapshot: { state: "available", authenticated: false, paidPlanRequired: "login", account: { email: "octo" } } }),
      engine("grokBuild", "grokBuild", false, account),
    ];
    const [, copilot, grok] = simple().split("data-simple-engine=");
    expect(copilot).toContain("Needs a plan · octo");
    expect(copilot).toContain(">Manage</button>");
    expect(grok).toContain("Not signed in");
    expect(grok).toContain(">Sign in</button>");
  });

  it("folds every other provider under More providers, in the same card, with the count", () => {
    fixture.instances = [engine("claude", "claudeAgent", true), engine("kimi", "kimiAgent", false), engine("mistral", "mistral", false)];
    // Kimi and Mistral; the Google AI Studio row (a Gemini key) is in the main list.
    expect(simple()).toMatch(/aria-expanded="false"[^>]*>[\s\S]*?More providers[\s\S]*?>2</);
    expect(simple()).not.toContain('data-simple-engine="kimi"');
    expect(simple(true)).toContain('data-simple-engine="kimi"');
  });
});

describe("Settings → Engines → custom Claude endpoints", () => {
  const hostedClaude = (): InstanceInfo => ({
    instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", readOnly: true,
    snapshot: { state: "available", authenticated: true }, models: { default: "claude-sonnet-5", options: [] },
  });

  it("leaves the endpoint section out of a hosted workspace, which refuses instance changes", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.instances = [hostedClaude()];
    fixture.bots = [];
    expect(renderToStaticMarkup(createElement(EnginesSettings))).not.toContain("data-claude-endpoints");
  });

  it("offers the endpoint section while Claude is not listed on this computer", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.instances = [{
      instanceId: "codex", driverKind: "codexAgent", displayName: "Codex", cliDefault: "codex",
      snapshot: { state: "available", authenticated: true }, models: { default: "model", options: [] },
    }];
    fixture.bots = [];
    const html = renderToStaticMarkup(createElement(EnginesSettings));
    expect(html).toContain("data-claude-endpoints");
    expect(html).toContain("data-claude-bedrock-endpoints");
  });

  it("leaves the Bedrock section out of a hosted workspace too", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.instances = [hostedClaude()];
    fixture.bots = [];
    expect(renderToStaticMarkup(createElement(EnginesSettings))).not.toContain("data-claude-bedrock-endpoints");
  });

  it("lists a Bedrock engine as its own row alongside a signed-in Claude account", () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.instances = [
      { instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available", authenticated: true }, models: { default: "claude-sonnet-5", options: [] } },
      {
        instanceId: "claude-bedrock-1", driverKind: "claudeAgent", displayName: "Claude on Bedrock", access: "custom",
        snapshot: { state: "available" }, models: { default: "", options: [] },
        claudeBedrock: { awsProfile: "default", awsRegion: "us-east-1", model: "global.anthropic.claude-sonnet-5-5", models: ["global.anthropic.claude-sonnet-5-5"], opusModel: "", sonnetModel: "", haikuModel: "", smallFastModel: "" },
      },
    ];
    fixture.bots = [];
    const html = renderToStaticMarkup(createElement(EnginesSettings));
    expect(html).toContain("data-claude-bedrock-endpoints");
    expect(html).toContain('data-claude-bedrock="claude-bedrock-1"');
  });

  it("offers fx login rather than reinstall when fx is installed and signed out", () => {
    vi.stubGlobal("window", { ogb: { platform: "linux", remoteClient: { active: false } } });
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.instances = [{
      instanceId: "fx",
      driverKind: "fxAgent",
      displayName: "fx",
      access: "custom",
      cliDefault: "fx",
      models: { default: "agent-default", options: [{ id: "agent-default", label: "fx default", custom: true }] },
      install: {
        platform: "linux",
        command: {
          darwin: "curl -fsSL https://fx.sh/setup.sh | bash",
          linux: "curl -fsSL https://fx.sh/setup.sh | bash",
        },
        docsUrl: "https://github.com/vercel-labs/fx",
        signInCommand: "fx login",
      },
      snapshot: { state: "available", version: "0.0.21", authenticated: false },
    }];
    fixture.bots = [];
    const html = renderToStaticMarkup(createElement(EnginesSettings));
    expect(html).toContain("fx login");
    expect(html).not.toContain("fx.sh/setup.sh");
    expect(html).not.toContain("No cloud sign-in required.");
  });

  it("shows recheck rather than the installer in Settings and NoEngines when fx is unverified", () => {
    vi.stubGlobal("window", { ogb: { platform: "linux", remoteClient: { active: false } } });
    vi.stubGlobal("navigator", { userAgent: "Linux" });
    fixture.instances = [{
      instanceId: "fx",
      driverKind: "fxAgent",
      displayName: "fx",
      access: "custom",
      cliDefault: "fx",
      models: { default: "agent-default", options: [{ id: "agent-default", label: "fx default", custom: true }] },
      install: {
        platform: "linux",
        command: {
          darwin: "curl -fsSL https://fx.sh/setup.sh | bash",
          linux: "curl -fsSL https://fx.sh/setup.sh | bash",
        },
        docsUrl: "https://github.com/vercel-labs/fx",
        signInCommand: "fx login",
      },
      snapshot: heldSnapshot(undefined, { state: "unavailable", busy: true }, () => true),
    }];
    fixture.bots = [];
    for (const view of [EnginesSettings, NoEngines]) {
      const html = renderToStaticMarkup(createElement(view));
      expect(html).toContain("Check again");
      expect(html).not.toContain("fx.sh/setup.sh");
      expect(html).not.toContain("fx login");
    }
  });
});
