import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api, StoreProvider, type Bot, type ConfigStatus } from "@/state/store";
import { BotEditorContext } from "./BotEditorContext";
import type { useBotSettingsDerived } from "./useBotSettingsDerived";

const fixture = vi.hoisted(() => ({
  dispatch: vi.fn(),
  mcpError: false,
  servers: null as null | Array<{ name: string; enabled: boolean; optIn?: boolean; bot?: string }>,
  config: null as unknown,
  instances: [] as unknown[],
  capabilities: { host: { homeDir: undefined } as { homeDir: undefined; platform?: string }, localComputer: { available: false, reasonCode: "unsupported" } },
  apps: { phase: "loading", apps: [], connectedSlugs: [] } as import("./useBotApps").BotApps,
}));
vi.mock("@/state/store-select", async (importOriginal) => (await import("@/testing/plain-store-select")).plainStoreSelect(await importOriginal()));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, config: fixture.config ?? original.initialState.config, instances: fixture.instances as typeof original.initialState.instances }, dispatch: fixture.dispatch }) };
});
// The connected-apps list (Composio accounts plus the native Email connection) is seeded per test.
vi.mock("./useBotApps", async (importOriginal) => ({
  ...await importOriginal<typeof import("./useBotApps")>(),
  useBotApps: () => fixture.apps,
}));
vi.mock("@/lib/mcp-servers", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/mcp-servers")>(),
  useMcpServers: () => ({ servers: fixture.servers, error: fixture.mcpError, refresh: vi.fn() }),
}));

// DesktopCapabilities reads window.ogb at module scope, and this suite runs in the node environment.
vi.mock("../DesktopCapabilities", () => ({
  useDesktopCapabilities: () => ({ capabilities: fixture.capabilities }),
}));

const { AccessSection } = await import("./AccessSection");

// WorkingFolder reads window.ogb?.pickFolder at render time, so window is stubbed per test.
beforeEach(() => {
  vi.stubGlobal("window", {});
  fixture.dispatch.mockReset();
  fixture.mcpError = false;
  fixture.servers = null;
  fixture.config = null;
  fixture.instances = [];
  fixture.capabilities.host = { homeDir: undefined };
  fixture.capabilities.localComputer = { available: false, reasonCode: "unsupported" };
  fixture.apps = { phase: "loading", apps: [], connectedSlugs: [] };
});
afterEach(() => vi.unstubAllGlobals());

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: "bot-1",
    threadId: "thread-1",
    name: "Scout",
    title: "Scout",
    description: "",
    notifications: false,
    color: "green",
    unread: false,
    modelSelection: { instanceId: "local", model: "test-model" },
    messages: [],
    ...overrides,
  };
}

function makeDerived(overrides: Partial<ReturnType<typeof useBotSettingsDerived>> = {}): ReturnType<typeof useBotSettingsDerived> {
  return {
    patch: vi.fn(),
    engine: undefined,
    canCoordinate: false,
    canUseConnectedApps: true,
    connectedAppsConfigured: true,
    connectedAppsEnabled: true,
    canUseBrowser: false,
    desktopBrowser: false,
    browserBlockedOnWindows: false,
    browserFeature: true,
    browserAllowed: true,
    browserEnabled: false,
    browserSelectable: false,
    browserDisabledReason: "The built-in browser needs the OpenMausBot desktop app",
    sectionName: "General",
    currentChief: undefined,
    botRoutines: [],
    activeBotRoutines: 0,
    localSelectable: false,
    localDisabledReason: null,
    activeState: "idle",
    mascotMotion: null,
    ...overrides,
  } as ReturnType<typeof useBotSettingsDerived>;
}

function render(bot: Bot, derived = makeDerived()) {
  return renderToStaticMarkup(
    createElement(StoreProvider, null, createElement(AccessSection, { bot, derived })),
  );
}

describe("owner tool selection status", () => {
  it("distinguishes the legacy catalog from an explicit no-tools selection", () => {
    expect(render(makeBot())).toContain("All current tools");
    const empty = render(makeBot({ toolScope: { allow: [] } } as Partial<Bot>));
    expect(empty).toContain("No tools selected");
    expect(empty).not.toContain("All current tools</p>");
    expect(empty).toContain("Existing approvals still apply");
  });

  it("shows corrupt saved restrictions as a blocked setup, never all tools", () => {
    const corrupt = render(makeBot({ toolScope: { allow: "native:*" } } as unknown as Partial<Bot>));
    expect(corrupt).toContain("This bot&#x27;s saved tool selection is damaged, so the bot can&#x27;t start. Choose its tools again to fix it.");
    expect(corrupt).toContain('role="alert"');
  });

  it("explains native restrictions that the selected engine cannot enforce", () => {
    const engine = { driverKind: "codex" } as NonNullable<ReturnType<typeof useBotSettingsDerived>["engine"]>;
    const markup = render(makeBot({ toolScope: { allow: ["native:read"] } } as Partial<Bot>), makeDerived({ engine }));
    expect(markup).toContain("This AI cannot limit native tools");
    expect(markup).toContain("native:*");
    expect(markup).toContain("will stop before sending a prompt");
  });

  it("warns only for what an engine that excludes native tools by name cannot do", () => {
    const engine = { driverKind: "claudeAgent" } as NonNullable<ReturnType<typeof useBotSettingsDerived>["engine"]>;
    const named = render(makeBot({ toolScope: { allow: ["native:*"], deny: ["native:GenerateImage"] } } as Partial<Bot>), makeDerived({ engine }));
    expect(named).not.toContain("will stop before sending a prompt");
    const narrowed = render(makeBot({ toolScope: { allow: ["native:read"] } } as Partial<Bot>), makeDerived({ engine }));
    expect(narrowed).toContain("This AI can only exclude native tools by name");
    expect(narrowed).toContain("will stop before sending a prompt");
  });

  it("warns for an exclusion that engine would read as a rule rather than a tool", () => {
    const engine = { driverKind: "claudeAgent" } as NonNullable<ReturnType<typeof useBotSettingsDerived>["engine"]>;
    const markup = render(makeBot({ toolScope: { deny: ["native:Bash(git status)"] } } as Partial<Bot>), makeDerived({ engine }));
    expect(markup).toContain("Remove everything after the name");
    expect(markup).toContain("will stop before sending a prompt");
  });

  it("keeps the selection editor open while a task is active and says when a change applies", () => {
    const markup = render(makeBot({ busy: true }));
    expect(markup).not.toContain('aria-label="Tool selection" disabled=""');
    expect(markup).toContain("This bot is working. Added access applies from its next turn; removed access may stop sooner.");
    expect(render(makeBot())).not.toContain("Added access applies from its next turn");
  });
});

describe("AccessSection always-allowed list", () => {
  it("keeps per-bot MCP changes open while a task is active and says when they apply", () => {
    fixture.servers = [{ name: "notes", enabled: true }, { name: "offline", enabled: false }];
    const markup = render(makeBot({ busy: true, mcpServers: ["notes"] }));
    expect(markup).not.toContain('disabled="" aria-label="Let this bot use notes"');
    expect(markup).toContain('disabled="" aria-label="Let this bot use offline"');
    expect(markup).not.toMatch(/<button type="button" disabled=""[^>]*>Use every enabled server<\/button>/);
    expect(markup).toContain(">Use every enabled server</button>");
    expect(markup).toContain("Added access applies from its next turn");
    expect(markup).toContain("Individual tool approvals depend on the model provider and approval mode.");
    const idle = render(makeBot({ mcpServers: ["notes"] }));
    expect(idle).not.toContain('disabled="" aria-label="Let this bot use notes"');
    expect(idle).toContain('disabled="" aria-label="Let this bot use offline"');
    expect(idle).not.toContain("Added access applies from its next turn");
  });

  it("marks a selected-only server, ticks it as a grant for a bot on every server, and words the way back to every server", () => {
    fixture.servers = [{ name: "notes", enabled: true }, { name: "vinted", enabled: true, optIn: true }];
    const bare = render(makeBot());
    expect(bare).toContain("Selected bots only");
    expect(bare).toMatch(/aria-label="Let this bot use notes"[^>]*aria-checked="true"/);
    expect(bare).toMatch(/aria-label="Let this bot use vinted"[^>]*aria-checked="false"/);
    const granted = render(makeBot({ mcpOptIns: ["vinted"] } as Partial<Bot>));
    expect(granted).toMatch(/aria-label="Let this bot use vinted"[^>]*aria-checked="true"/);
    const listed = render(makeBot({ mcpServers: ["notes"] }));
    expect(listed).toContain(">Use every enabled server, plus the selected-only ones ticked here</button>");
    fixture.servers = [{ name: "notes", enabled: true }];
    expect(render(makeBot({ mcpServers: ["notes"] }))).toContain(">Use every enabled server</button>");
    expect(render(makeBot())).not.toContain("Selected bots only");
  });

  it("opens the established app connection flow without authorizing a second way", () => {
    let tree!: ReturnType<typeof AccessSection>;
    function Capture() { tree = AccessSection({ bot: makeBot(), derived: makeDerived() }); return tree; }
    renderToStaticMarkup(createElement(StoreProvider, null, createElement(Capture)));
    type Node = ReactElement<{ children?: ReactNode; onClick?: () => void }>;
    const nodes = (value: ReactNode): Node[] => {
      if (!isValidElement(value)) return [];
      const node = value as Node;
      return [node, ...Children.toArray(node.props.children).flatMap(nodes)];
    };
    const connect = nodes(tree).find((node) => node.type === "button" && renderToStaticMarkup(node).includes("Connect an app"))!;
    connect.props.onClick!();
    expect(fixture.dispatch.mock.calls).toEqual([
      [{ type: "toggleSettings", open: false }],
      [{ type: "togglePlugins", open: true, surface: "apps" }],
    ]);
  });

  it("offers a retry instead of a permanent MCP loading state after a read failure", () => {
    fixture.mcpError = true;
    fixture.servers = [{ name: "notes", enabled: true }];
    const markup = render(makeBot());
    expect(markup).toContain("Could not refresh MCP servers.");
    expect(markup).toContain("Retry");
    expect(markup).toContain('role="alert"');
    expect(markup).toContain('disabled="" aria-label="Let this bot use notes"');
  });

  it("shows a placeholder when nothing is standing yet", () => {
    const markup = render(makeBot());
    expect(markup).toContain("Nothing standing yet.");
  });

  it("lists each always-allowed entry with a Remove button", () => {
    const markup = render(makeBot({ alwaysAllow: ["shell.run", "fs.write"] }));
    expect(markup).toContain("shell.run");
    expect(markup).toContain("fs.write");
    expect(markup).toContain('aria-label="Remove shell.run from always allowed"');
    expect(markup).toContain('aria-label="Remove fs.write from always allowed"');
    expect(markup).not.toContain("Nothing standing yet.");
  });

  it("shows a saved tool grant in words and in full, with the AI's name, and removes it by that name", () => {
    fixture.instances = [{ instanceId: "openrouter", displayName: "OpenRouter" }];
    const key = "provider-tool:openrouter:composio:COMPOSIO_MULTI_EXECUTE_TOOL:486d62ab5c1c4cd1";
    const markup = render(makeBot({ alwaysAllow: [key] }));
    expect(markup).toContain("Multi execute tool");
    expect(markup).toContain("composio · OpenRouter");
    expect(markup).toContain(key);
    expect(markup).toContain('aria-label="Remove Multi execute tool (composio · OpenRouter, openrouter, COMPOSIO_MULTI_EXECUTE_TOOL, 486d62ab) from always allowed"');
  });
});

describe("AccessSection Works on", () => {
  type Node = ReactElement<{ children?: ReactNode; onClick?: () => void; [key: string]: unknown }>;
  const nodes = (value: ReactNode): Node[] => {
    if (!isValidElement(value)) return [];
    const node = value as Node;
    return [node, ...Children.toArray(node.props.children).flatMap(nodes)];
  };

  it("is one line and the way to the Computer panel, where the place is chosen", () => {
    const markup = render(makeBot());
    expect(markup).toContain("Where Scout works: Chooses for you");
    expect(markup).toContain("Open the Screen panel");
    expect([...markup.matchAll(/>(Auto|Cloud|Local VM|This computer|Browser|Off)<\/button>/g)]).toEqual([]);
    expect(render(makeBot({ computer: "off" }))).toContain("Where Scout works: No screen");

    let tree!: ReturnType<typeof AccessSection>;
    function Capture() { tree = AccessSection({ bot: makeBot(), derived: makeDerived() }); return tree; }
    renderToStaticMarkup(createElement(StoreProvider, null, createElement(Capture)));
    const open = nodes(tree).find((node) => node.type === "button" && renderToStaticMarkup(node).includes("Open the Screen panel"))!;
    open.props.onClick!();
    expect(fixture.dispatch.mock.calls).toEqual([
      [{ type: "toggleSettings", open: false }],
      [{ type: "toggleComputer", open: true }],
    ]);
  });

  it("offers the place itself in a bot not made yet, which has no Screen panel to open", () => {
    const derived = makeDerived();
    const draft = (bot: Bot) => {
      let tree!: ReturnType<typeof AccessSection>;
      function Capture() { tree = AccessSection({ bot, derived }); return tree; }
      const editor = createElement(BotEditorContext.Provider, { value: { request: api, draft: true } }, createElement(Capture));
      return { html: renderToStaticMarkup(createElement(StoreProvider, null, editor)), tree };
    };
    const { html } = draft(makeBot({ name: "" }));
    expect(html).not.toContain("Open the Screen panel");
    expect(html).not.toContain("Auto cloud preference");
    expect(html).toContain("Works on");
    expect(html).toContain("Cloud desktop");
    expect(html).toMatch(/aria-pressed="true"[^>]*>.*?Auto/);

    fixture.config = { box: { configured: true } } as Partial<ConfigStatus>;
    const chosen = draft(makeBot({ computer: "cloud" }));
    expect(chosen.html).toMatch(/<button[^>]*aria-pressed="true"[^>]*>(?:(?!<\/button>).)*?Cloud desktop/);
    expect(chosen.html).toContain("Cloud backend");

    const picker = nodes(chosen.tree).find((node) => (node.type as { name?: string }).name === "DraftWorksOn")!;
    let rendered: ReactNode = null;
    function Picker() { rendered = (picker.type as (props: unknown) => ReactNode)(picker.props); return rendered; }
    renderToStaticMarkup(createElement(StoreProvider, null, createElement(Picker)));
    const grid = nodes(rendered).find((node) => (node.type as { name?: string }).name === "WorksOnGrid")!;
    const options = grid.props.options as Array<{ mode: string | null; disabled: boolean; view: { line: string } }>;
    const local = options.find((option) => option.mode === "local")!;
    expect(local.disabled).toBe(true);
    expect(renderToStaticMarkup(grid).replaceAll("&#x27;", "'")).toContain(local.view.line);

    const select = grid.props.onSelect as (mode: string | null) => void;
    select("browser");
    select(null);
    expect(vi.mocked(derived.patch).mock.calls).toEqual([[{ computer: "browser", browser: true }], [{ computer: null }]]);
  });

  it("says on a selectable tile of a bot not made yet what stands in its way, with no name to borrow", () => {
    fixture.config = { box: { configured: true } } as Partial<ConfigStatus>;
    fixture.instances = [{ instanceId: "local", capabilities: { computerMcp: true } }];
    fixture.capabilities.host = { homeDir: undefined, platform: "darwin" };
    let tree!: ReturnType<typeof AccessSection>;
    function Capture() { tree = AccessSection({ bot, derived: makeDerived() }); return tree; }
    const bot = makeBot({ name: "", toolScope: { deny: ["mcp:computer:*"] } } as Partial<Bot>);
    renderToStaticMarkup(createElement(StoreProvider, null, createElement(BotEditorContext.Provider, { value: { request: api, draft: true } }, createElement(Capture))));
    const picker = nodes(tree).find((node) => (node.type as { name?: string }).name === "DraftWorksOn")!;
    let rendered: ReactNode = null;
    function Picker() { rendered = (picker.type as (props: unknown) => ReactNode)(picker.props); return rendered; }
    renderToStaticMarkup(createElement(StoreProvider, null, createElement(Picker)));
    const grid = nodes(rendered).find((node) => (node.type as { name?: string }).name === "WorksOnGrid")!;
    const options = grid.props.options as Array<{ mode: string | null; disabled: boolean; note?: string }>;
    const of = (mode: string) => options.find((option) => option.mode === mode)!;
    expect(of("cloud")).toMatchObject({ disabled: false, note: "What New bot can use doesn't include a desktop." });
    expect(of("local").disabled).toBe(false);
    expect(of("local").note).toBeTruthy();
    const html = renderToStaticMarkup(grid).replaceAll("&#x27;", "'").replaceAll("&amp;", "&");
    expect(html).toContain(of("cloud").note);
    expect(html).toContain(of("local").note);
  });


  it("leaves This computer out of a bot not made yet on another server's page, and shows Auto in its place", () => {
    fixture.capabilities.localComputer = { available: false, reasonCode: "remote-server" };
    let tree!: ReturnType<typeof AccessSection>;
    function Capture() { tree = AccessSection({ bot: makeBot({ computer: "local" }), derived: makeDerived() }); return tree; }
    const html = renderToStaticMarkup(createElement(StoreProvider, null, createElement(BotEditorContext.Provider, { value: { request: api, draft: true } }, createElement(Capture))));
    expect(html).not.toContain("This computer");
    expect(html).toMatch(/<button[^>]*aria-pressed="true"[^>]*>(?:(?!<\/button>).)*?Auto/);
  });

  it("hides the Boat or VPS choice on My Cloud, whose cloud computers are the plan's", () => {
    expect(render(makeBot())).toContain("Cloud backend");
    fixture.config = { cloudHome: true } as Partial<ConfigStatus>;
    expect(render(makeBot())).not.toContain("Cloud backend");
    expect(render(makeBot({ computer: "cloud" }))).not.toContain("Boat");
  });
});

describe("Research (treg) card", () => {
  type Node = ReactElement<{ children?: ReactNode; [key: string]: unknown }>;
  const nodes = (value: ReactNode): Node[] => {
    if (!isValidElement(value)) return [];
    const node = value as Node;
    return [node, ...Children.toArray(node.props.children).flatMap(nodes)];
  };
  const SWITCH = 'aria-label="Let this bot use research"';
  const capture = (bot: Bot, derived = makeDerived()) => {
    let tree!: ReturnType<typeof AccessSection>;
    function Capture() { tree = AccessSection({ bot, derived }); return tree; }
    renderToStaticMarkup(createElement(StoreProvider, null, createElement(Capture)));
    const card = nodes(tree).find((node) => (node.type as { name?: string }).name === "ResearchCard")!;
    // The card's own hooks run inside a render of their own.
    let rendered: ReactNode = null;
    function Card() { rendered = (card.type as (props: unknown) => ReactNode)(card.props); return rendered; }
    renderToStaticMarkup(createElement(StoreProvider, null, createElement(Card)));
    return { derived, card: nodes(rendered) };
  };

  it("with neither a treg key nor a plan, asks for a treg key, opens API keys, and offers no switch", () => {
    fixture.config = { xResearch: { included: false }, treg: { configured: false } } as Partial<ConfigStatus>;
    const html = render(makeBot());
    expect(html).toContain("Add your treg key in Settings → AI → Other services to let bots research X, companies, people and more.");
    expect(html).toMatch(new RegExp(`${SWITCH}[^>]* disabled=""`));
    expect(html).toMatch(new RegExp(`${SWITCH}[^>]*aria-checked="false"`));
    const open = capture(makeBot()).card.find((node) => node.type === "button" && typeof node.props.onClick === "function")!;
    (open.props.onClick as () => void)();
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "connections" });
  });

  it("is on by default for every bot with the person's own treg key, and says it bills their treg balance", () => {
    fixture.config = { xResearch: { included: false }, treg: { configured: true } } as Partial<ConfigStatus>;
    const html = render(makeBot());
    expect(html).toMatch(new RegExp(`${SWITCH}[^>]*aria-checked="true"`));
    expect(html).not.toMatch(new RegExp(`${SWITCH}[^>]* disabled=""`));
    expect(html).toContain("through your treg key. Calls are billed to your treg balance.");
    expect(html).not.toContain("Open AI › Other services");
  });

  it("is on by default with a Cloud plan, and turns off for one bot with one patch", () => {
    fixture.config = { xResearch: { included: true } } as Partial<ConfigStatus>;
    expect(render(makeBot())).toContain("Included with your MausBot Cloud plan");
    const { card, derived } = capture(makeBot());
    const toggle = card.find((node) => node.props["aria-label"] === "Let this bot use research")!;
    (toggle.props.onClick as () => void)();
    expect(derived.patch).toHaveBeenCalledWith({ xResearch: false });
    const off = render(makeBot({ xResearch: false }));
    expect(off).toMatch(new RegExp(`${SWITCH}[^>]*aria-checked="false"`));
    expect(off).toContain("Off for this bot.");
  });

  it("is not offered while a new bot or the New bot defaults are being drafted", async () => {
    fixture.config = { xResearch: { included: true } } as Partial<ConfigStatus>;
    const { BotEditorContext } = await import("./BotEditorContext");
    const { api } = await import("@/state/store");
    const html = renderToStaticMarkup(createElement(StoreProvider, null,
      createElement(BotEditorContext.Provider, { value: { request: api, draft: true } }, createElement(AccessSection, { bot: makeBot(), derived: makeDerived() }))));
    expect(html).not.toContain("Let this bot use research");
  });
});

describe("a VPS bot's own server", () => {
  it("is offered on a saved VPS bot beside the default, and never while a new bot or the New bot defaults are drafted", async () => {
    fixture.config = { vps: { configured: true, sshAlias: "production-vps" } } as Partial<ConfigStatus>;
    const vpsBot = makeBot({ computer: "cloud", cloudBackend: "vps", vpsAlias: "alpha-vps" });
    const saved = render(vpsBot);
    expect(saved).toContain("Server (SSH alias)");
    expect(saved).toContain("Leave empty to use production-vps from Settings → AI → Other services.");
    expect(saved).toContain('value="alpha-vps"');
    expect(render(makeBot({ computer: "cloud", cloudBackend: "box" }))).not.toContain("Server (SSH alias)");
    const { BotEditorContext } = await import("./BotEditorContext");
    const { api } = await import("@/state/store");
    const drafted = renderToStaticMarkup(createElement(StoreProvider, null,
      createElement(BotEditorContext.Provider, { value: { request: api, draft: true } }, createElement(AccessSection, { bot: vpsBot, derived: makeDerived() }))));
    expect(drafted).toContain("Self-hosted VPS");
    expect(drafted).not.toContain("Server (SSH alias)");
  });
});

describe("AccessSection Record browser steps", () => {
  type Node = ReactElement<{ children?: ReactNode; [key: string]: unknown }>;
  const nodes = (value: ReactNode): Node[] => {
    if (!isValidElement(value)) return [];
    const node = value as Node;
    return [node, ...Children.toArray(node.props.children).flatMap(nodes)];
  };
  const browserOn = () => makeDerived({ browserEnabled: true, desktopBrowser: true, canUseBrowser: true });

  it("explains how to prevent reopening only when browser access is on", () => {
    const hint = "This bot can reopen the browser after you close it. To prevent that, stop any active turn and turn off this switch.";
    expect(render(makeBot(), browserOn())).toContain(hint);
    expect(render(makeBot(), makeDerived({ desktopBrowser: true, canUseBrowser: true, browserAllowed: false }))).not.toContain(hint);
    expect(render(makeBot(), { ...browserOn(), canUseBrowser: false })).not.toContain(hint);
    expect(render(makeBot({ computer: "off" }), browserOn())).not.toContain(hint);
  });

  it("asks for the browser first, then says what it saves and for how long, with no prompt", () => {
    expect(render(makeBot())).toContain("Turn on the browser first.");
    expect(render(makeBot(), browserOn())).toContain("Browser steps are not saved.");
    const on = render(makeBot({ recordBrowserSteps: true }), browserOn());
    expect(on).toContain("Saves a screenshot and a short note of each click, typing and page change");
    expect(on).toContain("Kept with this conversation for 30 days.");
    expect(on).toContain('aria-label="Record browser steps"');
  });

  it("turns it on with one bot patch", () => {
    const derived = browserOn();
    let tree!: ReturnType<typeof AccessSection>;
    function Capture() { tree = AccessSection({ bot: makeBot(), derived }); return tree; }
    renderToStaticMarkup(createElement(StoreProvider, null, createElement(Capture)));
    const row = nodes(tree).find((node) => typeof node.props.onChange === "function" && "browserOn" in node.props)!;
    (row.props.onChange as (on: boolean) => void)(true);
    expect(derived.patch).toHaveBeenCalledWith({ recordBrowserSteps: true });
  });

  it("says the screenshots show the person's own Chrome when the bot uses it", () => {
    fixture.config = { browserEngine: { myChrome: true }, browserProfiles: [{ id: "mine", browser: "chrome" }] } as unknown as Partial<ConfigStatus>;
    expect(render(makeBot({ recordBrowserSteps: true, browserProfile: "mine" }), browserOn())).toContain("This bot uses your own Chrome, so the screenshots show your Chrome.");
    expect(render(makeBot({ recordBrowserSteps: true }), browserOn())).not.toContain("your own Chrome");
  });
});

describe("AccessSection per-app scopes", () => {
  const app = (slug: string, label: string) => ({ slug, label, blurb: "", card: { logo: null, domain: null, label }, scope: "write" as const });

  it("lists Email by name next to the Composio apps once the server reports a mailbox connected", () => {
    fixture.apps = { phase: "ready", connectedSlugs: ["email", "gmail"], apps: [app("email", "Email"), app("gmail", "Gmail")] };
    const html = render(makeBot({ connectorScopes: { apps: { gmail: "write" } } }));
    expect(html).toContain('aria-label="email access"');
    expect(html).toMatch(/<span class="min-w-0 text-\[13px\] text-ink">Email</);
    expect(html).not.toContain("not connected");
  });

  it("shows no scope rows until the account list is known", () => {
    const html = render(makeBot({ connectorScopes: { apps: { gmail: "write" } } }));
    expect(html).not.toContain("Limit this bot to specific apps");
  });
});

describe("AccessSection parts", () => {
  it("renders only the cards a page asks for, and every card without parts", () => {
    fixture.servers = [{ name: "notes", enabled: true }];
    const full = render(makeBot());
    for (const text of ["Where Scout works", "Working folder", "Connected apps", "Let this bot use notes", "Browser", "Webhooks", "Always allowed"]) {
      expect(full).toContain(text);
    }
    const mcp = renderToStaticMarkup(createElement(StoreProvider, null, createElement(AccessSection, { bot: makeBot(), derived: makeDerived(), parts: ["mcp"] })));
    expect(mcp).toContain("Let this bot use notes");
    for (const text of ["Where Scout works", "Working folder", "Connected apps", "Webhooks", "Always allowed"]) expect(mcp).not.toContain(text);
    const folder = renderToStaticMarkup(createElement(StoreProvider, null, createElement(AccessSection, { bot: makeBot(), derived: makeDerived(), parts: ["folder"] })));
    expect(folder).toContain("Working folder");
    expect(folder).not.toContain("Let this bot use notes");
  });
});

describe("working folder note", () => {
  const folderCard = (bot: Bot) => renderToStaticMarkup(createElement(StoreProvider, null, createElement(AccessSection, { bot, derived: makeDerived(), parts: ["folder"] })));
  const inFolder = (cwd: string | null, botCwd?: string) => makeBot({ ...(botCwd ? { cwd: botCwd } : {}), tasks: [{ threadId: "thread-1", cwd }] as unknown as Bot["tasks"] });

  it("calls a thread pinned only to a folder chosen for it, or to an earlier working folder, never to its own folder", () => {
    for (const own of ["/data/.openmausbot/task-workspaces/bot-1/thread-1", "C:\\Users\\Ada\\.openmausbot\\task-workspaces\\bot-1\\thread-1"]) {
      expect(folderCard(inFolder(own, "/projects/site"))).not.toContain("This task is pinned");
      expect(folderCard(inFolder(own))).not.toContain("This task is pinned");
    }
    expect(folderCard(inFolder("/projects/old", "/projects/site"))).toContain("This task is pinned to /projects/old.");
    expect(folderCard(inFolder("/projects/site", "/projects/site"))).not.toContain("This task is pinned");
  });
});

describe("working folder: Open folder", () => {
  const folderCard = (bot: Bot) => renderToStaticMarkup(createElement(StoreProvider, null, createElement(AccessSection, { bot, derived: makeDerived(), parts: ["folder"] })));
  const desktop = (ogb: object) => vi.stubGlobal("window", { ogb });

  it("is offered beside Choose on the desktop app on this computer, for a bot with a folder of its own", () => {
    desktop({ pickFolder: () => {}, openFolder: () => {} });
    expect(folderCard(makeBot({ cwd: "/projects/site" }))).toContain("Open folder");
    expect(folderCard(makeBot())).not.toContain("Open folder");
  });

  it("is left out where the folder can't be opened here", () => {
    desktop({ pickFolder: () => {} });
    expect(folderCard(makeBot({ cwd: "/projects/site" }))).not.toContain("Open folder");
    desktop({ pickFolder: () => {}, openFolder: () => {}, remoteClient: { active: true } });
    expect(folderCard(makeBot({ cwd: "/projects/site" }))).not.toContain("Open folder");
    desktop({ pickFolder: () => {}, openFolder: () => {} });
    expect(folderCard(makeBot({ id: "cloud:bot-1", cwd: "/projects/site" }))).not.toContain("Open folder");
  });
});
