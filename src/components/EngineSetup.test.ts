import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { EngineSetup, EngineUpdateNotice, installCommandFor, needsCli, needsSignIn, needsVerifiedAuth, unverifiedInstall } from "./EngineSetup";
import { heldSnapshot } from "../../server/harness/probe-hold";
import { engineStatus } from "./ModelPickerFull";
import { StoreProvider, type AppState, type InstanceInfo } from "@/state/store";
import { StoreSourceContext, type StoreSource } from "@/state/store-context";

afterEach(() => vi.unstubAllGlobals());

it("chooses the server installer when the client OS differs (remote or browser)", () => {
  vi.stubGlobal("window", { ogb: { platform: "win32", remoteClient: { active: true }, openInstallTerminal: async () => true } });
  expect(installCommandFor({ platform: "linux", command: { linux: "linux-install", win32: "windows-install" } })).toBe("linux-install");
  vi.stubGlobal("window", { ogb: { platform: "win32" } });
  expect(installCommandFor({ platform: "linux", command: { linux: "linux-install", win32: "windows-install" } })).toBe("linux-install");
  expect(installCommandFor({ platform: "linux", command: { win32: "windows-only" } })).toBeNull();
});

it("chooses the Windows installer on a local Windows desktop when the server is Windows too", () => {
  vi.stubGlobal("window", {
    ogb: { platform: "win32", remoteClient: { active: false }, openInstallTerminal: async () => true },
  });
  expect(installCommandFor({
    platform: "win32",
    command: {
      darwin: "curl -fsSL https://cli.devin.ai/install.sh | bash",
      linux: "curl -fsSL https://cli.devin.ai/install.sh | bash",
      win32: "powershell -NoProfile -ExecutionPolicy Bypass -Command \"irm https://static.devin.ai/cli/setup.ps1 | iex\"",
    },
  })).toContain("setup.ps1");
  expect(installCommandFor({
    platform: "win32",
    command: { darwin: "curl", linux: "curl", win32: "powershell-install" },
  })).toBe("powershell-install");
});

function instance(snapshot: InstanceInfo["snapshot"]): InstanceInfo {
  return {
    instanceId: "kimi",
    driverKind: "kimiAgent",
    displayName: "Kimi",
    models: { default: "kimi-code/k3", options: [] },
    snapshot,
  };
}

describe("needsCli / needsSignIn", () => {
  it("treats a missing binary as a CLI install, not a sign-in", () => {
    const missing = instance({ state: "unavailable", reason: "`kimi` CLI not found" });
    expect(needsCli(missing)).toBe(true);
    expect(needsSignIn(missing)).toBe(false);
  });

  it("lets Custom inject run when the CLI is installed but unsigned-in", () => {
    const unsigned = instance({ state: "available", authenticated: false, version: "0.36.1" });
    expect(needsCli(unsigned)).toBe(false);
    expect(needsSignIn(unsigned)).toBe(true);
  });

  it("is ready for inject when the CLI is present", () => {
    const ready = instance({ state: "available", authenticated: true, version: "0.36.1" });
    expect(needsCli(ready)).toBe(false);
    expect(needsSignIn(ready)).toBe(false);
  });
});

describe("managed engine setup errors", () => {
  function managed(snapshot: InstanceInfo["snapshot"]): InstanceInfo {
    return {
      ...instance(snapshot),
      instanceId: "antigravity",
      driverKind: "antigravityAgent",
      displayName: "Antigravity",
      install: { managed: { label: "Install official Antigravity", downloadBytes: 1024 } },
    };
  }

  function render(engine: InstanceInfo): string {
    vi.stubGlobal("window", { ogb: { platform: "darwin" } });
    return renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: engine })));
  }

  it("shows profile failures without claiming the runtime is missing", () => {
    const reason = "Cannot write Antigravity profile settings (EACCES).";
    const engine = managed({ state: "unavailable", reason });
    const markup = render(engine);
    expect(markup).toContain(reason);
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("Install Google Antigravity CLI");
    expect(engineStatus(engine)).toBe("Setup required");
    expect(markup).not.toMatch(/CLI not found|Not installed/);
  });

  it("preserves the installed engine's sign-in flow", () => {
    const engine = managed({ state: "available", authenticated: false, version: "1.1.1" });
    const markup = render(engine);
    expect(engineStatus(engine)).toBe("Sign-in required");
    expect(markup).toContain("Sign in with Google");
    expect(markup).not.toContain("Install Google Antigravity CLI");
  });
});

describe("engines set up with a key in Settings", () => {
  it("opens Settings → API keys instead of offering a terminal command", () => {
    vi.stubGlobal("window", { ogb: { platform: "darwin" } });
    const engine: InstanceInfo = {
      ...instance({ state: "unavailable", reason: "No API key — open Settings → API keys." }),
      instanceId: "openaiCompat",
      driverKind: "openai-compat",
      displayName: "Other (OpenAI-compatible)",
      install: { docsUrl: "https://openrouter.ai/keys", settings: "connections" },
    };
    const markup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: engine })));
    expect(markup).toContain("Other (OpenAI-compatible) needs an API key");
    expect(markup).toContain("Open AI › Other services");
    expect(markup).not.toContain("Open install in Terminal");
    expect(markup).not.toContain("config.json");
  });

  it("still offers the install when a key engine's own CLI is missing, and the key once it is installed", () => {
    vi.stubGlobal("window", { ogb: { platform: "darwin" } });
    const dsh = (snapshot: InstanceInfo["snapshot"]): InstanceInfo => ({
      ...instance(snapshot),
      instanceId: "deepseek",
      driverKind: "deepseekAgent",
      displayName: "DeepSeek Harness",
      install: {
        command: { linux: "npm install -g @deepseek-ai/dsh", darwin: "npm install -g @deepseek-ai/dsh", win32: "npm install -g @deepseek-ai/dsh" },
        docsUrl: "https://github.com/deepseek-ai/deepseek-harness",
        needsNode: true,
        settings: "connections",
      },
    });
    const missing = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: dsh({ state: "unavailable", reason: "dsh not found" }) })));
    expect(missing).toContain("npm install -g @deepseek-ai/dsh");
    expect(missing).not.toContain("needs an API key");
    const keyless = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: dsh({ state: "available", authenticated: false, version: "0.2.1" }) })));
    expect(keyless).toContain("DeepSeek Harness needs an API key");
    expect(keyless).toContain('data-key-row="deepseek"');
    expect(keyless).not.toContain("Terminal");
    // No key is saved, so nothing was rejected.
    expect(keyless).not.toContain("rejected the saved key");
  });
});

describe("install from Settings on the server", () => {
  function npmEngine(snapshot: InstanceInfo["snapshot"], server = true): InstanceInfo {
    return {
      ...instance(snapshot),
      install: {
        command: { linux: "npm install -g kimi-fixture", darwin: "npm install -g kimi-fixture", win32: "npm install -g kimi-fixture" },
        needsNode: true,
        signInCommand: "kimi login",
        ...(server ? { server: { package: "kimi-fixture" } } : {}),
      },
    };
  }
  function render(engine: InstanceInfo): string {
    vi.stubGlobal("window", { ogb: { platform: "linux" } });
    return renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: engine })));
  }

  it("offers one click on the server and keeps the terminal command behind a disclosure", () => {
    const markup = render(npmEngine({ state: "unavailable", reason: "`kimi` CLI not found" }));
    expect(markup).toContain("Install Kimi here");
    expect(markup).toContain("as its own user");
    expect(markup).toContain("Prefer a terminal?");
    expect(markup).toContain("npm install -g kimi-fixture");
    expect(markup).not.toContain("needs");
  });

  it("keeps a quiet setup's probe reason behind Details, in plain grey, never as an alert", () => {
    vi.stubGlobal("window", { ogb: { platform: "linux" } });
    const reason = "`kimi` isn't installed, or isn't on this app's PATH.";
    const engine = npmEngine({ state: "unavailable", reason });
    const quiet = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: engine, quiet: true })));
    expect(quiet).toMatch(/<details data-engine-setup-reason="true" class="[^"]*text-ink-tertiary"><summary[^>]*>Details<\/summary><p[^>]*>`kimi` isn&#x27;t installed/);
    expect(quiet).not.toContain('role="alert"');
    expect(quiet).not.toContain("text-danger");
    expect(quiet).toContain("Install Kimi here");
    expect(render(engine)).toMatch(/role="alert" class="[^"]*text-danger">`kimi` isn&#x27;t installed/);
  });

  it("falls back to the terminal command when the server cannot install", () => {
    const markup = render(npmEngine({ state: "unavailable", reason: "`kimi` CLI not found" }, false));
    expect(markup).not.toContain("Install Kimi here");
    expect(markup).toContain("npm install -g kimi-fixture");
  });

  it("promises Check again without a restart, except for a Node.js the Windows app may not see until it starts again", () => {
    const missing = npmEngine({ state: "unavailable", reason: "`kimi` CLI not found" }, false);
    const windows = render({ ...missing, install: { ...missing.install, platform: "win32" } });
    expect(windows).toContain("quit and reopen MausBot first");
    expect(windows).not.toContain("No app restart needed");
    const found = render({ ...missing, install: { ...missing.install, platform: "win32", server: { package: "kimi-fixture" } } });
    for (const markup of [found, render({ ...missing, install: { ...missing.install, platform: "linux" } })]) {
      expect(markup).toContain("No app restart needed");
      expect(markup).not.toContain("quit and reopen");
    }
  });

  it("says Claude's Windows install command runs in PowerShell, and nothing of it elsewhere", () => {
    const claude = (platform: "win32" | "linux"): InstanceInfo => ({
      ...instance({ state: "unavailable", reason: "`claude` CLI not found" }), instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
      install: { platform, command: { linux: "curl fixture | bash", win32: "irm fixture | iex" } },
    });
    expect(render(claude("win32"))).toContain("Run this in PowerShell.");
    expect(render(claude("linux"))).not.toContain("PowerShell");
  });

  it("offers the vendor's own build on a machine without Node.js, and drops the Node.js line", () => {
    const opencode = (server?: NonNullable<InstanceInfo["install"]>["server"]): InstanceInfo => ({
      ...instance({ state: "unavailable", reason: "`opencode` CLI not found" }),
      instanceId: "opencode",
      driverKind: "opencodeGo",
      displayName: "OpenCode",
      install: {
        command: { linux: "npm install -g opencode-ai", darwin: "npm install -g opencode-ai", win32: "npm install -g opencode-ai" },
        needsNode: true,
        ...(server ? { server } : {}),
      },
    });
    const standalone = render(opencode({ standalone: { version: "1.19.4", downloadBytes: 79_667_571 } }));
    expect(standalone).toContain("Install OpenCode here");
    expect(standalone).not.toContain("Requires Node.js");
    // No npm on the server, so no npm command to paste into a terminal.
    expect(standalone).not.toContain("npm install -g opencode-ai");
    // Decimal megabytes, as macOS and Windows show file sizes: 79,667,571 bytes is about 80 MB.
    expect(standalone).toContain("About 80 MB download");
    expect(render(opencode({ standalone: { version: "1.19.4", downloadBytes: 64_291_659 } }))).toContain("About 64 MB download");
    const withNpm = render(opencode({ standalone: { version: "1.19.4", downloadBytes: 79_667_571 }, package: "opencode-ai" }));
    expect(withNpm).toContain("Prefer a terminal?");
    expect(withNpm).toContain("npm install -g opencode-ai");
    const neither = render(opencode());
    expect(neither).not.toContain("Install OpenCode here");
    expect(neither).toContain("Requires Node.js");
  });

  it("finishes the app's own signed-out copy in the app, never in a terminal", () => {
    const appCopy = (snapshot: InstanceInfo["snapshot"]): InstanceInfo => ({
      ...instance(snapshot),
      instanceId: "opencodeGo",
      driverKind: "opencodeGo",
      displayName: "OpenCode",
      install: {
        command: { linux: "npm install -g opencode-ai", darwin: "npm install -g opencode-ai", win32: "npm install -g opencode-ai" },
        needsNode: true,
        docsUrl: "https://opencode.ai/docs/",
        server: { standalone: { version: "1.19.4", downloadBytes: 64_291_659 } },
        appCopy: true,
      },
    });
    const markup = render(appCopy({ state: "available", authenticated: false, version: "1.19.4" }));
    expect(markup).toContain("OpenCode is installed");
    expect(markup).toContain("free models");
    expect(markup).toContain("Open AI › Other services");
    expect(markup).toContain("Check again");
    for (const line of ["Terminal", "terminal", "one-line installer", "npm install", "Install and sign in on the computer", "Sign in to OpenCode"]) {
      expect(markup).not.toContain(line);
    }
    // A remote client's Settings has no keys, so it names the computer instead of offering the button.
    vi.stubGlobal("window", { ogb: { platform: "linux", remoteClient: { active: true } } });
    const remote = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: appCopy({ state: "available", authenticated: false, version: "1.19.4" }) })));
    expect(remote).toContain("on the computer running MausBot");
    expect(remote).not.toContain("Open AI › Other services");
    // Missing or broken, the app's copy is installed again from here.
    expect(render(appCopy({ state: "unavailable", reason: "`opencode` version check failed." }))).toContain("Install OpenCode here");
  });

  it("never offers an install when only sign-in is missing", () => {
    const markup = render(npmEngine({ state: "available", authenticated: false, version: "1.0.0" }));
    expect(markup).not.toContain("Install Kimi here");
    expect(markup).toContain("kimi login");
  });

  it("turns the update notice into a button when the server can update", () => {
    const update = { title: "Kimi update available", message: "Newer models need it.", command: "npm install -g kimi-fixture@latest" };
    vi.stubGlobal("window", { ogb: { platform: "linux" } });
    const withServer = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineUpdateNotice, { update, instance: npmEngine({ state: "available", authenticated: true }) })));
    expect(withServer).toContain("Update Kimi here");
    expect(withServer).toContain("Prefer a terminal?");
    const without = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineUpdateNotice, { update, instance: npmEngine({ state: "available", authenticated: true }, false) })));
    expect(without).not.toContain("Update Kimi here");
    expect(without).toContain("npm install -g kimi-fixture@latest");
  });
});

describe("server device-code sign-in", () => {
  it("offers the distinct ChatGPT plan connection without the legacy Codex command", () => {
    vi.stubGlobal("window", { ogb: { platform: "linux" } });
    const engine: InstanceInfo = {
      ...instance({ state: "available", authenticated: false, chatgptPlan: true }),
      instanceId: "chatgpt", displayName: "ChatGPT plan", driverKind: "codex",
      authentication: { method: "browser-pkce" }, install: { signInCommand: "codex login" },
    };
    const markup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: engine })));
    expect(markup).toContain("Continue with ChatGPT");
    expect(markup).toContain("separate from MausBot Cloud and from paying with an API key");
    expect(markup).not.toContain("codex login");
    expect(markup).not.toContain("Device-code login");
  });

  it("explains unavailable hosted plan auth without offering a broken login or install", () => {
    vi.stubGlobal("window", { ogb: { platform: "linux" } });
    const engine: InstanceInfo = {
      ...instance({ state: "unavailable", authenticated: false, chatgptPlan: true, authenticationUnavailableReason: "Hosted ChatGPT plan access requires approval." }),
      instanceId: "chatgpt", displayName: "ChatGPT plan", driverKind: "codex",
      authentication: { method: "browser-pkce" }, install: { command: { linux: "npm install -g @openai/codex" }, signInCommand: "codex login" },
    };
    const markup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: engine })));
    expect(markup).toContain("Hosted ChatGPT plan access requires approval.");
    expect(markup).not.toContain("Continue with ChatGPT");
    expect(markup).not.toContain("npm install");
    expect(markup).not.toContain("codex login");
  });

  it("uses the supported browser sign-in flow instead of asking a remote user to run a command", () => {
    vi.stubGlobal("window", { ogb: { platform: "linux" } });
    const engine: InstanceInfo = {
      ...instance({ state: "available", authenticated: false }),
      instanceId: "codex",
      driverKind: "codexAgent",
      displayName: "Codex",
      authentication: { method: "device-code" },
      install: { signInCommand: "codex login" },
    };
    const markup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: engine })));
    expect(markup).toContain("Connect ChatGPT");
    expect(markup).toContain("no terminal or password sharing");
    expect(markup).not.toContain("codex login");
  });

  it("does not ask to sign in when installing a CLI for local-model injection", () => {
    vi.stubGlobal("window", { ogb: { platform: "linux" } });
    const engine: InstanceInfo = {
      ...instance({ state: "available", authenticated: false }),
      authentication: { method: "device-code" },
      install: { command: { linux: "npm install -g @openai/codex" }, signInCommand: "codex login" },
    };
    const markup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: engine, intent: "inject" })));
    expect(markup).not.toContain("Connect ChatGPT");
    expect(markup).toContain("npm install");
  });
});

describe("API-key engine setup", () => {
  function keyEngine(driverKind: string, snapshot: InstanceInfo["snapshot"]): InstanceInfo {
    return { ...instance(snapshot), instanceId: driverKind, driverKind, displayName: "Grok (API)", access: "api", install: { docsUrl: "https://console.x.ai" } };
  }
  const render = (engine: InstanceInfo, ogb: Record<string, unknown> = { platform: "darwin" }) => {
    vi.stubGlobal("window", { ogb });
    return renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: engine })));
  };

  it("takes a missing key in place, in the same key row as Settings, not in a config file", () => {
    const html = render(keyEngine("grok", { state: "unavailable", reason: "No xAI API key — open Settings → API keys." }));
    expect(html).toContain("data-engine-setup-api-key");
    expect(html).toContain("Grok (API) needs an API key");
    expect(html).toContain("Paste it here. It saves and checks itself");
    expect(html).toContain('data-key-row="xai"');
    expect(html).not.toContain("Open AI › Other services");
    expect(html).not.toContain("config.json");
  });

  it("says so in the key row when the provider rejected the saved key", () => {
    const html = render(keyEngine("grok", { state: "available", authenticated: false, reason: "The provider rejected this key." }));
    expect(html).toContain("data-engine-setup-api-key");
    expect(html).toContain("Didn&#x27;t work: The provider rejected this key.");
    expect(render(keyEngine("grok", { state: "unavailable" }))).not.toContain("rejected");
  });

  it("still sends an engine with no key row of its own to Settings → API keys", () => {
    const html = render(keyEngine("openai-compat", { state: "unavailable" }));
    expect(html).toContain("Open AI › Other services");
    expect(html).not.toContain("data-key-row");
  });

  it("has no button on a remote client, whose settings hide the keys", () => {
    const html = render(keyEngine("openai-compat", { state: "unavailable" }), { platform: "darwin", remoteClient: { active: true } });
    expect(html).toContain("on the computer running MausBot");
    expect(html).not.toContain("Open AI › Other services");
  });

  it("leaves CLI engines on their install card", () => {
    expect(render(instance({ state: "unavailable", reason: "`kimi` CLI not found" }))).not.toContain("data-engine-setup-api-key");
  });
});

describe("Ollama setup", () => {
  it("says why Ollama can't answer instead of asking for an API key", () => {
    vi.stubGlobal("window", { ogb: { platform: "darwin" } });
    const reason = "Ollama isn't running at http://127.0.0.1:11434. Open the Ollama app or run `ollama serve`.";
    const ollama: InstanceInfo = {
      instanceId: "openaiCompat", driverKind: "openai-compat", displayName: "Ollama", access: "api", serverKind: "ollama",
      models: { default: "", options: [] }, snapshot: { state: "unavailable", reason },
      install: { docsUrl: "https://openrouter.ai/keys", settings: "connections", signInCommand: "Save an OpenAI-compatible API key." },
    };
    const markup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: ollama })));
    expect(markup).toContain("Ollama isn&#x27;t running at http://127.0.0.1:11434");
    expect(markup).not.toContain("API key");
  });

  it("says it in the app's own words when the engine names the problem, with the command to run", () => {
    vi.stubGlobal("window", { ogb: { platform: "darwin" } });
    const ollama: InstanceInfo = {
      instanceId: "openaiCompat", driverKind: "openai-compat", displayName: "Ollama", access: "api", serverKind: "ollama",
      models: { default: "", options: [] },
      snapshot: { state: "unavailable", reason: "Ollama has no models yet.", ollama: { state: "no-models", url: "http://127.0.0.1:11434" } },
    };
    const markup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: ollama })));
    expect(markup).toContain('data-ollama-state="no-models"');
    expect(markup).toContain("ollama pull llama3.2");
    expect(markup).toContain("Check again");
    expect(markup).not.toContain("Ollama has no models yet.");
  });
});

describe("Claude's sign-in card", () => {
  const claude = (extra: Partial<InstanceInfo> = {}): InstanceInfo => ({
    instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", access: "subscription",
    models: { default: "sonnet", options: [] }, snapshot: { state: "available", authenticated: false, version: "2.1.0" },
    install: { command: { darwin: "x", linux: "x", win32: "x" }, signInCommand: "claude /login" }, ...extra,
  } as InstanceInfo);
  function render(engine: InstanceInfo, claudeSignIn?: "terminal" | "in-app"): string {
    vi.stubGlobal("window", { ogb: { platform: "darwin" } });
    const source: StoreSource = {
      getState: () => ({ claudeSignIn } as AppState), subscribe: () => () => {}, dispatch: () => {},
      refreshInstances: async () => {}, refreshModels: async () => {}, flushBotPatches: async () => null,
    };
    return renderToStaticMarkup(createElement(StoreProvider, null,
      createElement(StoreSourceContext.Provider, { value: source }, createElement(EngineSetup, { instance: engine, intent: "cloud" }))));
  }

  it("at the computer itself, offers Terminal and the command, with no box for a code", () => {
    const html = render(claude(), "terminal");
    expect(html).toContain("Runs Claude Code on this computer.");
    expect(html).toContain(">Sign in with Terminal</button>");
    expect(html).toContain(">claude auth login</code>");
    expect(html).toContain("Use an API key instead");
    expect(html).not.toContain("<input");
    expect(html).not.toContain("claude /login");
  });

  it("elsewhere, opens Claude's sign-in in two steps, also when the viewer's way is not known", () => {
    for (const way of ["in-app", undefined] as const) {
      const html = render(claude({ authentication: { method: "paste-code", signOut: true } }), way);
      expect(html).toContain(">Open Claude sign-in</button>");
      expect(html).toContain("This runs <code");
      expect(html).not.toContain("Sign in with Terminal");
    }
  });
});

describe("a Team Cloud member's own Claude sign-in", () => {
  it("offers the member's own sign-in in the picker, though the server sends members no install details", () => {
    vi.stubGlobal("window", { ogb: { platform: "linux" } });
    const engine: InstanceInfo = {
      ...instance({ state: "available", authenticated: false }),
      instanceId: "claude", displayName: "Claude", driverKind: "claudeAgent",
      readOnly: true, ownSignIn: true, authentication: { method: "paste-code" },
    };
    const markup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: engine })));
    expect(markup).toContain("Open Claude sign-in");
    expect(markup).not.toContain("not available on this machine");
  });

  it("still says an engine with nothing to install and no own sign-in isn't available", () => {
    vi.stubGlobal("window", { ogb: { platform: "linux" } });
    const engine: InstanceInfo = { ...instance({ state: "available", authenticated: false }), readOnly: true };
    const markup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: engine })));
    expect(markup).toContain("not available on this machine");
  });

  it("tells a pairing sign-in to open the displayed link, and keeps browser-opened copy for a local browser flow", () => {
    vi.stubGlobal("window", { ogb: { platform: "linux" } });
    const pairing: InstanceInfo = {
      ...instance({ state: "available", authenticated: false }),
      instanceId: "droid", driverKind: "droid", displayName: "Droid",
      authentication: { method: "browser-url" }, install: { signInCommand: "droid" },
    };
    const browser: InstanceInfo = {
      ...instance({ state: "available", authenticated: false }),
      instanceId: "vibe", driverKind: "mistral", displayName: "Mistral",
      authentication: { method: "browser" }, install: { signInCommand: "vibe" },
    };
    const pairingMarkup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: pairing })));
    const browserMarkup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: browser })));
    expect(pairingMarkup).toContain("Open the Droid pairing link to sign in");
    expect(pairingMarkup).not.toContain("browser that just opened");
    expect(browserMarkup).toContain("Sign in to Mistral in the browser that just opened");
    expect(browserMarkup).not.toContain("pairing link");
  });
});

describe("fx Windows install guard", () => {
  it("omits any one-line installer on win32 and points to the setup guide instead", () => {
    vi.stubGlobal("window", { ogb: { platform: "win32", remoteClient: { active: false } } });
    const fxInstall = {
      platform: "win32" as const,
      command: {
        darwin: "curl -fsSL https://fx.sh/setup.sh | bash",
        linux: "curl -fsSL https://fx.sh/setup.sh | bash",
      },
      docsUrl: "https://github.com/vercel-labs/fx",
      signInCommand: "fx login",
    };
    expect(installCommandFor(fxInstall)).toBeNull();
    const engine: InstanceInfo = {
      instanceId: "fx",
      driverKind: "fxAgent",
      displayName: "fx",
      access: "custom",
      models: { default: "agent-default", options: [{ id: "agent-default", label: "fx default", custom: true }] },
      install: fxInstall,
      snapshot: { state: "unavailable", reason: "fx requires macOS or Linux." },
    };
    const markup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: engine })));
    expect(markup).toContain("There isn’t a one-line installer for this platform");
    expect(markup).not.toContain("fx.sh/setup.sh");
    expect(markup).toContain("https://github.com/vercel-labs/fx");
  });

  it("shows fx login instead of the installer when fx is installed but signed out", () => {
    vi.stubGlobal("window", { ogb: { platform: "linux", remoteClient: { active: false } } });
    const engine: InstanceInfo = {
      instanceId: "fx",
      driverKind: "fxAgent",
      displayName: "fx",
      access: "custom",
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
    };
    const markup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: engine, intent: "inject" })));
    expect(markup).toContain("fx login");
    expect(markup).not.toContain("fx.sh/setup.sh");
    expect(markup).not.toContain("No cloud sign-in required.");
  });

  it("shows recheck instead of the installer when an installed fx CLI is still unverified", () => {
    vi.stubGlobal("window", { ogb: { platform: "linux", remoteClient: { active: false } } });
    const snapshot = heldSnapshot(undefined, { state: "unavailable", busy: true }, () => true);
    const engine: InstanceInfo = {
      instanceId: "fx",
      driverKind: "fxAgent",
      displayName: "fx",
      access: "custom",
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
      snapshot,
    };
    expect(unverifiedInstall(engine)).toBe(true);
    expect(needsVerifiedAuth(engine)).toBe(true);
    expect(engineStatus(engine)).toBe("Setup required");
    const markup = renderToStaticMarkup(createElement(StoreProvider, null, createElement(EngineSetup, { instance: engine, intent: "cloud" })));
    expect(markup).toContain("Check again");
    expect(markup).not.toContain("fx.sh/setup.sh");
    expect(markup).not.toContain("fx login");
  });
});
