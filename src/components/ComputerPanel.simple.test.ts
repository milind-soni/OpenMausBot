import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Bot, InstanceInfo, Message, Task } from "@/state/store";
import type { FeatureFlagConfig } from "@/lib/feature-flags";

// Hook-by-call-order harness: state survives between renders, effects never run, handlers are read off the element
// tree. `seed` presets what the resolve effect would have reached.
const fixture = vi.hoisted(() => {
  const view = { current: "computer" as string };
  const ogb: Record<string, unknown> = {};
  vi.stubGlobal("window", { ogb });
  vi.stubGlobal("document", { visibilityState: "visible" });
  vi.stubGlobal("localStorage", { getItem: (key: string) => key.startsWith("omb-computer-panel-view") ? view.current : null, setItem: () => {} });
  return {
    advanced: false,
    view,
    ogb,
    platform: "darwin" as "darwin" | "win32" | "linux",
    localComputer: {} as Record<string, unknown>,
    values: [] as unknown[],
    index: 0,
    own: 0,
    seed: {} as Record<string, unknown>,
    config: {} as FeatureFlagConfig & { cloudHome?: boolean; box?: { configured: boolean; last4?: string } },
    instances: [] as InstanceInfo[],
    android: false,
    dispatch: (() => {}) as (...args: unknown[]) => void,
    api: (() => Promise.resolve({})) as (...args: unknown[]) => Promise<unknown>,
    setAdvancedMode: (() => {}) as (enabled: boolean) => void,
    ownerOrAdmin: null as boolean | null,
  };
});

// The panel's useState calls in source order, counted from `phase`; keep in step with ComputerPanel.tsx.
const PHASE_OFFSETS = { phase: 0, resolved: 2, vmStatus: 10, error: 16 } as const;
let phaseIndex = -1;

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => {
    const index = fixture.index++;
    if (!(index in fixture.values)) {
      let value = typeof initial === "function" ? initial() : initial;
      if (value === "checking" && phaseIndex < 0) phaseIndex = index;
      for (const [name, offset] of Object.entries(PHASE_OFFSETS)) {
        if (phaseIndex >= 0 && index === phaseIndex + offset && name in fixture.seed) value = fixture.seed[name];
      }
      fixture.values[index] = value;
    }
    return [fixture.values[index], (next: unknown) => {
      fixture.values[index] = typeof next === "function" ? next(fixture.values[index]) : next;
    }];
  },
  useEffect: () => {},
}));
vi.mock("@/lib/interface-mode", () => ({
  useAdvancedMode: () => fixture.advanced,
  setAdvancedMode: (enabled: boolean) => fixture.setAdvancedMode(enabled),
}));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.ownerOrAdmin }));
vi.mock("./DesktopCapabilities", () => ({
  useCaptionChrome: () => ({ padClass: undefined }),
  useDesktopCapabilities: () => ({
    ready: true,
    capabilities: {
      host: { platform: fixture.platform, label: "Host", session: "unknown", packaged: true, homeDir: "/Users/me" },
      windowChrome: "native",
      screenPreview: { available: false, interaction: "none" },
      dictation: { available: false, engine: "none", onDevice: false },
      localComputer: fixture.localComputer,
    },
  }),
}));
vi.mock("./AndroidDevicePanel", () => ({
  AndroidDevicePanel: () => null,
  useAndroidUsbDevices: () => ({ devices: fixture.android ? [{ serial: "p1" }] : [] }),
}));
vi.mock("./BrowserPanel", () => ({ BrowserPanel: () => createElement("div", null, "BROWSER-PANEL") }));
vi.mock("./CloudScreenPreview", () => ({ CloudScreenPreview: () => null }));
vi.mock("./LocalScreenPreview", () => ({ LocalScreenPreview: () => null }));
vi.mock("./LinuxLocalControl", () => ({ LinuxLocalControl: () => null }));
vi.mock("./MacLocalControl", () => ({ MacLocalControl: () => null }));
vi.mock("./CloudBackendPicker", () => ({ CloudBackendPicker: () => null }));
vi.mock("./LocalComputerAutoWarning", () => ({ LocalComputerAutoWarning: () => null }));
vi.mock("./bot-settings/RoutinesSection", () => ({ RoutinesSection: () => null }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: (...args: unknown[]) => fixture.api(...args),
  useStore: () => ({
    state: {
      config: { box: { configured: true }, ...fixture.config },
      instances: fixture.instances,
      computerControl: {},
      routines: [],
      routineRuns: [],
    },
    dispatch: fixture.dispatch,
    flushBotPatches: () => Promise.resolve(null),
  }),
}));

const { ComputerPanel } = await import("./ComputerPanel");
const { WorksOnGrid } = await import("./WorksOnGrid");
const { FullScreenButton } = await import("./FullScreenButton");
const { ComputerFilesPane } = await import("./ComputerFilesPane");
const { CloudBackendPicker } = await import("./CloudBackendPicker");
const { PanelBotSettingsButton, SimplePanelHeading, SimplePanelLinks } = await import("./ComputerPanelHeading");
const { SimpleVpsChoices } = await import("./SimpleVpsChoices");
const { LocalComputerAutoWarning } = await import("./LocalComputerAutoWarning");
const { KeyRow } = await import("./keys/KeyRow");
const { askComputerPanelView } = await import("@/lib/computer-panel-focus");

afterAll(() => vi.unstubAllGlobals());

type Node = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
function nodes(value: ReactNode): Node[] {
  return Children.toArray(value).flatMap((child) => {
    if (!isValidElement(child)) return [];
    const node = child as Node;
    return [node, ...nodes(node.props.children)];
  });
}
function destinations(rendered: { nodes: Node[] }): Node[] {
  const grid = rendered.nodes.find((node) => node.type === WorksOnGrid)!;
  return nodes(WorksOnGrid(grid.props as unknown as Parameters<typeof WorksOnGrid>[0])).filter((node) => node.type === "button");
}
/** The action row's buttons by label; Full screen is its own component (watch-only until control is held). */
function actionLabels(row: Node): string[] {
  return nodes(row.props.children).filter((node) => node.type === "button" || node.type === FullScreenButton)
    .map((node) => node.type === FullScreenButton ? "Full screen" : text(node.props.children));
}

function text(value: ReactNode): string {
  return Children.toArray(value).map((child) => {
    if (typeof child === "string" || typeof child === "number") return String(child);
    return isValidElement(child) ? text((child as Node).props.children) : "";
  }).join("").trim();
}

const engine = (): InstanceInfo => ({
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", access: "subscription",
  snapshot: { state: "available", version: "1", authenticated: true },
  models: { default: "m", options: [{ id: "m", label: "M" }] },
  capabilities: { computerMcp: true, browserMcp: true },
} as InstanceInfo);

function makeBot(patch: Partial<Bot> = {}): Bot {
  return {
    id: "scout", threadId: "thread-scout", name: "Scout", title: "", description: "", notifications: true,
    color: "green", unread: false, messages: [],
    modelSelection: { instanceId: "claude", model: "m" },
    ...patch,
  } as Bot;
}

function render(forBot: Bot, props: { onOpenVmWorkspace?: (botId: string) => void } = {}) {
  fixture.values.length = Math.min(fixture.values.length, fixture.own);
  let tree: ReactNode = null;
  function Capture() {
    fixture.index = 0;
    tree = ComputerPanel({ bot: forBot, ...props });
    fixture.own = fixture.index;
    return tree;
  }
  const html = renderToStaticMarkup(createElement(Capture));
  const all = nodes(tree);
  const buttons = all.filter((node) => node.type === "button");
  const button = (label: string) => buttons.find((node) => text(node.props.children) === label);
  return { html, nodes: all, buttons, button };
}

function panelLinks(rendered: ReturnType<typeof render>): Node[] {
  const found = rendered.nodes.find((node) => node.type === SimplePanelLinks);
  return found ? nodes(SimplePanelLinks(found.props as Parameters<typeof SimplePanelLinks>[0])).filter((node) => node.props["data-computer-panel-link"]) : [];
}

function renderOn(view: "files" | "browser", forBot: Bot) {
  const heading = render(forBot).nodes.find((node) => node.type === SimplePanelHeading)!;
  if (heading.props.view !== "computer") (heading.props.onChoose as (view: string) => void)("computer");
  const link = panelLinks(render(forBot)).find((node) => node.props["data-computer-panel-link"] === view)!;
  (link.props.onClick as () => void)();
  return render(forBot);
}

const tabs = (rendered: ReturnType<typeof render>) => {
  const bar = rendered.nodes.find((node) => node.props["data-testid"] === "computer-tabs")!;
  return nodes(bar.props.children).filter((node) => node.type === "button").map((node) => text(node.props.children));
};
const placeLine = (rendered: ReturnType<typeof render>) =>
  text(rendered.nodes.find((node) => node.props["data-testid"] === "place-line")!.props.children).replace(/&#x27;/g, "'");
const grid = (rendered: ReturnType<typeof render>) => {
  const card = rendered.nodes.find((node) => node.props["data-testid"] === "where-works");
  if (!card) return [];
  return nodes(card.props.children).filter((node) => node.type === "button");
};

beforeEach(() => {
  fixture.advanced = false;
  fixture.view.current = "computer";
  fixture.platform = "darwin";
  fixture.localComputer = { available: true, support: "supported", enabled: true, status: "ready" };
  fixture.values = [];
  fixture.index = 0;
  fixture.own = 0;
  fixture.seed = {};
  phaseIndex = -1;
  fixture.config = { features: { browser: true }, browserEngine: { kind: "engine" } };
  fixture.instances = [engine()];
  fixture.android = false;
  fixture.dispatch = vi.fn();
  fixture.api = vi.fn(() => Promise.resolve({ features: { browser: true } }));
  fixture.setAdvancedMode = vi.fn();
  fixture.ownerOrAdmin = null;
  for (const key of Object.keys(fixture.ogb)) delete fixture.ogb[key];
});

describe("Computer panel tabs", () => {
  it("centres Advanced's tabs as a pill with close pinned right, and gives Simple no tab row and no close", () => {
    const simple = render(makeBot());
    expect(simple.nodes.find((node) => node.props.role === "tablist")).toBeUndefined();
    expect(simple.nodes.find((node) => node.props["aria-label"] === "Close the Screen panel")).toBeUndefined();
    const simpleRow = simple.nodes.find((node) => Children.toArray(node.props.children)
      .some((child) => isValidElement(child) && (child as Node).type === SimplePanelHeading))!;
    expect(String(simpleRow.props.className).split(" ")).toContain("min-h-[34px]");
    fixture.advanced = true;
    fixture.values = [];
    const rendered = render(makeBot());
    const bar = rendered.nodes.find((node) => node.props["data-testid"] === "computer-tabs")!;
    expect(String(bar.props.className).split(" ")).toEqual(expect.arrayContaining(["rounded-full", "mx-9"]));
    expect(String(bar.props.className).split(" ")).not.toContain("flex-wrap");
    const firstTab = Children.toArray(bar.props.children).find(isValidElement) as Node;
    expect(String(firstTab.props.className).split(" ")).toEqual(expect.arrayContaining(["shrink-0", "@max-[28rem]/paneltabs:[&>svg]:hidden"]));
    expect(rendered.nodes.some((node) => String(node.props.className ?? "").split(" ").includes("@container/paneltabs"))).toBe(true);
    const row = rendered.nodes.find((node) => Children.toArray(node.props.children)
      .some((child) => isValidElement(child) && (child as Node).props["data-testid"] === "computer-tabs"))!;
    expect(String(row.props.className).split(" ")).toEqual(expect.arrayContaining(["relative", "flex", "justify-center", "min-h-7"]));
    const close = rendered.nodes.find((node) => node.props["aria-label"] === "Close the Screen panel");
    expect(String(close!.props.className).split(" ")).toEqual(expect.arrayContaining(["absolute", "right-0"]));
  });

  it("names the Screen's call to action Browser in Simple, without a tab to point at", () => {
    fixture.seed = { phase: "browser", resolved: { botId: "scout", threadId: "thread-scout", computer: "browser", cloudBackend: "box" } };
    const simple = render(makeBot({ computer: "browser" }));
    expect(simple.button("Browser")).toBeDefined();
    expect(simple.button("Open the Browser tab")).toBeUndefined();
    (simple.button("Browser")!.props.onClick as () => void)();
    expect(render(makeBot({ computer: "browser" })).html).toContain("BROWSER-PANEL");
  });

  it("keeps the Advanced tabs unchanged", () => {
    fixture.advanced = true;
    fixture.android = true;
    expect(tabs(render(makeBot()))).toEqual(["Screen", "Routines", "Phone", "Browser", "Data"]);
    fixture.config = {};
    fixture.android = false;
    expect(tabs(render(makeBot()))).toEqual(["Screen", "Routines", "Browser", "Data"]);
  });

  it("opens on the Screen view in Simple whatever view was stored, with a Screen back from any other view", () => {
    fixture.view.current = "files";
    const opened = render(makeBot());
    expect(opened.nodes.find((node) => node.props["data-testid"] === "where-works")).toBeDefined();
    const heading = (rendered: ReturnType<typeof render>) => {
      const found = rendered.nodes.find((node) => node.type === SimplePanelHeading)!;
      return nodes(SimplePanelHeading(found.props as Parameters<typeof SimplePanelHeading>[0]));
    };
    expect(heading(opened).find((node) => node.props["data-computer-panel-back"])?.props["data-computer-panel-back"]).toBe("panel");
    expect(opened.html).not.toContain("data-computer-panel-close");
    const files = renderOn("files", makeBot());
    expect(files.nodes.some((node) => node.type === ComputerFilesPane)).toBe(true);
    const back = heading(files).find((node) => node.props["data-computer-panel-back"])!;
    expect(back.props["data-computer-panel-back"]).toBe("screen");
    expect(back.props["aria-label"]).toBe("Screen");
    (back.props.onClick as () => void)();
    expect(render(makeBot()).nodes.find((node) => node.props["data-testid"] === "where-works")).toBeDefined();
  });

  it("links the Screen view in Simple to the browser, data, the files this chat changed, and a phone while one is connected", () => {
    const links = (rendered: ReturnType<typeof render>) => rendered.nodes.find((node) => node.type === SimplePanelLinks)?.props.views;
    const opened = render(makeBot());
    expect(links(opened)).toEqual(["browser", "data", "files"]);
    expect(opened.html).toContain('data-computer-panel-link="browser"');
    expect(opened.html).toContain('data-computer-panel-link="data"');
    expect(opened.html).toContain('data-computer-panel-link="files"');
    (panelLinks(opened).find((node) => node.props["data-computer-panel-link"] === "files")!.props.onClick as () => void)();
    expect(render(makeBot()).nodes.some((node) => node.type === ComputerFilesPane)).toBe(true);
    fixture.values = [];
    fixture.own = 0;
    expect(renderOn("browser", makeBot()).html).toContain("BROWSER-PANEL");
    fixture.values = [];
    fixture.own = 0;
    fixture.android = true;
    expect(links(render(makeBot()))).toEqual(["android", "browser", "data", "files"]);
    fixture.advanced = true;
    expect(links(render(makeBot()))).toBeUndefined();
  });

  it("opens on the Browser view in Simple only when the open asked for it, once", () => {
    askComputerPanelView("scout", "browser");
    expect(render(makeBot()).html).toContain("BROWSER-PANEL");
    fixture.values = [];
    fixture.own = 0;
    fixture.view.current = "browser";
    expect(render(makeBot()).html).not.toContain("BROWSER-PANEL");
  });

  it("keeps the stored view in Advanced", () => {
    fixture.advanced = true;
    fixture.view.current = "browser";
    expect(render(makeBot()).html).toContain("BROWSER-PANEL");
  });

  it("lists the files this chat changed in the Files tab", () => {
    const digest = (files: { added?: string[]; changed?: string[]; deleted?: string[] }) => ({
      id: Math.random().toString(36), role: "assistant", kind: "digest", text: "",
      digest: { files: { added: [], changed: [], deleted: [], ...files } },
    }) as unknown as Message;
    const rendered = renderOn("files", makeBot({ messages: [
      digest({ added: ["/Users/me/work/report.md", "/Users/me/work/old.txt"] }),
      digest({ changed: ["/Users/me/work/notes.md"], deleted: ["/Users/me/work/old.txt"] }),
    ] }));
    expect(rendered.nodes.some((node) => node.type === ComputerFilesPane)).toBe(true);
    expect(rendered.html).toContain("notes.md");
    expect(rendered.html).toContain("report.md");
    expect(rendered.html).not.toContain("old.txt");
    expect(rendered.html).toContain("~/work");
    expect(rendered.html).toContain("Scout&#x27;s private folder");
  });

  it("explains an empty Files tab", () => {
    expect(renderOn("files", makeBot()).html).toContain("Files Scout makes or changes in this chat will show up here.");
  });

  it("shows the selected chat's pinned folder after the bot default changes", () => {
    const rendered = renderOn("files", makeBot({
      cwd: "/workspace/new-project",
      tasks: [
        { threadId: "other-thread", title: "Other chat", createdAt: 1, cwd: "/workspace/other-project" },
        { threadId: "thread-scout", title: "Existing chat", createdAt: 2, cwd: "/Users/me/original-project" },
      ],
    }));
    expect(rendered.html).toContain('title="/Users/me/original-project"');
    expect(rendered.html).toContain("~/original-project");
    expect(rendered.html).not.toContain("/workspace/new-project");
    expect(rendered.html).not.toContain("/workspace/other-project");
    expect(rendered.html).toContain("Change default");
    expect(rendered.html).toContain("This chat keeps its current folder.");
  });

  it("keeps showing the pinned private folder after the bot default is cleared", () => {
    const rendered = renderOn("files", makeBot({ tasks: [
      { threadId: "thread-scout", title: "Existing chat", createdAt: 1, cwd: "/Users/me/.openmausbot/task-workspaces/scout/thread-scout" },
    ] }));
    expect(rendered.html).toContain('title="/Users/me/.openmausbot/task-workspaces/scout/thread-scout"');
    expect(rendered.html).toContain("~/.openmausbot/task-workspaces/scout/thread-scout");
    expect(rendered.html).not.toContain("Scout&#x27;s private folder");
  });

  it("shows a legacy home-folder pin instead of the new bot default", () => {
    const rendered = renderOn("files", makeBot({
      cwd: "/workspace/new-project",
      tasks: [{ threadId: "thread-scout", title: "Legacy chat", createdAt: 1, cwd: null }],
    }));
    expect(rendered.html).toContain("Home folder");
    expect(rendered.html).not.toContain("/workspace/new-project");
    expect(rendered.html).not.toContain("Scout&#x27;s private folder");
    expect(rendered.html).toContain("Change default");
  });

  it("uses the bot default until the selected chat has a folder pin", () => {
    for (const tasks of [undefined, [{ threadId: "thread-scout", title: "New chat", createdAt: 1 }]]) {
      const rendered = renderOn("files", makeBot({ cwd: "/Users/me/new-project", tasks }));
      expect(rendered.html).toContain('title="/Users/me/new-project"');
      expect(rendered.html).toContain("~/new-project");
      expect(rendered.html).not.toContain("This chat keeps its current folder.");
      expect(rendered.html).not.toContain("Change default");
    }
  });
});

describe("Simple Browser tab with the browser off", () => {
  it("explains and turns on the same installation setting as Settings", async () => {
    fixture.config = { features: { browser: false }, browserEngine: { kind: "engine" } };
    const rendered = renderOn("browser", makeBot());
    expect(rendered.html).toContain("The browser is off");
    expect(rendered.html).not.toContain("BROWSER-PANEL");
    (browserSwitch(rendered).props.onClick as () => void)();
    await vi.waitFor(() => expect(fixture.dispatch).toHaveBeenCalledWith({ type: "configStatus", config: { features: { browser: true } } }));
    expect(fixture.api).toHaveBeenCalledWith("/api/config", {
      method: "PATCH",
      body: JSON.stringify({ features: { browser: true } }),
    });
  });

  it("turns on this bot's own browser switch when only that is off", async () => {
    const rendered = renderOn("browser", makeBot({ browser: false }));
    expect(browserSwitch(rendered).props.checked).toBe(false);
    (browserSwitch(rendered).props.onClick as () => void)();
    await vi.waitFor(() => expect(fixture.dispatch).toHaveBeenCalledWith({ type: "updateBot", botId: "scout", patch: { browser: true } }));
    expect(fixture.api).not.toHaveBeenCalled();
  });

  it("says why when this server cannot have a browser", () => {
    fixture.config = { features: { browser: false }, browserEngine: { kind: "unavailable", reason: "No engine here." } };
    const rendered = renderOn("browser", makeBot());
    expect(rendered.html).toContain("No engine here.");
    expect(browserSwitch(rendered).props.disabled).toBe(true);
  });

  it("shows the real browser once it is on, under a switch that turns it off for this bot only", () => {
    const rendered = renderOn("browser", makeBot());
    expect(rendered.html).toContain("BROWSER-PANEL");
    expect(browserSwitch(rendered).props.checked).toBe(true);
    (browserSwitch(rendered).props.onClick as () => void)();
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "updateBot", botId: "scout", patch: { browser: false } });
    expect(fixture.api).not.toHaveBeenCalled();
  });

  it("keeps the Browser tab and its switch in Advanced mode when the browser is off", () => {
    fixture.advanced = true;
    fixture.view.current = "browser";
    fixture.config = { features: { browser: false }, browserEngine: { kind: "engine" } };
    const rendered = render(makeBot());
    expect(rendered.html).toContain("The browser is off");
    expect(browserSwitch(rendered).props.checked).toBe(false);
  });
});

function browserSwitch(rendered: ReturnType<typeof render>) {
  return rendered.nodes.find((node) => node.props["aria-label"] === "Let Scout use a browser")!;
}

describe("Bot's screen while the browser is not installed", () => {
  const browserEngine = { kind: "unavailable", installable: true } as const;
  const onBrowser = (computer?: "browser") => {
    fixture.seed = { phase: "browser", resolved: { botId: "scout", threadId: "thread-scout", computer: computer ?? "auto", cloudBackend: "box" } };
    return render(makeBot({ computer }));
  };

  it.each([undefined, "browser"] as const)("offers the install in place (Works on: %s)", (computer) => {
    fixture.config = { features: { browser: true }, browserEngine };
    const rendered = onBrowser(computer);
    expect(rendered.html).toContain("BROWSER-PANEL");
    expect(rendered.html).not.toContain("switched off");
    const tile = grid(rendered).find((node) => text(node.props.children).startsWith("Browser"))!;
    expect(tile.props.title).toBe("The browser isn't installed");
  });

  it("stays on the install while it runs, and after it fails half way", () => {
    for (const engine of [{ kind: "engine", installing: true }, { kind: "engine", installError: "Chrome download failed" }] as const) {
      fixture.config = { features: { browser: true }, browserEngine: engine };
      expect(onBrowser().html).toContain("BROWSER-PANEL");
    }
  });

  it("offers no install to a person who switched the browser off, and none once it is ready", () => {
    fixture.config = { features: { browser: false }, browserEngine };
    const off = onBrowser("browser");
    expect(off.html).not.toContain("BROWSER-PANEL");
    expect(off.html).toContain("The bot&#x27;s own browser is switched off");
    fixture.config = { features: { browser: true }, browserEngine: { kind: "engine" } };
    expect(onBrowser().html).not.toContain("BROWSER-PANEL");
  });
});

describe("Where the bot works", () => {
  it("offers six places in a 3-column grid with plain names", () => {
    const rendered = render(makeBot());
    const card = rendered.nodes.find((node) => node.props["data-testid"] === "where-works")!;
    expect(rendered.html).toContain("Where Scout works");
    expect(nodes(card.props.children).find((node) => node.props.role === "group")!.props.className).toContain("grid-cols-3");
    expect(grid(rendered).map((node) => text(node.props.children))).toEqual(["Auto", "Cloud desktop", "Private desktop", "This Mac", "Browser", "Off"]);
    expect(placeLine(rendered)).toBe("Uses the built-in browser, a private desktop on this computer, or this computer's screen, whichever the task needs.");
  });

  it("says This PC off a Mac, and never names a Local VM in Auto's line there", () => {
    fixture.platform = "win32";
    const rendered = render(makeBot());
    expect(grid(rendered).map((node) => text(node.props.children))).toContain("This PC");
    expect(placeLine(rendered)).not.toMatch(/Local VM|Boat|cloud box/i);
  });

  it("leaves This Mac out on another server's page, where this computer can never be a bot's place", () => {
    fixture.localComputer = { available: false, support: "unsupported", enabled: false, status: "unavailable", reasonCode: "remote-server" };
    const rendered = render(makeBot());
    expect(grid(rendered).map((node) => text(node.props.children))).toEqual(["Auto", "Cloud desktop", "Private desktop", "Browser", "Off"]);
    expect(placeLine(rendered)).toBe("Uses the built-in browser, or a running private desktop when a task needs one.");
  });

  it("shows a bot set to This Mac as Auto on another server's page, without changing its setting", () => {
    fixture.localComputer = { available: false, support: "unsupported", enabled: false, status: "unavailable", reasonCode: "remote-server" };
    const pressed = grid(render(makeBot({ computer: "local" }))).filter((node) => node.props["aria-pressed"]).map((node) => text(node.props.children));
    expect(pressed).toEqual(["Auto"]);
    expect(fixture.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "updateBot" }));
  });

  it("says what Auto does on My Cloud, where it starts a cloud computer by itself", () => {
    fixture.config = { ...fixture.config, cloudHome: true };
    expect(placeLine(render(makeBot()))).toBe("Uses the built-in browser. In a chat, it starts its cloud desktop by itself when a task needs desktop apps.");
  });

  it("J11: the Advanced cards and the Simple grid name the same problem in the same words", () => {
    fixture.instances = [{ ...engine(), displayName: "Plain", capabilities: { computerMcp: false, browserMcp: true } } as InstanceInfo];
    const simple = render(makeBot());
    const tile = grid(simple).find((node) => text(node.props.children).startsWith("Cloud desktop"))!;
    expect(tile.props.disabled).toBe(true);
    expect(text(tile.props.children)).toBe("Cloud desktopNot with this model");
    expect(tile.props.title).toBe("M can't use a desktop. Choose a model that can, such as Claude or ChatGPT.");

    fixture.advanced = true;
    fixture.values = [];
    phaseIndex = -1;
    const advanced = render(makeBot());
    const card = destinations(advanced)[1]!;
    expect(card.props.disabled).toBe(true);
    expect(text(card.props.children)).toBe(`Cloud desktop${tile.props.title}`);
    expect(card.props.title).toBe(tile.props.title);
  });

  it("reads a refused start as the same state a failed row does, never the relay's words", () => {
    fixture.seed = {
      phase: "error",
      resolved: { botId: "scout", threadId: "thread-scout", computer: "cloud", cloudBackend: "box" },
      error: "Your Personal plan includes 1 cloud computer at once. Delete one to start another.",
    };
    const rendered = render(makeBot({ computer: "cloud" }));
    expect(rendered.html).toContain("All the cloud desktops your plan includes are in use.");
    expect(rendered.html).not.toContain("Delete one to start another");
    const actions = rendered.nodes.filter((node) => node.props["data-testid"] === "place-action").map((node) => text(node.props.children));
    expect(actions).toContain("Manage cloud desktops");
    (rendered.nodes.find((node) => node.props["data-testid"] === "place-action")!.props.onClick as () => void)();
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "computer" });
  });

  it("offers the one next action for the chosen place, and a User is told to ask an Admin", () => {
    fixture.config = { ...fixture.config, box: { configured: false } };
    const rendered = render(makeBot({ computer: "cloud" }));
    expect(placeLine(rendered)).toBe("Bots here can get their own cloud desktops from Boat, a paid service.Connect Boat");
    (rendered.nodes.find((node) => node.props["data-testid"] === "place-action")!.props.onClick as () => void)();
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "connections" });

    fixture.ownerOrAdmin = false;
    fixture.values = [];
    phaseIndex = -1;
    const user = render(makeBot({ computer: "cloud" }));
    expect(placeLine(user)).toBe("Bots here can get their own cloud desktops from Boat, a paid service. Ask an Admin to change it.");
    expect(user.nodes.some((node) => node.props["data-testid"] === "place-action")).toBe(false);
  });

  it("saves a Boat key pasted into the panel as one from the Computer panel", () => {
    fixture.config = { ...fixture.config, box: { configured: false } };
    fixture.seed = { phase: "unconfigured", resolved: { botId: "scout", threadId: "thread-scout", computer: "cloud", cloudBackend: "box" } };
    const rows = render(makeBot({ computer: "cloud" })).nodes.filter((node) => node.type === KeyRow);
    expect(rows.map((node) => ({ id: node.props.id, via: node.props.via }))).toEqual([{ id: "box", via: "computer_panel" }]);
  });

  it("keeps a Boat key saved in the panel in view, masked and connected, after the panel moves on", () => {
    fixture.config = { ...fixture.config, box: { configured: false } };
    fixture.seed = { phase: "unconfigured", resolved: { botId: "scout", threadId: "thread-scout", computer: "cloud", cloudBackend: "box" } };
    const before = render(makeBot({ computer: "cloud" }));
    const saved = before.nodes.find((node) => node.type === KeyRow)!.props.onSaved as (configured: boolean) => void;
    saved(true);
    fixture.values[phaseIndex] = "checking";
    fixture.config = { ...fixture.config, box: { configured: true, last4: "c3d4" } };
    const after = render(makeBot({ computer: "cloud" }));
    expect(after.nodes.filter((node) => node.type === KeyRow).map((node) => node.props.id)).toEqual(["box"]);
    expect(after.html).toContain("••••••••c3d4");
    expect(after.html).toContain(">Connected<");
    expect(after.html).toContain("data-key-replace");
  });

  it("dispatches exactly what the Advanced picker dispatches for each place", () => {
    const expected = [
      { computer: null },
      { computer: "cloud" },
      { computer: "vm" },
      { computer: "local" },
      { computer: "browser", browser: true },
      { computer: "off" },
    ];
    for (const [index, patch] of expected.entries()) {
      const calls: unknown[][] = [];
      for (const advanced of [true, false]) {
        fixture.advanced = advanced;
        fixture.values = [];
        fixture.dispatch = vi.fn();
        const start = makeBot({ computer: patch.computer === "off" ? "cloud" : "off" });
        const rendered = render(start);
        const group = advanced ? null : rendered.nodes.find((node) => node.props.role === "group" && node.props["aria-label"] === "Computer destination")!;
        const option = (group ? nodes(group.props.children).filter((node) => node.type === "button") : destinations(rendered))[index]!;
        (option.props.onClick as () => void)();
        calls.push((fixture.dispatch as ReturnType<typeof vi.fn>).mock.calls);
      }
      expect(calls[0]).toEqual([[{ type: "updateBot", botId: "scout", patch }]]);
      expect(calls[1]).toEqual(calls[0]);
    }
  });

  it("asks before letting an auto-approving bot use this Mac", () => {
    const start = makeBot({ computer: "off", approvalMode: "auto" } as Partial<Bot>);
    const rendered = render(start);
    (grid(rendered).find((node) => text(node.props.children) === "This Mac")!.props.onClick as () => void)();
    expect(fixture.dispatch).not.toHaveBeenCalled();
    const warning = render(start).nodes.find((node) => node.type === LocalComputerAutoWarning)!;
    expect(warning.props.open).toBe(true);
    (warning.props.onConfirm as () => void)();
    expect(fixture.dispatch).toHaveBeenCalledWith({
      type: "updateBot", botId: "scout", patch: { computer: "local", acknowledgeLocalAuto: true },
    });
  });
});

describe("A chat pinned to a place", () => {
  const pinned = () => makeBot({ tasks: [{ threadId: "thread-scout", title: "", createdAt: 1, surface: "cloud" }] } as Partial<Bot>);
  const note = (rendered: ReturnType<typeof render>) =>
    text(rendered.nodes.find((node) => node.props["data-testid"] === "place-pinned-note")!.props.children);

  it("names the place in the grid's words, without pointing Simple at a composer chip it no longer has", () => {
    expect(note(render(pinned()))).toBe("This chat is pinned to “Cloud desktop”.");

    fixture.advanced = true;
    fixture.values = [];
    phaseIndex = -1;
    expect(note(render(pinned()))).toBe("This conversation is pinned to Cloud desktop. Change it from the composer.");
  });

  const pinnedOn = (computer: Bot["computer"], task: Partial<Task> = {}) =>
    makeBot({ computer, tasks: [{ threadId: "thread-scout", title: "", createdAt: 1, surface: "cloud", ...task }] } as Partial<Bot>);
  const unpin = (rendered: ReturnType<typeof render>) => rendered.nodes.find((node) => node.props["data-testid"] === "place-unpin");
  const fresh = () => { fixture.values = []; phaseIndex = -1; };

  it("leads a person's pin back to the grid's choice, which Simple has no composer chip for", () => {
    const button = unpin(render(pinned()))!;
    expect(text(button.props.children)).toBe("Use Auto");
    expect(button.props.disabled).toBe(false);
    (button.props.onClick as () => void)();
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "updateTask", botId: "scout", threadId: "thread-scout", patch: { surface: null } });

    fresh();
    expect(text(unpin(render(pinnedOn("local")))!.props.children)).toBe("Use This Mac");

    fixture.advanced = true;
    fresh();
    expect(unpin(render(pinned()))).toBeUndefined();
  });

  it("saves Auto too when Use Auto stands in for This Mac on another server's page", () => {
    fixture.localComputer = { available: false, support: "unsupported", enabled: false, status: "unavailable", reasonCode: "remote-server" };
    const button = unpin(render(pinnedOn("local")))!;
    expect(text(button.props.children)).toBe("Use Auto");
    (button.props.onClick as () => void)();
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "updateBot", botId: "scout", patch: { computer: null } });
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "updateTask", botId: "scout", threadId: "thread-scout", patch: { surface: null } });
  });

  it("waits out a running turn, as the server refuses a busy chat's place change", () => {
    const button = unpin(render(pinnedOn(undefined, { busy: true })))!;
    expect(button.props.disabled).toBe(true);
    expect(button.props.title).toBe("Wait for the current turn to finish");
  });

  it("says nothing of a pin Auto recorded, one matching Works on, or one Off overrides", () => {
    for (const bot of [pinnedOn(undefined, { surface: "browser", surfaceAuto: true }), pinnedOn("cloud"), pinnedOn("off")]) {
      fresh();
      const rendered = render(bot);
      expect(rendered.nodes.some((node) => node.props["data-testid"] === "place-pinned-note"), JSON.stringify([bot.computer, bot.tasks])).toBe(false);
      expect(unpin(rendered)).toBeUndefined();
    }
  });

  it("does not call the place Auto picked a pin in Advanced either", () => {
    fixture.advanced = true;
    fresh();
    const rendered = render(pinnedOn(undefined, { surface: "browser", surfaceAuto: true }));
    expect(rendered.nodes.some((node) => node.props["data-testid"] === "place-pinned-note")).toBe(false);
    fresh();
    expect(note(render(pinnedOn(undefined, { surface: "browser" })))).toBe("This conversation is pinned to Browser. Change it from the composer.");
  });
});

describe("Technical controls", () => {
  const cloud = () => makeBot({ computer: "cloud" });

  it("hides the gear, backend picker and Routines card in Simple and keeps them in Advanced", () => {
    const simple = render(cloud());
    expect(simple.nodes.some((node) => node.type === PanelBotSettingsButton)).toBe(false);
    expect(simple.nodes.some((node) => node.type === CloudBackendPicker)).toBe(false);
    expect(simple.html).not.toContain("Works on");
    expect(simple.buttons.some((node) => text(node.props.children).startsWith("Routines"))).toBe(false);

    fixture.advanced = true;
    fixture.values = [];
    const advanced = render(cloud());
    expect(advanced.nodes.some((node) => node.type === PanelBotSettingsButton)).toBe(true);
    expect(advanced.nodes.some((node) => node.type === CloudBackendPicker)).toBe(true);
    expect(advanced.html).toContain("Works on");
    expect(advanced.buttons.some((node) => text(node.props.children).startsWith("Routines"))).toBe(true);
  });

  it("hides the VM settings link in Simple", () => {
    expect(render(makeBot({ computer: "vm" })).html).not.toContain("Private desktop settings");
    fixture.advanced = true;
    fixture.values = [];
    expect(render(makeBot({ computer: "vm" })).html).toContain("Private desktop settings");
  });

  it("shows Take control, Full screen and Sleep under a ready cloud screen", () => {
    fixture.seed = { phase: "ready", resolved: { botId: "scout", threadId: "thread-scout", computer: "cloud", cloudBackend: "box" } };
    const simple = render(cloud());
    const row = simple.nodes.find((node) => node.props["data-testid"] === "computer-actions")!;
    expect(actionLabels(row))
      .toEqual(["Take control", "Full screen", "Sleep"]);

    fixture.advanced = true;
    fixture.values = [];
    phaseIndex = -1;
    const advanced = render(cloud());
    expect(advanced.nodes.some((node) => node.props["data-testid"] === "computer-actions")).toBe(false);
    expect(advanced.button("Take control")).toBeDefined();
    expect(advanced.button("Full screen")).toBeUndefined();
  });

  it("hides two desktops and Delete VM in Simple, keeps them in Advanced", () => {
    fixture.ogb.desktopWorkspace = {};
    fixture.seed = {
      phase: "vm",
      resolved: { botId: "scout", threadId: "thread-scout", computer: "vm", cloudBackend: "box" },
      vmStatus: { mode: "per-bot", container: "running", ready: true, viewer_url: "http://127.0.0.1/viewer", target_key: `bot:${"a".repeat(64)}` },
    };
    const vm = () => makeBot({ computer: "vm" });
    const onOpenVmWorkspace = () => {};
    const simple = render(vm(), { onOpenVmWorkspace });
    expect(simple.html).not.toContain("Open two desktops");
    expect(simple.html).not.toContain("Delete this bot");
    const row = simple.nodes.find((node) => node.props["data-testid"] === "computer-actions")!;
    expect(actionLabels(row))
      .toEqual(["Take control", "Full screen"]);

    fixture.advanced = true;
    fixture.values = [];
    phaseIndex = -1;
    const advanced = render(vm(), { onOpenVmWorkspace });
    expect(advanced.html).toContain("two desktops");
    expect(advanced.buttons.some((node) => node.props.title === "Delete Scout's VM" || /Delete/.test(text(node.props.children)))).toBe(true);
  });

  it("turns VPS setup into one friendly line, its start button and the cloud computer choice", () => {
    fixture.seed = { phase: "vps-stopped", resolved: { botId: "scout", threadId: "thread-scout", computer: "cloud", cloudBackend: "vps" } };
    const vps = () => makeBot({ computer: "cloud", cloudBackend: "vps" });
    const simple = render(vps());
    expect(simple.html).toContain("Scout&#x27;s desktop needs a setup step first.");
    expect(simple.button("Start the desktop on your VPS")).toBeDefined();
    expect(simple.button("Show advanced controls")).toBeUndefined();
    expect(simple.button("Open VPS settings")).toBeUndefined();
    const choices = simple.nodes.find((node) => node.type === SimpleVpsChoices)!;
    expect(simple.html).not.toContain("Start VPS automatically");
    (choices.props.onBackend as (backend: string) => void)("box");
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "updateBot", botId: "scout", patch: { cloudBackend: "box" } });

    fixture.advanced = true;
    fixture.values = [];
    phaseIndex = -1;
    const advanced = render(vps());
    expect(advanced.buttons.some((node) => /VPS/.test(text(node.props.children)))).toBe(true);
    expect(advanced.button("Show advanced controls")).toBeUndefined();
    expect(advanced.nodes.some((node) => node.type === SimpleVpsChoices)).toBe(false);
  });

  it("offers a bot that picks its own place auto-start beside a stopped VPS, and Advanced's switch where Simple has no fix", () => {
    fixture.seed = { phase: "vps-unconfigured", resolved: { botId: "scout", threadId: "thread-scout", computer: undefined, cloudBackend: "vps" } };
    const simple = render(makeBot({ cloudBackend: "vps" }));
    expect(simple.html).toContain("Start VPS automatically");
    expect(simple.button("Start the desktop on your VPS")).toBeUndefined();
    (simple.nodes.find((node) => node.type === SimpleVpsChoices)!.props.onAutoStart as () => void)();
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "updateBot", botId: "scout", patch: { autoStartVps: true } });
    (simple.button("Show advanced controls")!.props.onClick as () => void)();
    expect(fixture.setAdvancedMode).toHaveBeenCalledWith(true);
  });
});

describe("the real panel carries the lend switch (LendComputerSwitch.dom.test.ts covers what it shows)", () => {
  it("mounts LendHere under the screen, asking for the app's line only while the bot is set to This computer", async () => {
    const { LendHere } = await import("./LendComputerSwitch");
    fixture.localComputer = { available: false, support: "unsupported", enabled: false, status: "unavailable", reasonCode: "remote-server" };
    fixture.seed = { phase: "local-unavailable", resolved: { botId: "scout", threadId: "thread-scout", computer: "local", cloudBackend: "box" } };
    const onLocal = render(makeBot({ computer: "local" })).nodes.filter((node) => node.type === LendHere);
    expect(onLocal).toHaveLength(1);
    expect(onLocal[0]!.props.appNeeded).toBe(true);
    fixture.values.length = 0; fixture.own = 0;
    fixture.seed = { phase: "auto-unavailable", resolved: { botId: "scout", threadId: "thread-scout", computer: undefined, cloudBackend: "box" } };
    const onAuto = render(makeBot()).nodes.filter((node) => node.type === LendHere);
    expect(onAuto).toHaveLength(1);
    expect(onAuto[0]!.props.appNeeded).toBe(false);
  });
});
