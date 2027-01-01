import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Routine } from "@/lib/routines";
import type { MemoryDoc } from "@/lib/memory";
import type { Bot, BotSettingsSection, InstanceInfo } from "@/state/store";
import { AVATAR_FOCUS_CENTER, AVATAR_ZOOM_MIN } from "../../shared/bot-avatar";
import { EVERYDAY_BODY_IDS } from "../../shared/bot-body";
import { winkfoldPackBodies } from "../../shared/winkfold-bodies";
import type { ManagedSkill } from "./bot-settings/SkillsSection";
import type { McpServerSummary } from "@/lib/mcp-servers";
import type { BotApps } from "./bot-settings/useBotApps";
import type { SettingPopupId } from "./bot-panel/page-registry";
import { McpServersCard } from "./bot-settings/AccessSection";

// Hook-by-call-order harness: component state survives between renders, effects never run, and handlers are read off
// the element tree.
const fixture = vi.hoisted(() => {
  vi.stubGlobal("window", { confirm: () => true });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  return {
    advanced: false,
    setAdvanced: (() => {}) as (enabled: boolean) => void,
    ownerOrAdmin: false as boolean | null,
    values: [] as unknown[],
    index: 0,
    own: 0,
    dispatch: (() => {}) as (...args: unknown[]) => void,
    holdPanel: vi.fn(),
    api: (() => Promise.resolve({})) as (...args: unknown[]) => Promise<unknown>,
    storeState: {} as Record<string, unknown>,
    skills: {
      skills: [] as ManagedSkill[],
      loading: false,
      working: "",
      error: "",
      reviewing: null as null | { skill: ManagedSkill; text: string },
      toggle: (() => Promise.resolve()) as (skill: ManagedSkill) => Promise<void>,
      setWorking: (() => {}) as (name: string) => void,
      setError: (() => {}) as (error: string) => void,
      refresh: (() => Promise.resolve()) as () => Promise<void>,
      putAssignments: (() => Promise.resolve()) as (name: string, remove?: boolean) => Promise<void>,
    },
    memory: { docs: null as MemoryDoc[] | null, thread: null as (MemoryDoc & { scoped: boolean }) | null, error: false, mine: false, setDoc: (() => {}) as (doc: MemoryDoc) => void, reload: () => Promise.resolve() },
    saveMemory: (() => Promise.resolve({ ok: true })) as (...args: unknown[]) => Promise<unknown>,
    openExternal: (() => Promise.resolve()) as (url: string) => Promise<void>,
    derived: {} as Record<string, unknown>,
    apps: { phase: "ready", apps: [], connectedSlugs: [] } as BotApps,
    places: {} as Record<string, [boolean, boolean, string]>,
    mcp: { servers: null as McpServerSummary[] | null, error: false },
    slackUrl: null as string | null,
  };
});
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => {
    const index = fixture.index++;
    if (!(index in fixture.values)) fixture.values[index] = typeof initial === "function" ? initial() : initial;
    return [fixture.values[index], (next: unknown) => {
      fixture.values[index] = typeof next === "function" ? next(fixture.values[index]) : next;
    }];
  },
  useEffect: () => {},
}));
vi.mock("@/lib/interface-mode", () => ({
  useAdvancedMode: () => fixture.advanced,
  setAdvancedMode: (enabled: boolean) => fixture.setAdvanced(enabled),
}));
vi.mock("@/lib/mcp-servers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/mcp-servers")>()),
  useMcpServers: () => ({ ...fixture.mcp, refresh: () => Promise.resolve(fixture.mcp.servers ?? []) }),
}));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.ownerOrAdmin }));
vi.mock("@/lib/app-links", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/app-links")>()),
  openExternalLink: (url: string) => fixture.openExternal(url),
}));
vi.mock("@/lib/memory", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/memory")>()),
  saveMemoryDoc: (...args: unknown[]) => fixture.saveMemory(...args),
}));
// The server renderer cannot portal; the dialog's props are what these tests read.
vi.mock("./ConfirmDialog", () => ({ ConfirmDialog: () => null }));
vi.mock("./bot-panel/SettingPopup", async (importOriginal) => ({
  ...await importOriginal<typeof import("./bot-panel/SettingPopup")>(),
  SettingPopup:({ title, children, ...rest }: { title: string; children: ReactNode; "data-setting-popup"?: string }) =>
    createElement("div", { "data-stub-popup": rest["data-setting-popup"], "data-popup-title": title }, children),
}));
vi.mock("./bot-settings/useSlackManagement", () => ({ useSlackManagementUrl: () => fixture.slackUrl }));
vi.mock("./bot-settings/useBotSettingsDerived", () => ({ useBotSettingsDerived: () => fixture.derived }));
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./DesktopCapabilities")>()),
  useCaptionChrome: () => ({ padClass: "" }),
}));
vi.mock("./Avatar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./Avatar")>()),
  BotAvatar: () => null,
}));
vi.mock("./ModelPicker", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ModelPicker")>()),
  ModelPicker: (props: Record<string, unknown>) => createElement("div", { "data-stub-model-picker": true, "data-thread": props.threadId, "data-contained": props.contained }),
  ModelVariantRow: () => createElement("div", { "data-stub-variants": true }),
}));
vi.mock("./bot-settings/SkillsSection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./bot-settings/SkillsSection")>()),
  useManagedSkills: () => ({ ...fixture.skills, setReviewing: () => {}, enableReviewed: () => Promise.resolve() }),
}));
vi.mock("./bot-panel/use-memory-doc", () => ({ useMemoryDoc: () => fixture.memory }));
vi.mock("./PlaceChip", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./PlaceChip")>()),
  usePlaceViews: () => Object.fromEntries(Object.entries(fixture.places).map(([place, [policy, reachable, short]]) =>
    [place, { policy, reachable, view: { state: reachable ? "ready" : "blocked", params: {}, short, line: `${short}.`, action: null } }])),
}));
vi.mock("./bot-settings/useBotApps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./bot-settings/useBotApps")>()),
  useBotApps: () => fixture.apps,
}));
vi.mock("./bot-panel/side-panel", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./bot-panel/side-panel")>()),
  holdSidePanelForHandoff: () => fixture.holdPanel(),
}));
vi.mock("@/state/store", async (importOriginal) => {
  const store = await importOriginal<typeof import("@/state/store")>();
  return {
    ...store,
    api: (...args: unknown[]) => fixture.api(...args),
    useStore: () => ({
      state: { ...store.initialState, ...fixture.storeState },
      dispatch: fixture.dispatch,
      flushBotPatches: () => Promise.resolve(),
    }),
  };
});

const { BotSettingsDialog } = await import("./BotSettingsDialog");
const { BotPanel } = await import("./bot-panel/PanelShell");
const { PanelHero } = await import("./bot-panel/PanelHero");
const { AvatarEditorCard } = await import("./bot-panel/AvatarEditorCard");
const { DetailsTab, ModelRows } = await import("./bot-panel/DetailsTab");
const { BotConversations, NewThreadButton, ThreadsPage } = await import("./bot-panel/Conversations");
const { SettingsPage } = await import("./bot-panel/SettingsPage");
const { requestAiSwitch, resetAiSwitch } = await import("@/lib/ai-switch");
const { LibraryTab } = await import("./bot-panel/LibraryTab");
const { BotKeeps } = await import("./bot-panel/Keeps");
const { ApprovalChip } = await import("./ComposerPlusMenu");
const { callMode, setCallMode } = await import("@/lib/call-mode");
const { CloudBackendPicker } = await import("./CloudBackendPicker");
const { CloudPreference } = await import("./bot-settings/AccessSection");
const { ComputerCard, WherePage } = await import("./bot-panel/ComputerTab");
const { PageBody, AppsPage, MemoryPage, SkillsPage, FolderPage } = await import("./bot-panel/pages");
const { NewRoutineButton, RoutinesCard, RoutinesPage } = await import("./bot-panel/Routines");
const { BrowserLogins } = await import("./bot-panel/browser-logins");
const { PAGES, sectionTarget } = await import("./bot-panel/page-registry");
const { openBotSettings } = await import("./bot-panel/panel-link");
const { Card, CardLabel, ListHeading, NavRow, PageHeader, PageIntro, SettingsGroup } = await import("./bot-panel/rows");
const { BackupAis } = await import("./bot-panel/BackupAis");
const { DefaultBotHideNavRow } = await import("./DefaultBotControls");
const { VisibilitySection } = await import("./bot-settings/VisibilitySection");
const { PanelMoreMenu } = await import("./ChatMoreMenu");
const { SoulField } = await import("./SoulField");
const { LocalComputerAutoWarning } = await import("./LocalComputerAutoWarning");
const { Layer } = await import("./Layer");
const { EffortRow, ModelPicker } = await import("./ModelPicker");
const { ThreadModelsLine } = await import("./ThreadModelsLine");
const { ModelSection } = await import("./bot-settings/ModelSection");
const { RoutineEditor } = await import("./RoutinesPage");
const { SignedInSites } = await import("./SignedInSites");
const { AvatarImageGenerator } = await import("./AvatarImageGenerator");
const { AvatarFraming } = await import("./avatar-editing");
const { MascotFaceColorPicker } = await import("./MascotFaceColorPicker");
const { MascotMaterialPicker } = await import("./MascotMaterialPicker");
const { MascotBodyColorSwatch } = await import("./MascotBodyColorSwatch");
const { Switch } = await import("./SettingsPrimitives");
const { OrgSkillsCard } = await import("./bot-settings/OrgSkillsCard");
const { PackageProvenance } = await import("./bot-settings/PackageProvenance");
const { AdvancedSettingsRow } = await import("./bot-panel/AdvancedSettingsRow");
const { PopupSection, SettingPopup } = await import("./bot-panel/SettingPopup");
const { ConfirmDialog } = await import("./ConfirmDialog");
const { CheckWorkSetting } = await import("./bot-settings/CheckWorkSetting");
const { BotApiCard } = await import("./bot-settings/BotApiCard");

afterAll(() => vi.unstubAllGlobals());

type Node = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
type Rendered = { html: string; nodes: Node[] };
function nodes(value: ReactNode): Node[] {
  return Children.toArray(value).flatMap((child) => {
    if (!isValidElement(child)) return [];
    const node = child as Node;
    return [node, ...nodes(node.props.children), ...nodes(node.props.action as ReactNode), ...nodes(node.props.extra as ReactNode), ...nodes(node.props.label as ReactNode), ...nodes(node.props.hint as ReactNode)];
  });
}

function makeBot(extra: Partial<Bot> = {}): Bot {
  return {
    id: "scout", threadId: "thread-scout", name: "Scout", title: "Researcher", description: "", soul: "Be brief.",
    notifications: true, color: "green", unread: false, messages: [],
    modelSelection: { instanceId: "claude", model: "claude-opus-5-5" },
    ...extra,
  };
}

function capture(component: () => ReactNode): Rendered {
  fixture.values.length = Math.min(fixture.values.length, fixture.own);
  let tree: ReactNode = null;
  function Capture() {
    fixture.index = 0;
    tree = component();
    fixture.own = fixture.index;
    return tree;
  }
  const html = renderToStaticMarkup(createElement(Capture));
  return { html, nodes: nodes(tree) };
}

const fresh = () => {
  fixture.values = [];
  fixture.own = 0;
};
const patch = vi.fn();
const onOpen = vi.fn();
const onClose = vi.fn();
let openPopup: SettingPopupId | null = null;
const onPopup = vi.fn((next: SettingPopupId | null) => { openPopup = next; });
const derived = () => fixture.derived as never;
const panel = (bot: Bot, linkedSection: BotSettingsSection | null = null) =>
  capture(() => BotPanel({ bot, derived: derived(), linkedSection, onClose }));
const dialog = (bot: Bot) => capture(() => BotSettingsDialog({ bot }));
const botTab = (bot: Bot) => capture(() => DetailsTab({ bot, derived: derived(), onOpen }));
const modelRows = (bot: Bot) => {
  const model = capture(() => ModelRows({ bot, show: "model" }));
  const reasoning = capture(() => ModelRows({ bot, show: "reasoning" }));
  return { html: model.html + reasoning.html, nodes: [...model.nodes, ...reasoning.nodes] };
};
const settingsPage = (bot: Bot) => capture(() => SettingsPage({ bot, derived: derived(), popup: openPopup, onPopup }));
const opened = (bot: Bot, row: string, attr = "data-panel-row") => {
  click(find(settingsPage(bot), attr, row));
  return settingsPage(bot);
};
const popupOf = (rendered: Rendered) => rendered.nodes.find((node) => node.type === SettingPopup)?.props as { title: string; onClose: () => void; "data-setting-popup": string } | undefined;
const sectionTitles = (rendered: Rendered) => rendered.nodes.filter((node) => node.type === PopupSection).map((node) => node.props.title);
const library = (bot: Bot) => capture(() => LibraryTab({ bot }));
const keeps = (bot: Bot) => capture(() => BotKeeps({ bot, onOpen }));
const routinesCard = (bot: Bot) => capture(() => RoutinesCard({ bot, routines: fixture.derived.botRoutines as Routine[], onOpen }));
const draw = (node: Node) => capture(() => (node.type as (props: unknown) => ReactNode)(node.props));
const editorOf = (rendered: Rendered) => {
  const editor = rendered.nodes.find((node) => "editing" in node.props && typeof node.props.onClose === "function");
  return editor && ofType(draw(editor), RoutineEditor);
};
const find = (rendered: { nodes: Node[] }, attr: string, value: unknown = true) => {
  const found = rendered.nodes.find((node) => node.props[attr] === value);
  if (!found) throw new Error(`no node with ${attr}=${String(value)}`);
  return found;
};
const segment = (rendered: { nodes: Node[] }, attr: string) => {
  const found = rendered.nodes.find((node) => node.props.attr === attr);
  if (!found) throw new Error(`no segmented control ${attr}`);
  return found.props as { value: unknown; onChange: (value: string) => void; options: Array<{ value: string; label: unknown; disabled?: boolean }> };
};
const has = (rendered: { nodes: Node[] }, attr: string, value: unknown = true) => rendered.nodes.some((node) => node.props[attr] === value);
const ofType = (rendered: { nodes: Node[] }, type: unknown) => rendered.nodes.find((node) => node.type === type);
const click = (node: Node) => (node.props.onClick as () => void)();
const change = (node: Node, value: string) => (node.props.onChange as (event: unknown) => void)({ target: { value } });
const submit = (node: Node) => (node.props.onSubmit as (event: unknown) => void)({ preventDefault: () => {} });
const key = (node: Node, name: string, nativeEvent = { isComposing: false, keyCode: 0 }) => {
  const event = { key: name, nativeEvent, currentTarget: { blur: vi.fn() }, defaultPrevented: false, target: null, preventDefault: vi.fn(), stopPropagation: vi.fn() };
  (node.props.onKeyDown as (event: unknown) => void)(event);
  return event;
};
const openSettings = (rendered: Rendered) => click(find(rendered, "data-panel-gear", true));
const shown = (rendered: Rendered) => ({
  tab: rendered.nodes.find((node) => node.props["data-panel-tab"] !== undefined && node.props["aria-selected"] === true)?.props["data-panel-tab"],
  page: rendered.nodes.find((node) => node.type === PageBody)?.props.page,
});
const rowValue = (rendered: Rendered, page: string) => find(rendered, "data-panel-page", page).props.value;
const skill = (name: string, enabled: boolean, origin?: ManagedSkill["origin"]): ManagedSkill =>
  ({ name, description: `${name} helper`, enabled, source: "github:x/y", warnings: [], ...(origin ? { origin } : {}) });
const routine = (extra: Partial<Routine> = {}): Routine => ({
  id: "r1", name: "Morning brief", prompt: "Brief me", target: "bot", botId: "scout", runOn: "maus", enabled: true,
  schedule: { type: "daily", time: "09:00", weekdays: [1, 2, 3, 4, 5] }, durationMinutes: 15,
  nextRunAt: Date.UTC(2099, 0, 5, 9), createdAt: 1, updatedAt: 1, ...extra,
});
const app = (slug: string, scope: "read" | "write" | null) => ({
  slug, label: slug[0]!.toUpperCase() + slug.slice(1), blurb: `${slug} things`, card: { logo: null, domain: null, label: slug }, scope,
});
const engine = (extra: Partial<InstanceInfo> & { capabilities?: Record<string, unknown> } = {}) => ({
  instanceId: "claude", driverKind: "claudeAgent", snapshot: { state: "available", authenticated: true },
  capabilities: { effortLevels: ["low", "medium", "high", "max"] },
  models: { default: "claude-opus-5-5", options: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }] }, ...extra,
});
const memoryDoc = (text: string): MemoryDoc => ({ path: "MEMORY.md", text, hash: "h1", exists: true });
const switches = (html: string) => html.match(/role="switch"/g)?.length ?? 0;
const pressed = (html: string, attr: string) => [...html.matchAll(new RegExp(`${attr}="([\\w-]+)" aria-pressed="true"`, "g"))].map((match) => match[1]);

beforeEach(() => {
  fixture.advanced = false;
  fixture.setAdvanced = vi.fn();
  fixture.ownerOrAdmin = false;
  fixture.slackUrl = null;
  fresh();
  fixture.index = 0;
  fixture.dispatch = vi.fn();
  fixture.api = vi.fn(() => Promise.resolve({}));
  fixture.saveMemory = vi.fn((_bot: unknown, path: unknown, text: unknown) => Promise.resolve({ ok: true, doc: { path, text, hash: "h2", exists: true } }));
  fixture.openExternal = vi.fn(() => Promise.resolve());
  fixture.storeState = { settingsOpen: true, botSettingsSection: "overview", botSettingsExpandAccordion: false };
  fixture.skills = {
    skills: [], loading: false, working: "", error: "", reviewing: null, toggle: vi.fn(() => Promise.resolve()),
    setWorking: vi.fn(), setError: vi.fn(), refresh: vi.fn(() => Promise.resolve()), putAssignments: vi.fn(() => Promise.resolve()),
  };
  fixture.memory = { docs: null, thread: null, error: false, mine: false, setDoc: vi.fn(), reload: vi.fn(() => Promise.resolve()) };
  patch.mockReset();
  onOpen.mockReset();
  onClose.mockReset();
  openPopup = null;
  onPopup.mockClear();
  fixture.derived = {
    patch, approvalMode: "ask", engine: engine(), trustedModesAvailable: false, activeState: "idle",
    botRoutines: [], canCoordinate: true, sectionName: "General", mascotMotion: null,
    canUseConnectedApps: true, connectedAppsConfigured: true, connectedAppsEnabled: true, browserEnabled: true,
  };
  fixture.apps = { phase: "ready", apps: [], connectedSlugs: [] };
  fixture.mcp = { servers: [], error: false };
  fixture.places = {
    cloud: [true, true, "Cloud desktop"], vm: [true, true, "Private desktop"], local: [true, true, "Your screen"], browser: [true, true, "Web pages only"],
  };
  (window as unknown as { ogb?: unknown }).ogb = undefined;
});

describe("the bot panel in Simple mode", () => {
  it("has the Bot settings gear, the ⋯ menu and a × close at the end on top, the hero, and two tabs: Activity and Library", () => {
    const bot = makeBot();
    const rendered = panel(bot);
    expect(rendered.html.match(/<button[^>]*>/)![0]).toContain("data-panel-gear");
    expect(rendered.html).toMatch(/aria-label="Close settings"[^>]*><svg[^>]*lucide-x/);
    expect(ofType(rendered, PanelMoreMenu)!.props).toMatchObject({ bot, place: "home" });
    expect(find(rendered, "data-panel-gear", true).props["aria-label"]).toBe("Bot settings");
    click(find(rendered, "aria-label", "Close settings"));
    expect(onClose).toHaveBeenCalled();
    const hero = ofType(rendered, PanelHero)!;
    expect(hero.props.bot).toBe(bot);
    expect(hero.props.patch).toBe(patch);
    const tabs = [...rendered.html.matchAll(/data-panel-tab="(\w+)"[^>]*>([^<]+)<\/button>/g)].map((match) => [match[1], match[2]]);
    expect(tabs).toEqual([["details", "Activity"], ["library", "Library"]]);
    expect(shown(rendered)).toEqual({ tab: "details", page: undefined });
    expect(ofType(rendered, DetailsTab)!.props.bot).toBe(bot);
    expect(rendered.html).toContain('id="bot-settings-title"');
  });

  it("switches tabs", () => {
    const bot = makeBot();
    for (const [tab, type] of [["library", LibraryTab], ["details", DetailsTab]] as const) {
      click(find(panel(bot), "data-panel-tab", tab));
      const rendered = panel(bot);
      expect(shown(rendered).tab).toBe(tab);
      expect(ofType(rendered, type)).toBeDefined();
    }
  });

  it("opens Bot settings from the gear on any tab, with Back to Activity, and hides the gear there", () => {
    const bot = makeBot();
    click(find(panel(bot), "data-panel-tab", "library"));
    openSettings(panel(bot));
    const settings = panel(bot);
    expect(shown(settings)).toEqual({ tab: undefined, page: "settings" });
    expect(has(settings, "data-panel-gear")).toBe(false);
    expect(ofType(settings, PageHeader)!.props).toMatchObject({ back: "Activity", title: "Bot settings" });
    expect(ofType(settings, PageIntro)).toBeUndefined();
    (ofType(settings, PageHeader)!.props.onBack as () => void)();
    expect(shown(panel(bot))).toEqual({ tab: "details", page: undefined });
  });

  it("drills into a page with its intro and back, naming where Back goes", () => {
    const bot = makeBot();
    (ofType(panel(bot), DetailsTab)!.props.onOpen as (page: string) => void)("routines");
    const page = panel(bot);
    expect(shown(page)).toEqual({ tab: undefined, page: "routines" });
    expect(has(page, "role", "tablist")).toBe(false);
    expect(ofType(page, PageHeader)!.props).toMatchObject({ back: "Activity", title: "Routines" });
    expect(page.html).toContain('id="bot-settings-title"');
    (ofType(page, PageHeader)!.props.onBack as () => void)();
    expect(shown(panel(bot))).toEqual({ tab: "details", page: undefined });

    (ofType(panel(bot), DetailsTab)!.props.onOpen as (page: string) => void)("memory");
    expect(ofType(panel(bot), PageHeader)!.props).toMatchObject({ back: "Activity", title: "What it remembers" });
    expect(ofType(panel(bot), PageIntro)).toBeUndefined();
    (ofType(panel(bot), PageHeader)!.props.onBack as () => void)();

    (ofType(panel(bot), DetailsTab)!.props.onOpen as (page: string) => void)("skills");
    expect(ofType(panel(bot), PageIntro)).toBeUndefined();
    (ofType(panel(bot), PageHeader)!.props.onBack as () => void)();

    (ofType(panel(bot), DetailsTab)!.props.onOpen as (page: string) => void)("folder");
    expect(ofType(panel(bot), PageIntro)!.props.children).toBe("Where Scout keeps and edits files.");
  });

  it("puts New routine on the Routines page's header, opening the editor and closing it when the panel moves on", () => {
    const bot = makeBot();
    (ofType(panel(bot), DetailsTab)!.props.onOpen as (page: string) => void)("routines");
    const page = panel(bot);
    const add = ofType(page, NewRoutineButton)!;
    expect(ofType(page, PageBody)!.props.addingRoutine).toBe(false);
    click(add);
    expect(ofType(panel(bot), PageBody)!.props.addingRoutine).toBe(true);
    (ofType(panel(bot), PageHeader)!.props.onBack as () => void)();
    (ofType(panel(bot), DetailsTab)!.props.onOpen as (page: string) => void)("routines");
    expect(ofType(panel(bot), PageBody)!.props.addingRoutine).toBe(false);
  });

  it("opens the Threads page from Activity, with New thread and no New routine on its header", () => {
    const bot = makeBot();
    (ofType(panel(bot), DetailsTab)!.props.onOpen as (page: string) => void)("threads");
    const page = panel(bot);
    expect(shown(page)).toEqual({ tab: undefined, page: "threads" });
    expect(ofType(page, PageHeader)!.props).toMatchObject({ back: "Activity", title: "Threads" });
    expect(ofType(page, NewRoutineButton)).toBeUndefined();
    expect(ofType(page, NewThreadButton)!.props.bot).toBe(bot);
  });

  it("goes back on Escape from a page, and leaves Escape to the dialog on a tab", () => {
    const bot = makeBot();
    (ofType(panel(bot), DetailsTab)!.props.onOpen as (page: string) => void)("routines");
    const event = key(panel(bot).nodes[0]!, "Escape");
    expect(event.stopPropagation).toHaveBeenCalled();
    expect(shown(panel(bot)).page).toBeUndefined();
    const onTab = key(panel(bot).nodes[0]!, "Escape");
    expect(onTab.stopPropagation).not.toHaveBeenCalled();
  });

  it("holds a setting's pop-up open on Bot settings, and closes it when the panel moves on", () => {
    const bot = makeBot();
    openSettings(panel(bot));
    expect(ofType(panel(bot), PageBody)!.props.popup).toBeNull();
    (ofType(panel(bot), PageBody)!.props.onPopup as (popup: string) => void)("instructions");
    expect(ofType(panel(bot), PageBody)!.props.popup).toBe("instructions");
    (ofType(panel(bot), PageHeader)!.props.onBack as () => void)();
    openSettings(panel(bot));
    expect(ofType(panel(bot), PageBody)!.props.popup).toBeNull();
  });

  it("opens the avatar editor from the avatar and closes it with Escape", () => {
    const bot = makeBot();
    expect(ofType(panel(bot), AvatarEditorCard)).toBeUndefined();
    (ofType(panel(bot), PanelHero)!.props.onToggleEditor as () => void)();
    const open = panel(bot);
    const editor = ofType(open, AvatarEditorCard)!;
    expect(editor.props.onPatch).toBe(patch);
    expect(editor.props.bot).toBe(bot);
    key(open.nodes[0]!, "Escape");
    expect(ofType(panel(bot), AvatarEditorCard)).toBeUndefined();
  });

  it.each([
    ["overview", "details", undefined], ["identity", "details", undefined], ["slack", "details", "settings"],
    ["soul", "details", "settings"], ["skills", "details", "skills"], ["memory", "details", "memory"],
    ["routines", "details", "routines"], ["access", "details", "settings"], ["model", "details", "settings"],
    ["permissions", "details", "settings"], ["voice", "details", "settings"], ["visibility", "details", "settings"],
    ["history", "details", undefined], ["usage", "details", undefined],
  ] as const)("lands a deep link to %s on %s › %s", (section, tab, page) => {
    expect([sectionTarget(section).tab, sectionTarget(section).page]).toEqual([tab, page]);
    const rendered = panel(makeBot(), section);
    if (page) expect(shown(rendered).page).toBe(page);
    else expect(shown(rendered)).toEqual({ tab, page: undefined });
    if (page) expect(PAGES[page].home).toBe(tab);
  });

  it.each([
    ["soul", "instructions"], ["model", "model"], ["voice", "voice"], ["permissions", "access"], ["visibility", "access"], ["slack", "connect"],
  ] as const)("opens Bot settings with the pop-up that holds a %s link's settings: %s", (section, popup) => {
    expect(ofType(panel(makeBot(), section), PageBody)!.props).toMatchObject({ page: "settings", popup });
  });

  it("opens an Access link, as the Team Map's computer click sends, in the Where it works pop-up", () => {
    expect(sectionTarget("access")).toEqual({ tab: "details", page: "settings", anchor: "computer", popup: "where" });
    expect(ofType(panel(makeBot(), "access"), PageBody)!.props.popup).toBe("where");
  });

  // App tool grants (PluginsPanel) and the working folder (the files pane) name a Simple page; MCP servers live on the
  // apps page, and tool selection names none, so it lands where Access does.
  it.each([["apps", "apps"], ["folder", "folder"], ["mcp", "apps"], ["tools", "settings"]] as const)("lands an Access link naming %s on %s", (page, landing) => {
    try {
      openBotSettings(fixture.dispatch, "access", { page });
      expect(shown(panel(makeBot(), "access"))).toEqual({ tab: undefined, page: landing });
    } finally {
      // A link without a page lands where the section does: later tests see no trace of this one.
      openBotSettings(vi.fn(), "access");
    }
    fresh();
    expect(shown(panel(makeBot(), "access"))).toEqual({ tab: undefined, page: "settings" });
  });

  // Where it works and the signed-in sites have no page of their own in Simple mode: a link naming one opens the
  // pop-up that holds it.
  it.each([["where", "where"], ["browser", "apps"]] as const)("opens an Access link naming %s in the %s pop-up", (page, popup) => {
    try {
      openBotSettings(fixture.dispatch, "access", { page });
      expect(ofType(panel(makeBot(), "access"), PageBody)!.props).toMatchObject({ page: "settings", popup });
    } finally {
      openBotSettings(vi.fn(), "access");
    }
  });

  it("shows no switch on any tab or on Bot settings: Notifications sits in the Voice pop-up, and memory, upkeep, browser, record steps and Work until done live elsewhere", () => {
    const bot = makeBot();
    expect(switches(panel(bot).html)).toBe(0);
    expect(panel(bot).html).not.toContain('aria-label="Work until done"');
    for (const tab of ["library"]) {
      click(find(panel(bot), "data-panel-tab", tab));
      const rendered = panel(bot);
      expect(switches(rendered.html), tab).toBe(0);
      for (const text of ["Memory", "Upkeep", "Record"]) expect(rendered.html).not.toContain(`>${text}<`);
    }
    openSettings(panel(bot));
    expect(switches(panel(bot).html)).toBe(0);
    fresh();
    const voice = opened(bot, "voice");
    expect(switches(voice.html)).toBe(1);
    expect(voice.html).toContain('aria-label="Notifications"');
  });
});

describe("the hero", () => {
  const hero = (bot: Bot, editorOpen = false) =>
    capture(() => PanelHero({ bot, activeState: "idle", patch, editorOpen, onToggleEditor: vi.fn() }));

  it("labels the avatar Edit avatar and shows whether the editor is open", () => {
    const rendered = hero(makeBot(), true);
    expect(find(rendered, "data-panel-avatar").props["aria-label"]).toBe("Edit avatar");
    expect(find(rendered, "data-panel-avatar").props["aria-expanded"]).toBe(true);
    expect(rendered.html).toContain("Edit avatar");
  });

  it("renames inline: Enter saves the trimmed name, a blank name saves nothing", () => {
    const bot = makeBot();
    click(find(hero(bot), "data-panel-rename"));
    const editing = hero(bot);
    const input = find(editing, "data-panel-rename-input");
    expect(input.props.value).toBe("Scout");
    change(input, "  Nova ");
    key(find(hero(bot), "data-panel-rename-input"), "Enter");
    expect(patch).toHaveBeenLastCalledWith({ name: "Nova" });
    expect(has(hero(bot), "data-panel-rename-input")).toBe(false);

    patch.mockReset();
    click(find(hero(bot), "data-panel-rename"));
    change(find(hero(bot), "data-panel-rename-input"), "   ");
    (find(hero(bot), "data-panel-rename-input").props.onBlur as () => void)();
    expect(patch).not.toHaveBeenCalled();
  });

  it("saves a rename on blur and puts the old name back on Escape", () => {
    const bot = makeBot();
    click(find(hero(bot), "data-panel-rename"));
    change(find(hero(bot), "data-panel-rename-input"), "Atlas");
    (find(hero(bot), "data-panel-rename-input").props.onBlur as () => void)();
    expect(patch).toHaveBeenLastCalledWith({ name: "Atlas" });

    patch.mockReset();
    click(find(hero(bot), "data-panel-rename"));
    change(find(hero(bot), "data-panel-rename-input"), "Atlas");
    const input = find(hero(bot), "data-panel-rename-input");
    const event = key(input, "Escape");
    expect(event.stopPropagation).toHaveBeenCalled();
    (input.props.onBlur as () => void)();
    expect(patch).not.toHaveBeenCalled();
    expect(has(hero(bot), "data-panel-rename")).toBe(true);
  });

  it("sets the name at 17px, and shows the title line only once one is set", () => {
    expect(find(hero(makeBot()), "data-panel-rename").props.className).toContain("text-[17px]");
    const untitled = hero(makeBot({ title: "" }));
    expect(has(untitled, "data-panel-label")).toBe(false);
    expect(untitled.html).not.toContain("Add a label");
  });

  it("edits the title inline", () => {
    const bot = makeBot();
    expect(find(hero(bot), "data-panel-label").props.children).toBe("Researcher");
    click(find(hero(bot), "data-panel-label"));
    const input = find(hero(bot), "data-panel-label-input");
    expect(input.props.value).toBe("Researcher");
    change(input, "Writer");
    (find(hero(bot), "data-panel-label-input").props.onBlur as () => void)();
    expect(patch).toHaveBeenLastCalledWith({ title: "Writer" });

    click(find(hero(bot), "data-panel-label"));
    change(find(hero(bot), "data-panel-label-input"), "");
    key(find(hero(bot), "data-panel-label-input"), "Enter");
    expect(patch).toHaveBeenLastCalledWith({ title: "" });
  });
});

describe("the avatar editor", () => {
  const editor = (bot: Bot) => capture(() => AvatarEditorCard({ bot, activeState: "idle", onPatch: patch, onClose }));

  it("shows the shapes and objects and twelve colors, with the festival bodies and the faces behind More looks", () => {
    const bot = makeBot();
    const rendered = editor(bot);
    expect(rendered.html.match(/aria-label="Use the [\w ]+ body"/g)).toHaveLength(EVERYDAY_BODY_IDS.length);
    expect(rendered.html.match(/aria-label="Use \w+ mascot color"/g)).toHaveLength(12);
    expect(rendered.html).not.toContain(">Halloween<");
    expect(rendered.html).not.toContain(">Diwali<");
    expect(rendered.html).not.toContain(">Christmas<");
    expect(rendered.html).not.toContain(">Winkfold<");
    expect(has(rendered, "data-avatar-face", "idle")).toBe(false);
    expect(find(rendered, "aria-label", "Use the Cursor body").props["aria-pressed"]).toBe(true);
    click(find(rendered, "aria-label", "Use the Blob body"));
    expect(patch).toHaveBeenLastCalledWith({ mascotBody: "blob" });
    click(find(rendered, "aria-label", "Use blue mascot color"));
    expect(patch).toHaveBeenLastCalledWith({ color: "blue" });
    expect(find(rendered, "aria-label", "Use silver mascot color").props.title).toBe("Silver");
    click(find(rendered, "aria-label", "Use silver mascot color"));
    expect(patch).toHaveBeenLastCalledWith({ color: "silver" });
    expect(find(rendered, "aria-label", "Use chrome mascot color").props.title).toBe("Chrome");
    click(find(rendered, "aria-label", "Use chrome mascot color"));
    expect(patch).toHaveBeenLastCalledWith({ color: "chrome" });

    const more = find(rendered, "data-avatar-more");
    expect(more.props["aria-expanded"]).toBe(false);
    expect(rendered.html).toContain(">More looks<");
    click(more);
    const open = editor(bot);
    expect(find(open, "data-avatar-more").props["aria-expanded"]).toBe(true);
    expect(open.html.match(/aria-label="Use the [^"]+ body"/g)).toHaveLength(
      EVERYDAY_BODY_IDS.length + 30 + winkfoldPackBodies("doodles").length,
    );
    expect(open.html).toContain(">Winkfold<");
    expect(open.html).toMatch(/aria-pressed="true"[^>]*data-winkfold-pack="doodles"|data-winkfold-pack="doodles"[^>]*aria-pressed="true"/);
    expect(open.html).toContain('aria-label="Use the Side-Eye body"');
    expect(open.html).toContain(">Halloween<");
    expect(open.html).toContain(">Diwali<");
    expect(open.html).toContain(">Christmas<");
    click(find(open, "aria-label", "Use the Pumpkin body"));
    expect(patch).toHaveBeenLastCalledWith({ mascotBody: "pumpkin" });
    click(find(open, "aria-label", "Use the Kaju katli body"));
    expect(patch).toHaveBeenLastCalledWith({ mascotBody: "katli" });
    expect(find(open, "data-avatar-face", "idle").props["aria-pressed"]).toBe(true);
    click(find(open, "data-avatar-face", "proud"));
    expect(patch).toHaveBeenLastCalledWith({ mascotExpression: "proud" });
    expect(open.html).toContain(">Proud<");
  });

  it("opens More looks at once for a festival body or a chosen face", () => {
    expect(find(editor(makeBot({ mascotBody: "pumpkin" })), "data-avatar-more").props["aria-expanded"]).toBe(true);
    fresh();
    expect(find(editor(makeBot({ mascotBody: "laddu" })), "data-avatar-more").props["aria-expanded"]).toBe(true);
    fresh();
    expect(find(editor(makeBot({ mascotExpression: "proud" })), "data-avatar-more").props["aria-expanded"]).toBe(true);
    fresh();
    expect(find(editor(makeBot()), "data-avatar-more").props["aria-expanded"]).toBe(false);
  });

  it("hides the face picker for a Winkfold avatar, which has no faces", () => {
    const bot = makeBot({ mascotBody: "wf-bauhaus-dizzy" });
    let rendered = editor(bot);
    if (find(rendered, "data-avatar-more").props["aria-expanded"] !== true) {
      click(find(rendered, "data-avatar-more"));
      rendered = editor(bot);
    }
    expect(find(rendered, "data-avatar-more").props["aria-expanded"]).toBe(true);
    expect(rendered.html).toContain('aria-label="Use the Dizzy body"');
    expect(has(rendered, "data-avatar-face", "idle")).toBe(false);
  });

  it("switches back to the mascot when a body is picked over a picture", () => {
    const bot = makeBot({ avatarUrl: "/api/attachments/cat.webp", avatarCrop: "circle" });
    click(find(editor(bot), "data-avatar-tab", "bot"));
    click(find(editor(bot), "aria-label", "Use the Star body"));
    expect(patch).toHaveBeenLastCalledWith({ mascotBody: "star", avatarCrop: "mascot" });
  });

  it("resets the mascot as the Advanced card does", () => {
    click(find(editor(makeBot()), "data-avatar-reset"));
    expect(patch).toHaveBeenLastCalledWith({ avatarCrop: "mascot", color: "green", mascotExpression: null, mascotBody: "cursor", mascotFaceColor: null, mascotBodyColor: null, mascotMaterial: null });
  });

  it("picks a custom body color after the swatches, and a named swatch clears it", () => {
    const plain = ofType(editor(makeBot()), MascotBodyColorSwatch)!.props as Parameters<typeof MascotBodyColorSwatch>[0];
    const unset = capture(() => MascotBodyColorSwatch(plain));
    const ring = find(unset, "data-avatar-body-color");
    expect(ring.props["aria-pressed"]).toBe(false);
    expect(ring.props["aria-label"]).toBe("Pick a custom body color");
    const input = find(unset, "type", "color");
    expect(input.props.value).toBe("#009957");
    (input.props.onChange as (event: { target: { value: string } }) => void)({ target: { value: "#12AB9F" } });
    expect(patch).toHaveBeenLastCalledWith({ mascotBodyColor: "#12ab9f" });

    fresh();
    const tinted = editor(makeBot({ mascotBodyColor: "#12ab9f" }));
    expect(find(tinted, "aria-label", "Use green mascot color").props["aria-pressed"]).toBe(false);
    const set = capture(() => MascotBodyColorSwatch(ofType(tinted, MascotBodyColorSwatch)!.props as Parameters<typeof MascotBodyColorSwatch>[0]));
    expect(find(set, "data-avatar-body-color").props["aria-pressed"]).toBe(true);
    expect(find(set, "type", "color").props.value).toBe("#12ab9f");
    click(find(tinted, "aria-label", "Use green mascot color"));
    expect(patch).toHaveBeenLastCalledWith({ color: "green", mascotBodyColor: null });
  });

  it("edits facial feature color without changing body color or expression", () => {
    const props = ofType(editor(makeBot({ mascotFaceColor: "black" })), MascotFaceColorPicker)!.props;
    const choices = segment(capture(() => MascotFaceColorPicker(props as Parameters<typeof MascotFaceColorPicker>[0])), "data-avatar-face-color");
    expect(choices.value).toBe("black");
    expect(choices.options.map((option) => option.value)).toEqual(["white", "black"]);
    choices.onChange("white");
    expect(patch).toHaveBeenLastCalledWith({ mascotFaceColor: "white" });
  });

  it("offers the finishes only on an engine-drawn body, the default cursor included, and Flat clears one", () => {
    const fur = (bot: Bot) => {
      const props = ofType(editor(bot), MascotMaterialPicker)!.props as Parameters<typeof MascotMaterialPicker>[0];
      return capture(() => MascotMaterialPicker(props));
    };
    expect(fur(makeBot({ mascotBody: "pumpkin" })).html).toBe("");
    fresh();
    expect(fur(makeBot()).html).toContain(">Finish<");
    fresh();
    expect(fur(makeBot({ mascotBody: "cursor" })).html).toContain(">Finish<");
    fresh();
    const bare = fur(makeBot({ mascotBody: "blob" }));
    expect(bare.html).toContain(">Finish<");
    const choices = segment(bare, "data-avatar-material");
    expect(choices.value).toBe("off");
    expect(choices.options.map((option) => [option.value, option.label])).toEqual([
      ["off", "Flat"], ["matte", "Matte"], ["metallic", "Metallic"], ["fluffy", "Fluffy"],
    ]);
    for (const finish of ["matte", "metallic", "fluffy"]) {
      choices.onChange(finish);
      expect(patch).toHaveBeenLastCalledWith({ mascotMaterial: finish });
    }
    fresh();
    const furred = segment(fur(makeBot({ mascotBody: "obj-mug", mascotMaterial: "fluffy" })), "data-avatar-material");
    expect(furred.value).toBe("fluffy");
    furred.onChange("off");
    expect(patch).toHaveBeenLastCalledWith({ mascotMaterial: null });
  });

  it("generates with the shared generator, and uploads with shape and framing", () => {
    const bot = makeBot();
    click(find(editor(bot), "data-avatar-tab", "generate"));
    const generate = editor(bot);
    expect(ofType(generate, AvatarImageGenerator)!.props.botLabel).toBe("Researcher");

    click(find(generate, "data-avatar-tab", "upload"));
    const upload = editor(bot);
    expect(upload.html).toContain("Drop a picture here, or choose one");
    expect(upload.html).toContain("PNG, JPEG, GIF, or WebP · up to 10 MB");
    expect(segment(upload, "data-avatar-crop").options.map((option) => [option.value, option.disabled])).toEqual([
      ["circle", true], ["rounded", true], ["square", true],
    ]);
    expect(ofType(upload, AvatarFraming)).toBeUndefined();

    fresh();
    const pictured = makeBot({ avatarUrl: "/api/attachments/cat.webp", avatarCrop: "circle" });
    const withImage = editor(pictured);
    expect(find(withImage, "data-avatar-tab", "upload").props["aria-selected"]).toBe(true);
    expect(ofType(withImage, AvatarFraming)!.props.bot).toBe(pictured);
    expect(segment(withImage, "data-avatar-crop").value).toBe("circle");
    segment(withImage, "data-avatar-crop").onChange("square");
    expect(patch).toHaveBeenLastCalledWith({ avatarCrop: "square" });
    click(find(withImage, "aria-label", "Remove custom avatar image"));
    expect(patch).toHaveBeenLastCalledWith({ avatarUrl: null, avatarCrop: "mascot", avatarZoom: AVATAR_ZOOM_MIN, avatarFocusX: AVATAR_FOCUS_CENTER, avatarFocusY: AVATAR_FOCUS_CENTER });
  });

  it("closes on Escape without letting the dialog close settings", () => {
    const event = key(editor(makeBot()).nodes[0]!, "Escape");
    expect(onClose).toHaveBeenCalled();
    expect(event.stopPropagation).toHaveBeenCalled();
  });
});


describe("the Details tab", () => {
  it("holds the threads, the routines, the computer and what to ask, in that order, with no setup, switch or thread rows", () => {
    const rendered = botTab(makeBot({ defaultBot: { person: "me@example.test" } }));
    expect(ofType(rendered, BotConversations)!.props.bot).toMatchObject({ id: "scout" });
    expect(ofType(rendered, BotKeeps)).toBeUndefined();
    expect(ofType(rendered, RoutinesCard)!.props.routines).toBe(fixture.derived.botRoutines);
    const order = ['data-panel-card="conversations"', 'data-panel-card="routines"', 'data-panel-action="open-computer"', "data-panel-ask="]
      .map((marker) => rendered.html.indexOf(marker));
    expect(order.every((index) => index > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(rendered.html).toContain(">Threads<");
    for (const gone of ['data-panel-row="model"', 'data-panel-row="thinking"', 'data-panel-page="memory"', 'data-panel-page="skills"', 'data-panel-page="folder"',
      'data-panel-edit="soul"', 'data-panel-row="approval"', 'data-panel-row="goal"', 'data-panel-row="call-mode"', 'data-panel-page="apps"',
      'data-panel-card="conversation"', "data-panel-item="]) {
      expect(rendered.html, gone).not.toContain(gone);
    }
    expect(rendered.html).not.toContain(">Settings<");
    expect(switches(rendered.html)).toBe(0);
  });

  it("shows the computer as one row, named with the bot's name, saying whether it works, that opens the computer panel", () => {
    const card = (bot: Bot) => capture(() => ComputerCard({ bot }));
    const asleep = card(makeBot({ name: "Harsette - Orchestrator" }));
    const row = find(asleep, "data-panel-action", "open-computer");
    expect(row.props["aria-label"]).toBe("Watch: Harsette - Orchestrator's screen");
    expect(asleep.html).toContain(">Harsette - Orchestrator&#x27;s computer<");
    expect(asleep.html).toContain(">Asleep<");
    expect(card(makeBot({ busy: true })).html).toContain(">Working<");
    expect(ofType(asleep, ListHeading)!.props.children).toBe("Computer");
    expect(ofType(asleep, CardLabel)).toBeUndefined();
    expect(row.props.className).toContain("text-start");
    expect(asleep.html).toContain("bg-inset");
    click(row);
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleSettings", open: false });
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "toggleComputer", open: true });
  });

  it("holds the closing panel for the computer only when the computer is not already open", () => {
    const row = () => find(capture(() => ComputerCard({ bot: makeBot() })), "data-panel-action", "open-computer");
    fixture.holdPanel.mockClear();
    click(row());
    expect(fixture.holdPanel).toHaveBeenCalledOnce();
    fixture.storeState = { ...fixture.storeState, computerOpen: true };
    click(row());
    expect(fixture.holdPanel).toHaveBeenCalledOnce();
  });

  describe("the Model and Reasoning rows, on Bot settings", () => {
    const opus = { instanceId: "claude", model: "claude-opus-5-5" };
    const thread = (modelSelection?: Bot["modelSelection"]) => makeBot({
      modelSelection: { ...opus, effort: "low" },
      tasks: [{ threadId: "thread-scout", title: "Main", createdAt: 1, ...(modelSelection ? { modelSelection, followsBotModel: false } : {}) }],
    });
    const pickHigh = (bot: Bot) => {
      const row = ofType(modelRows(bot), EffortRow)!;
      click(capture(() => EffortRow(row.props as Parameters<typeof EffortRow>[0])).nodes
        .find((node) => node.type === "button" && node.props.children === "High")!);
      return (fixture.dispatch as ReturnType<typeof vi.fn>).mock.lastCall![0] as Record<string, unknown>;
    };
    const haiku = { instanceId: "claude", model: "claude-haiku-4-5", effort: "max" as const };
    beforeEach(() => {
      fixture.storeState = { ...fixture.storeState, instances: [engine()] };
    });

    it("shows the bot's own model, not the open conversation's", () => {
      const rendered = modelRows(thread(haiku));
      const picker = ofType(rendered, ModelPicker)!;
      expect(picker.props).toMatchObject({ contained: true });
      expect(picker.props.threadId).toBeUndefined();
      expect((picker.props.bot as Bot).modelSelection).toEqual({ ...opus, effort: "low" });
      const row = ofType(rendered, EffortRow)!;
      expect(row.props.threadId).toBeUndefined();
      expect(capture(() => EffortRow(row.props as Parameters<typeof EffortRow>[0])).html).toMatch(/aria-pressed="true"[^>]*>Low</);
    });

    it.each([true, false, null] as const)("sets the reasoning level on the bot, whatever the open conversation's model (owner: %s)", (ownerOrAdmin) => {
      fixture.ownerOrAdmin = ownerOrAdmin;
      expect(pickHigh(thread())).toEqual({ type: "setModel", botId: "scout", threadId: undefined, selection: { ...opus, effort: "high" } });
      expect(pickHigh(thread(haiku))).toEqual({ type: "setModel", botId: "scout", threadId: undefined, selection: { ...opus, effort: "high" } });
    });

    it("shows and sets the bot's model while a blank chat is open too", () => {
      fixture.storeState = { ...fixture.storeState, newChat: { session: 1, botId: "scout",
        held: [{ type: "setModel", botId: "scout", threadId: "new-chat-scout", selection: haiku }] } };
      const picker = ofType(modelRows(thread()), ModelPicker)!;
      expect(picker.props.threadId).toBeUndefined();
      expect((picker.props.bot as Bot).modelSelection).toEqual({ ...opus, effort: "low" });
      expect(pickHigh(thread())).toEqual({ type: "setModel", botId: "scout", threadId: undefined, selection: { ...opus, effort: "high" } });
    });

    it("opens the picker for the conversation a Switch AI came from, and for the bot again after", () => {
      requestAiSwitch({ botId: "scout", threadId: "thread-scout", turnId: "turn-1", place: "panel" });
      try {
        const picker = ofType(modelRows(thread(haiku)), ModelPicker)!;
        expect(picker.props.threadId).toBe("thread-scout");
        expect((picker.props.bot as Bot).modelSelection).toEqual(haiku);
      } finally {
        resetAiSwitch();
      }
      const picker = ofType(modelRows(thread(haiku)), ModelPicker)!;
      expect(picker.props.threadId).toBeUndefined();
      expect((picker.props.bot as Bot).modelSelection).toEqual({ ...opus, effort: "low" });
    });

    it("leaves the bot's picker alone for a Switch AI on another bot or in the header", () => {
      for (const intent of [{ botId: "pepper", place: "panel" }, { botId: "scout", place: "header" }] as const) {
        requestAiSwitch({ ...intent, threadId: "thread-scout", turnId: "turn-1" });
        try {
          expect(ofType(modelRows(thread(haiku)), ModelPicker)!.props.threadId).toBeUndefined();
        } finally {
          resetAiSwitch();
        }
      }
    });

    it("hands a model-variant engine's row the bot", () => {
      fixture.storeState = { ...fixture.storeState, instances: [engine({ capabilities: { modelVariants: true },
        models: { default: opus.model, options: [{ id: opus.model, label: "Opus", variants: [{ id: "deep", label: "Deep" }] }] } } as Partial<InstanceInfo>)] };
      const row = ofType(modelRows(thread({ ...opus, variant: "deep" })), EffortRow)!;
      const variants = capture(() => EffortRow(row.props as Parameters<typeof EffortRow>[0])).nodes[0]!;
      expect(variants.props.threadId).toBeUndefined();
      expect((variants.props.bot as Bot).modelSelection).toEqual({ ...opus, effort: "low" });
    });
  });

  it("shows one quiet row with no routines, whose + adds one locked to this bot in place", () => {
    const empty = routinesCard(makeBot());
    expect(empty.html).toContain(">No routines yet<");
    expect(empty.html).not.toContain(">Routines<");
    expect(empty.html).not.toContain("data-panel-card-surface");
    expect(find(empty, "data-panel-action", "new-routine").props["aria-label"]).toBe("New routine");
    expect(switches(empty.html)).toBe(0);
    expect(has(empty, "data-panel-page", "routines")).toBe(false);
    click(find(empty, "data-panel-action", "new-routine"));
    expect(onOpen).not.toHaveBeenCalled();
    expect(editorOf(routinesCard(makeBot()))!.props).toMatchObject({ lockedBotId: "scout", routine: undefined });
  });

  it("lists the first three routines, each its name and schedule on one line and a switch, and Show more opens the Routines page, even with one routine", () => {
    fixture.derived.botRoutines = [routine(), routine({ id: "r2", name: "Inbox sweep", enabled: false }), routine({ id: "r3", name: "Weekly recap" }), routine({ id: "r4", name: "Fourth" })];
    const rendered = routinesCard(makeBot());
    expect([...rendered.html.matchAll(/data-panel-routine="(\w+)"/g)].map((match) => match[1])).toEqual(["r1", "r2", "r3"]);
    expect(rendered.html).toContain(">Morning brief<");
    expect(rendered.html).toMatch(/data-panel-routine="r1" class="[^"]*hover:bg-ink\/\[0\.03\]/);
    expect(rendered.html).toContain(">Routines<");
    expect(rendered.html).not.toContain(">Fourth<");
    expect(switches(rendered.html)).toBe(3);
    expect(rendered.html).toMatch(/aria-label="Run Inbox sweep on its schedule"[^>]*role="switch" aria-checked="false"/);
    expect(rendered.html).toContain("Show more");
    click(find(rendered, "data-panel-page", "routines"));
    expect(onOpen).toHaveBeenLastCalledWith("routines");
    fixture.derived.botRoutines = [routine()];
    onOpen.mockClear();
    click(find(routinesCard(makeBot()), "data-panel-page", "routines"));
    expect(onOpen).toHaveBeenCalledWith("routines");
  });

  it("says which app a routine needs is signed out", () => {
    fixture.derived.botRoutines = [routine({ signedOut: [{ app: "gmail", name: "Gmail", at: 1 }] })];
    expect(routinesCard(makeBot()).html).toContain("Gmail needs to be reconnected.");
  });

  it("shows why routines are missing instead of No routines yet when they failed to load or could not be read", () => {
    fixture.storeState = { ...fixture.storeState, routinesLoadState: "error" };
    const failed = routinesCard(makeBot());
    expect(failed.html).not.toContain(">No routines yet<");
    expect(failed.html).toContain('data-panel-routines-failed="error"');
    expect(failed.html).toContain("Couldn&#x27;t refresh routines.");
    click(find(failed, "data-panel-page", "routines"));
    expect(onOpen).toHaveBeenLastCalledWith("routines");
    fixture.storeState = { ...fixture.storeState, routinesLoadState: "ready", config: { routinesUnreadable: true } };
    expect(routinesCard(makeBot()).html).toContain('data-panel-routines-failed="unreadable"');
  });

  it("pauses and resumes a routine from its switch, and opens its editor from its row", () => {
    const morning = routine();
    fixture.derived.botRoutines = [morning];
    const rowsOf = (rendered: Rendered) => rendered.nodes.find((node) => typeof node.props.onEdit === "function")!;
    click(find(draw(rowsOf(routinesCard(makeBot()))), "aria-label", "Run Morning brief on its schedule"));
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "updateRoutine", routineId: "r1", patch: { enabled: false } });
    (rowsOf(routinesCard(makeBot())).props.onEdit as (routine: Routine) => void)(morning);
    expect(editorOf(routinesCard(makeBot()))!.props).toMatchObject({ lockedBotId: "scout", routine: morning });
  });

  it("leaves this thread's actions to the panel's ⋯ menu, Find first and before Publish, Copy and Download, with Bot settings left to the gear", () => {
    const rendered = draw(capture(() => PanelMoreMenu({ bot: makeBot(), className: "" })).nodes[0]!);
    const items = rendered.nodes[0]!.props.items as Array<{ key: string; label: string; separatorBefore?: boolean; onSelect: () => void }>;
    expect(items.map((item) => item.key)).toEqual(["find", "start-fresh", "activity", "inspector", "publish", "copy", "download"]);
    expect(items.filter((item) => item.separatorBefore).map((item) => item.key)).toEqual(["publish"]);
    const run = (key: string) => items.find((item) => item.key === key)!.onSelect();
    run("activity");
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "toggleActivity" });
    run("inspector");
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "toggleInspector" });
  });
});

describe("the Bot settings page", () => {
  it.each(["整理文件。", "整理檔案。"])("migrates the full SOUL while retaining only %s as the description", (first) => {
    const description = `${first}${"遵守安全要求。".repeat(80)}`;
    const rendered = capture(() => SoulField({ bot: makeBot({ description, soul: "" }), onPatch: patch }));
    const migrate = rendered.nodes.find((node) => node.type === "button" && node.props.children === "Move instructions into SOUL.md");
    expect(migrate).toBeDefined();
    click(migrate!);
    expect(patch).toHaveBeenCalledExactlyOnceWith({ soul: description, description: first });
  });

  it("groups its rows under How Scout works, What it works with, Permissions and Manage bot, each a row and no control", () => {
    const rendered = settingsPage(makeBot({ defaultBot: {} }));
    expect(rendered.nodes.filter((node) => node.type === SettingsGroup).map((node) => node.props.label))
      .toEqual(["How Scout works", "What it works with", "Permissions", "Manage bot"]);
    expect(ofType(rendered, BotKeeps)).toBeDefined();
    const order = ['data-panel-edit="soul"', 'data-panel-row="model"', 'data-panel-row="voice"', 'data-panel-page="memory"', 'data-panel-page="skills"',
      'data-panel-page="folder"', 'data-panel-row="where"', 'data-panel-page="apps"', 'data-panel-row="access"', 'data-panel-row="check-work"', 'data-panel-row="advanced"',
      'data-panel-row="connect"', 'data-panel-row="default-bot-hide"']
      .map((marker) => rendered.html.indexOf(marker));
    expect(order.every((index) => index > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(rendered.nodes.filter((node) => node.type === NavRow || node.type === AdvancedSettingsRow || node.type === DefaultBotHideNavRow)).toHaveLength(10);
    expect(keeps(makeBot()).nodes.filter((node) => node.type === NavRow)).toHaveLength(3);
    expect(switches(rendered.html)).toBe(0);
    expect(popupOf(rendered)).toBeUndefined();
    for (const gone of ['data-panel-row="reasoning"', 'data-panel-row="backups"', 'data-panel-row="call-mode"', 'data-panel-row="reply-style"', 'data-panel-row="notifications"',
      "data-panel-job", 'data-panel-page="where"', 'data-panel-page="browser"', 'data-panel-page="visibility"', 'data-panel-row="acts"', 'data-panel-row="thread-acts"',
      'data-panel-row="bot-api"', 'data-panel-row="always-allow"', 'data-panel-row="slack"', 'data-panel-page="routines"', 'data-panel-action="open-computer"',
      'data-approval-choice', 'data-call-mode', 'data-reply-style', 'data-panel-row="archive"', 'data-panel-row="delete"']) {
      expect(rendered.html, gone).not.toContain(gone);
    }
  });

  it("values each row with what its pop-up holds", () => {
    fixture.storeState = { ...fixture.storeState, instances: [engine()] };
    setCallMode("live");
    try {
      const rendered = settingsPage(makeBot({ checkWork: {}, approvalMode: "ask" }));
      const value = (row: string) => find(rendered, "data-panel-row", row).props.value;
      expect(value("model")).toBe("Claude Opus 5.5");
      expect(value("voice")).toBe("Live");
      expect(value("access")).toBe("Ask for approval");
      expect(value("check-work")).toBe("On");
      expect(value("where")).toBe("Let it choose");
      expect(find(settingsPage(makeBot({ computer: "cloud" })), "data-panel-row", "where").props.value).toBe("Cloud desktop");
      expect(find(settingsPage(makeBot()), "data-panel-row", "check-work").props.value).toBe("Off");
    } finally {
      setCallMode("turns");
    }
  });

  it("opens each row's controls in a pop-up named for it, that never repeats its title inside, and closes it", () => {
    fixture.storeState = { ...fixture.storeState, instances: [engine()] };
    const bot = makeBot();
    const model = opened(bot, "model");
    expect(popupOf(model)!.title).toBe("Model");
    popupOf(model)!.onClose();
    expect(popupOf(settingsPage(bot))).toBeUndefined();
    const rows: Array<[string, string, SettingPopupId]> = [
      ["data-panel-edit", "soul", "instructions"], ["data-panel-row", "model", "model"], ["data-panel-row", "voice", "voice"], ["data-panel-page", "apps", "apps"],
      ["data-panel-row", "where", "where"], ["data-panel-row", "access", "access"], ["data-panel-row", "check-work", "check-work"], ["data-panel-row", "connect", "connect"],
    ];
    for (const [attr, row, popup] of rows) {
      click(find(settingsPage(bot), attr, row));
      expect(onPopup, row).toHaveBeenLastCalledWith(popup);
    }
    const popups: Array<[SettingPopupId, string, string[]]> = [
      ["instructions", "Instructions", ["Job"]],
      ["model", "Model", ["Reasoning", "Backup AIs"]],
      ["voice", "Voice", ["Call mode", "Reply style"]],
      ["memory", "What it remembers", []],
      ["skills", "Skills", []],
      ["folder", "Working folder", []],
      ["where", "Where Scout works", []],
      ["apps", "Apps it can use", ["Signed-in sites"]],
      ["access", "Access", ["Before Scout acts", "In this conversation"]],
      ["check-work", "Check before done", []],
      ["connect", "Connect", []],
    ];
    for (const [popup, title, sections] of popups) {
      openPopup = popup;
      const rendered = settingsPage(bot);
      expect(popupOf(rendered)!.title, popup).toBe(title);
      expect(sectionTitles(rendered), popup).toEqual(sections);
      expect(sections, popup).not.toContain(title);
    }
  });

  it("holds the engine, then Reasoning and Backup AIs, in the Model pop-up, leaving Reasoning out where the model has none", () => {
    fixture.storeState = { ...fixture.storeState, instances: [engine()] };
    const model = opened(makeBot(), "model");
    expect(model.nodes.filter((node) => node.type === ModelRows).map((node) => node.props.show)).toEqual(["model", "reasoning"]);
    expect(ofType(model, BackupAis)).toBeDefined();
    expect(sectionTitles(opened(makeBot({ modelSelection: { instanceId: "other", model: "x" } }), "model"))).toEqual(["Backup AIs"]);
  });

  it("holds where the bot works in its own pop-up, and its signed-in sites in the Apps pop-up", () => {
    openPopup = "folder";
    expect(ofType(settingsPage(makeBot()), WherePage)).toBeUndefined();
    openPopup = "where";
    expect(ofType(settingsPage(makeBot()), WherePage)!.props).toMatchObject({ bot: expect.objectContaining({ id: "scout" }) });
    const apps = opened(makeBot(), "apps", "data-panel-page");
    expect(ofType(apps, BrowserLogins)!.props).toMatchObject({ browserEnabled: true });
    expect(ofType(opened(makeBot(), "check-work"), CheckWorkSetting)!.props).toMatchObject({ bare: true });
    expect(ofType(opened(makeBot(), "connect"), BotApiCard)!.props).toMatchObject({ webhooksLink: true });
  });

  it("puts the Model row and memory, skills and folder straight in their cards, so a line divides each row", () => {
    fixture.storeState = { ...fixture.storeState, instances: [engine()] };
    const model = opened(makeBot(), "model");
    const inCard = (node: Node) => node.type === Card && isValidElement(node.props.children) && node.props.children.type === ModelRows;
    const card = model.nodes.find(inCard)?.props.children as Node | undefined;
    expect(card?.props.show).toBe("model");
    const row = capture(() => ModelRows({ bot: makeBot(), show: "model" })).html;
    expect(row).toMatch(/^<div data-panel-row="model" class="[^"]*">/);
    expect(row).not.toContain("<section");
    expect(row).not.toContain("rounded-[8px]");
    expect(keeps(makeBot()).html).toMatch(/^<button[^>]*data-panel-page="memory"/);
    expect(keeps(makeBot()).html).not.toContain("<section");
  });

  it("lists what the bot may do without asking under Before it acts, each with a button that takes it off", () => {
    const rendered = opened(makeBot({ alwaysAllow: ["Bash(git status)", "mcp__linear__list_issues"] }), "access");
    const html = rendered.html;
    expect(html.indexOf('data-panel-row="always-allow"')).toBeGreaterThan(html.indexOf("data-approval-choice"));
    expect(html).toContain(">Always allowed<");
    expect(html).toContain(">Bash(git status)<");
    click(find(rendered, "data-panel-action", "always-allow:Bash(git status)"));
    expect(patch).toHaveBeenLastCalledWith({ alwaysAllow: ["mcp__linear__list_issues"] });
  });

  it("chooses the reply style from two pills, the hint in each one's tooltip", () => {
    const style = segment(opened(makeBot(), "voice"), "data-reply-style");
    expect(style.options.map((option) => [option.value, option.label])).toEqual([["default", "Default"], ["conversational", "Conversational"]]);
    expect(style.value).toBe("default");
    style.onChange("conversational");
    expect(patch).toHaveBeenLastCalledWith({ replyStyle: "conversational" });
    expect(segment(settingsPage(makeBot({ replyStyle: "conversational" })), "data-reply-style").value).toBe("conversational");
  });

  it("turns this bot's notifications off and on, asking the system for permission only when turning them on", async () => {
    const notify = await import("@/lib/notify");
    const permission = vi.spyOn(notify, "requestNotificationPermission").mockResolvedValue("granted");
    try {
      openPopup = "voice";
      const row = (bot: Bot) => find(settingsPage(bot), "data-panel-row", "notifications");
      expect(row(makeBot()).props.checked).toBe(true);
      (row(makeBot()).props.onChange as () => void)();
      expect(patch).toHaveBeenLastCalledWith({ notifications: false });
      expect(permission).not.toHaveBeenCalled();
      (row(makeBot({ notifications: false })).props.onChange as () => void)();
      expect(patch).toHaveBeenLastCalledWith({ notifications: true });
      expect(permission).toHaveBeenCalledOnce();
    } finally {
      permission.mockRestore();
    }
  });

  it("offers Who can see it in the Access pop-up for an owner or admin of a self-hosted web home, once its config is in, and for nobody on a team", () => {
    openPopup = "access";
    const visibility = () => sectionTitles(settingsPage(makeBot({ visibility: "admins" }))).includes("Who can see it");
    fixture.ownerOrAdmin = true;
    expect(visibility()).toBe(false);
    fixture.storeState = { ...fixture.storeState, config: {} };
    expect(visibility()).toBe(true);
    expect(ofType(settingsPage(makeBot()), VisibilitySection)).toBeDefined();
    fixture.storeState = { ...fixture.storeState, config: { team: { name: "Acme" } } };
    expect(visibility()).toBe(false);
    fixture.storeState = { ...fixture.storeState, config: {} };
    fixture.ownerOrAdmin = false;
    expect(visibility()).toBe(false);
  });

  it("links to the bot's own Slack app once it has one, in the Connect pop-up under Manage bot", () => {
    expect(settingsPage(makeBot()).html.indexOf('data-panel-row="connect"')).toBeGreaterThan(settingsPage(makeBot()).html.indexOf('data-panel-row="advanced"'));
    expect(opened(makeBot(), "connect").html).not.toContain('data-panel-row="slack"');
    fixture.slackUrl = "https://admin.example.test/bots/scout/slack";
    const html = settingsPage(makeBot()).html;
    expect(html).toMatch(/data-panel-row="slack" href="https:\/\/admin\.example\.test\/bots\/scout\/slack" target="_blank" rel="noopener noreferrer"/);
    expect(html).toContain(">Slack<");
    expect(html.indexOf('data-panel-row="slack"')).toBeLessThan(html.indexOf('data-testid="bot-api"'));
  });

  it("says Sending on your behalf and app access live in Advanced mode, and opens them there", () => {
    const html = settingsPage(makeBot()).html;
    expect(html).toContain('data-panel-row="advanced"');
    expect(html).toContain("Sending on your behalf and app access are set there.");
    expect(html.indexOf('data-panel-row="advanced"')).toBeGreaterThan(html.indexOf('data-panel-row="access"'));
    click(find(capture(() => AdvancedSettingsRow()), "data-panel-row", "advanced"));
    expect(fixture.setAdvanced).toHaveBeenCalledExactlyOnceWith(true);
    expect(fixture.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "toggleSettings", open: true, section: "permissions" });
  });

  it("edits the instructions in a pop-up that Done or closing saves", () => {
    const bot = makeBot();
    const closed = settingsPage(bot);
    expect(ofType(closed, SoulField)).toBeUndefined();
    click(find(closed, "data-panel-edit", "soul"));
    expect(onPopup).toHaveBeenLastCalledWith("instructions");

    const open = settingsPage(bot);
    expect(popupOf(open)!.title).toBe("Instructions");
    expect(ofType(open, SoulField)!.props.onPatch).toBe(patch);
    expect(open.html).not.toMatch(/<label[^>]*class="(?![^"]*sr-only)[^"]*"[^>]*>Instructions</);
    click(find(open, "data-panel-done", "soul"));
    expect(onPopup).toHaveBeenLastCalledWith(null);
    openPopup = "instructions";
    onPopup.mockClear();
    popupOf(settingsPage(bot))!.onClose();
    expect(onPopup).toHaveBeenLastCalledWith(null);
  });

  it("archives and deletes the bot for its owner, through the sidebar's confirmations, and not a default bot", () => {
    expect(has(settingsPage(makeBot()), "data-panel-row", "delete")).toBe(false);
    fixture.ownerOrAdmin = true;
    const rendered = settingsPage(makeBot());
    expect(find(rendered, "data-panel-row", "archive").props.title).toBe("Archive");
    expect(find(rendered, "data-panel-row", "delete").props.danger).toBe(true);
    click(find(rendered, "data-panel-row", "delete"));
    const confirming = settingsPage(makeBot()).nodes.find((node) => node.props.kind === "delete")!;
    const dialog = ofType(draw(confirming), ConfirmDialog)!.props as { open: boolean; title: string; onConfirm: () => void };
    expect(dialog).toMatchObject({ open: true, title: "Delete Scout and all its chats?", confirmLabel: "Delete bot" });
    dialog.onConfirm();
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "deleteBot", botId: "scout" });
    expect(has(settingsPage(makeBot({ defaultBot: {} })), "data-panel-row", "archive")).toBe(false);
  });

  it("offers Ask for approval and Full access, as Advanced mode names them, with no hint text, and writes either for every conversation", () => {
    const rendered = opened(makeBot(), "access");
    const acts = segment(rendered, "data-approval-choice");
    expect(acts.options.map((option) => [option.value, option.label])).toEqual([["ask", "Ask for approval"], ["full", "Full access"]]);
    expect(acts.value).toBe("ask");
    for (const hint of ["Checks before changes", "Acts without checking", "Acts, then tells you"]) expect(rendered.html).not.toContain(`>${hint}<`);
    acts.onChange("ask");
    expect(fixture.dispatch).not.toHaveBeenCalled();
    acts.onChange("full");
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "updateBot", botId: "scout", patch: { approvalMode: "full", applyToAllThreads: true } });
    fixture.derived.approvalMode = "full";
    const full = settingsPage(makeBot());
    expect(pressed(full.html, "data-approval-choice")).toEqual(["full"]);
    expect(find(full, "data-panel-row", "access").props.value).toBe("Full access");
    segment(full, "data-approval-choice").onChange("ask");
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "updateBot", botId: "scout", patch: { approvalMode: "ask", applyToAllThreads: true } });
    expect(patch).not.toHaveBeenCalled();
  });

  it.each([["auto", "Approve for me", undefined], ["edits", "Auto-accept edits", undefined], ["custom", "Custom", "Change this in Advanced mode"]] as const)(
    "shows a bot in %s mode as a third, selected pill it cannot pick again, beside the two choices", (mode, label, tooltip) => {
      fixture.derived.approvalMode = mode;
      const rendered = opened(makeBot(), "access");
      const acts = segment(rendered, "data-approval-choice");
      expect(acts.options.map((option) => [option.value, option.label, Boolean(option.disabled)])).toEqual([["ask", "Ask for approval", false], ["full", "Full access", false], [mode, label, true]]);
      expect((acts.options[2] as { tooltip?: string }).tooltip).toBe(tooltip);
      expect(pressed(rendered.html, "data-approval-choice")).toEqual([mode]);
      acts.onChange(mode);
      expect(fixture.dispatch).not.toHaveBeenCalled();
      acts.onChange("ask");
      expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "updateBot", botId: "scout", patch: { approvalMode: "ask", applyToAllThreads: true } });
    },
  );

  it("shows Antigravity Auto as Approve for me in a third selected pill without changing the saved mode", () => {
    fixture.derived.engine = engine({ driverKind: "antigravityAgent" });
    fixture.derived.approvalMode = "auto";
    const rendered = opened(makeBot({ approvalMode: "auto" }), "access");
    const acts = segment(rendered, "data-approval-choice");
    expect(acts.options.map((option) => [option.value, option.label, Boolean(option.disabled)])).toEqual([
      ["ask", "Ask for approval", false],
      ["full", "Full access", false],
      ["auto", "Approve for me", true],
    ]);
    expect(pressed(rendered.html, "data-approval-choice")).toEqual(["auto"]);
    expect(patch).not.toHaveBeenCalled();
  });

  it("lets the approval level change while the bot is busy and says from when", () => {
    const rendered = opened(makeBot({ busy: true }), "access");
    expect(segment(rendered, "data-approval-choice").options.some((option) => option.disabled)).toBe(false);
    expect(rendered.html).toContain("The bot is working. A change applies from its next step");
    expect(settingsPage(makeBot()).html).not.toContain("The bot is working");
  });

  it("holds the conversation's approval level, the composer's choice, beside the bot's own, and values Access with both", () => {
    expect(sectionTitles(opened(makeBot(), "access"))).toEqual(["Before Scout acts"]);
    fixture.storeState = { ...fixture.storeState, instances: [engine({ displayName: "Claude" })] };
    const bot = makeBot({ tasks: [{ threadId: "thread-scout", title: "Plan", createdAt: 1, approvalMode: "full" }] });
    expect(find(settingsPage(bot), "data-panel-row", "access").props.value).toBe("Ask for approval · Full access");
    fixture.derived.approvalMode = "full";
    expect(find(settingsPage(bot), "data-panel-row", "access").props.value).toBe("Full access");
    const rendered = opened(bot, "access");
    expect(sectionTitles(rendered)).toEqual(["Before Scout acts", "In this conversation"]);
    expect(has(rendered, "data-panel-row", "thread-approval")).toBe(true);
    const choice = ofType(rendered, ApprovalChip)!.props.choice as Parameters<typeof ApprovalChip>[0]["choice"];
    expect(choice).toMatchObject({ approvalMode: "full", providerName: "Claude", driverKind: "claudeAgent" });
    choice.onSelect("ask");
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "updateTask", botId: "scout", threadId: "thread-scout", patch: { approvalMode: "ask" } });
  });

  it("chooses the call mode, Take turns or Live", () => {
    setCallMode("turns");
    try {
      const rendered = opened(makeBot(), "voice");
      expect(find(rendered, "data-panel-row", "voice").props.value).toBe("Take turns");
      const calls = segment(rendered, "data-call-mode");
      expect(calls.options.map((option) => [option.value, option.label])).toEqual([["turns", "Take turns"], ["live", "Live"]]);
      calls.onChange("live");
      expect(callMode()).toBe("live");
    } finally {
      setCallMode("turns");
    }
  });

  it("values the Apps row with the apps switched on, or None yet", () => {
    expect(rowValue(settingsPage(makeBot()), "apps")).toBe("None yet");
    fixture.apps = { phase: "ready", connectedSlugs: ["gmail", "notion", "slack"], apps: [app("gmail", "write"), app("notion", null), app("slack", "read")] };
    expect(rowValue(settingsPage(makeBot()), "apps")).toBe("Gmail, Slack");
  });

  it("lists the MCP servers the bot can use after its apps, and None yet when there are neither", () => {
    fixture.mcp.servers = [{ name: "dodopayments-remote", enabled: true }, { name: "linear", enabled: true }, { name: "paused", enabled: false }];
    expect(rowValue(settingsPage(makeBot()), "apps")).toBe("dodopayments-remote, linear");
    expect(rowValue(settingsPage(makeBot({ mcpServers: ["linear"] })), "apps")).toBe("linear");
    fixture.apps = { phase: "ready", connectedSlugs: ["gmail"], apps: [app("gmail", "write")] };
    expect(rowValue(settingsPage(makeBot({ mcpServers: ["linear"] })), "apps")).toBe("Gmail, linear");
    fixture.apps = { phase: "ready", apps: [], connectedSlugs: [] };
    expect(rowValue(settingsPage(makeBot({ mcpServers: [] })), "apps")).toBe("None yet");
  });

  it("edits the bot's job in the Instructions pop-up: saved on blur, Enter leaves the field, Escape puts it back", () => {
    const bot = makeBot();
    openPopup = "instructions";
    const job = () => find(settingsPage(bot), "data-panel-job");
    expect(job().props).toMatchObject({ value: "Researcher", placeholder: "What it does", "aria-label": "Job" });
    change(job(), "  Writer ");
    expect(job().props.value).toBe("  Writer ");
    expect(key(job(), "Enter").currentTarget.blur).toHaveBeenCalledOnce();
    (job().props.onBlur as () => void)();
    expect(patch).toHaveBeenLastCalledWith({ title: "Writer" });
    expect(job().props.value).toBe("Researcher");

    patch.mockReset();
    change(job(), "Editor");
    const escape = key(job(), "Escape");
    expect(escape.stopPropagation).toHaveBeenCalled();
    expect(job().props.value).toBe("Researcher");
    (job().props.onBlur as () => void)();
    expect(patch).not.toHaveBeenCalled();
  });

  it("keeps the job draft and focus when Enter or Escape belongs to the input method", () => {
    const bot = makeBot();
    openPopup = "instructions";
    const job = () => find(settingsPage(bot), "data-panel-job");
    change(job(), "Writer");
    for (const nativeEvent of [{ isComposing: true, keyCode: 13 }, { isComposing: false, keyCode: 229 }]) {
      for (const name of ["Enter", "Escape"]) {
        const event = key(job(), name, nativeEvent);
        expect(event.currentTarget.blur).not.toHaveBeenCalled();
        expect(event.preventDefault).not.toHaveBeenCalled();
        expect(event.stopPropagation).toHaveBeenCalled();
      }
    }
    expect(job().props.value).toBe("Writer");
  });

  it("keeps a typed job when the Instructions pop-up closes before the field blurs, as a click outside does", () => {
    const bot = makeBot();
    openPopup = "instructions";
    change(find(settingsPage(bot), "data-panel-job"), "Analyst");
    popupOf(settingsPage(bot))!.onClose();
    expect(patch).toHaveBeenLastCalledWith({ title: "Analyst" });
    expect(onPopup).toHaveBeenLastCalledWith(null);
  });

  it("flags SOUL.md edited outside the app on the Instructions row, and nowhere when it was not", () => {
    const drifted = settingsPage(makeBot({ soulDrift: true }));
    expect(find(drifted, "data-panel-edit", "soul").props.hint).toBeDefined();
    expect(drifted.html).toContain("data-panel-soul-drift");
    expect(drifted.html).toContain("SOUL.md on disk was edited outside the app.");
    expect(settingsPage(makeBot()).html).not.toContain("data-panel-soul-drift");
  });

  it("leaves Reasoning out of the Model pop-up when the engine has variants but this model offers none", () => {
    fixture.storeState = { ...fixture.storeState, instances: [engine({ capabilities: { modelVariants: true } })] };
    expect(sectionTitles(opened(makeBot(), "model"))).toEqual(["Backup AIs"]);
  });

  it("mounts the warning before Auto on this computer in its own layer on <body>, so it shows over the Access pop-up", () => {
    openPopup = "access";
    const layers = settingsPage(makeBot()).nodes.filter((node) => node.type === Layer);
    expect(layers.some((layer) => nodes(layer.props.children).some((node) => node.type === LocalComputerAutoWarning))).toBe(true);
  });

  it("draws Archive and Delete as actions, with no drill-in chevron", () => {
    fixture.ownerOrAdmin = true;
    const rendered = settingsPage(makeBot());
    expect(find(rendered, "data-panel-row", "archive").props.drill).toBe(false);
    expect(find(rendered, "data-panel-row", "delete").props.drill).toBe(false);
  });
});

describe("the Library tab", () => {
  it("says what it will hold while the bot has made nothing, and holds nothing else", () => {
    const rendered = library(makeBot());
    expect(rendered.html).toContain('data-panel-empty="library"');
    expect(rendered.html).not.toContain("data-panel-page");
  });
});

describe("what the bot keeps, on Bot settings", () => {
  it("shows no count on What it remembers, only Nothing yet when it is empty or Off, and opens its controls", () => {
    expect(rowValue(keeps(makeBot()), "memory")).toBeUndefined();
    fixture.memory.docs = [memoryDoc("# Notes\n- Likes short replies\n- Uses Resolve\n- Works nights\n")];
    const rendered = keeps(makeBot());
    expect(rowValue(rendered, "memory")).toBeUndefined();
    click(find(rendered, "data-panel-page", "memory"));
    expect(onOpen).toHaveBeenLastCalledWith("memory");
    fixture.memory.docs = [memoryDoc("# Empty\n")];
    expect(rowValue(keeps(makeBot()), "memory")).toBe("Nothing yet");
    fixture.memory.thread = { ...memoryDoc("- Acme NDA: two years\n"), path: "memory/threads/t1.md", scoped: true };
    expect(rowValue(keeps(makeBot()), "memory")).toBeUndefined();
    expect(rowValue(keeps(makeBot({ memoryEnabled: false })), "memory")).toBe("Off");
  });

  it("values Skills by how many are on, and opens its controls", () => {
    expect(rowValue(keeps(makeBot()), "skills")).toBe("None");
    fixture.skills.skills = [skill("triage", true), skill("summarise", false), skill("deploy", true)];
    const rendered = keeps(makeBot());
    expect(rowValue(rendered, "skills")).toBe(2);
    click(find(rendered, "data-panel-page", "skills"));
    expect(onOpen).toHaveBeenLastCalledWith("skills");
    fixture.skills.loading = true;
    expect(rowValue(keeps(makeBot()), "skills")).toBeUndefined();
  });

  it("values Working folder as Private or the folder's short name, and opens its controls", () => {
    const rendered = keeps(makeBot());
    expect(rowValue(rendered, "folder")).toBe("Private");
    click(find(rendered, "data-panel-page", "folder"));
    expect(onOpen).toHaveBeenLastCalledWith("folder");
    expect(rowValue(keeps(makeBot({ cwd: "/Users/omkar/Projects/site" })), "folder")).toBe("/Users/omkar/Projects/site");
  });
});

describe("the Where it works page", () => {
  const where = (bot: Bot) => capture(() => WherePage({ bot, derived: derived() }));
  const choices = (rendered: Rendered) => rendered.nodes.filter((node) => node.props["data-panel-choice"] !== undefined)
    .map((node) => [node.props["data-panel-choice"], node.props.title, Boolean(node.props.disabled), node.props.checked]);
  const choose = (rendered: Rendered, value: string) => click(find(rendered, "data-panel-choice", value));

  it.each([undefined, "cloud"] as const)("offers the hosted desktop backend for an existing bot kept on %s", (computer) => {
    fixture.storeState = { ...fixture.storeState, config: { vps: { sshAlias: "fixture-vps" } } };
    const bot = makeBot({ computer, cloudBackend: "box" });
    const preference = ofType(where(bot), CloudPreference);
    expect(preference).toBeDefined();
    expect(preference!.props).toMatchObject({ bot, patch });
    expect(where(bot).html).toContain("Self-hosted VPS");
    const picker = ofType(capture(() => CloudPreference({ bot, patch })), CloudBackendPicker)!;
    (picker.props.onChange as (backend: string) => void)("vps");
    expect(patch).toHaveBeenLastCalledWith({ cloudBackend: "vps" });
    (picker.props.onChange as (backend: string) => void)("box");
    expect(patch).toHaveBeenLastCalledWith({ cloudBackend: "box" });
  });

  it.each(["local", "browser", "vm", "off"] as const)("does not offer a hosted backend for a bot kept on %s", (computer) => {
    expect(where(makeBot({ computer })).html).not.toContain("Self-hosted VPS");
  });

  it("does not offer a hosted backend on a Cloud home", () => {
    fixture.storeState = { ...fixture.storeState, config: { cloudHome: true } };
    expect(where(makeBot()).html).not.toContain("Self-hosted VPS");
  });

  it("offers Let it choose, this computer, the bot's browser, the Cloud desktop and the private desktop, with the chosen one checked", () => {
    // The tests run on no platform in particular, so this computer is a PC; a Mac says This Mac.
    expect(choices(where(makeBot()))).toEqual([
      ["auto", "Let it choose", false, true], ["local", "This PC", false, false], ["browser", "Browser", false, false], ["cloud", "Cloud desktop", false, false],
      ["vm", "Private desktop", false, false],
    ]);
    expect(where(makeBot()).html).toContain('role="radiogroup"');
  });

  it("saves each place through the bot patch, and sends nothing for the place already chosen", () => {
    const rendered = where(makeBot());
    choose(rendered, "cloud");
    expect(patch).toHaveBeenLastCalledWith({ computer: "cloud" });
    choose(rendered, "local");
    expect(patch).toHaveBeenLastCalledWith({ computer: "local" });
    choose(rendered, "browser");
    expect(patch).toHaveBeenLastCalledWith({ computer: "browser", browser: true });
    choose(rendered, "vm");
    expect(patch).toHaveBeenLastCalledWith({ computer: "vm" });
    choose(where(makeBot({ computer: "cloud" })), "auto");
    expect(patch).toHaveBeenLastCalledWith({ computer: null });
    patch.mockReset();
    choose(where(makeBot({ computer: "cloud" })), "cloud");
    expect(patch).not.toHaveBeenCalled();
  });

  it("shows a bot kept Off as a last, checked choice it cannot pick again", () => {
    const rendered = where(makeBot({ computer: "off" }));
    expect(choices(rendered).at(-1)).toEqual(["off", "Off", true, true]);
    choose(rendered, "off");
    expect(patch).not.toHaveBeenCalled();
    choose(rendered, "auto");
    expect(patch).toHaveBeenLastCalledWith({ computer: null });
  });

  it("holds a place the bot cannot use with the reason as its hint, and leaves out the Cloud desktop when none is offered", () => {
    fixture.places.cloud = [true, false, "Not ready"];
    expect(find(where(makeBot()), "data-panel-choice", "cloud").props).toMatchObject({ disabled: true, hint: "Not ready." });
    fixture.places.cloud = [false, false, "Not offered"];
    fixture.places.vm = [false, false, "Not offered"];
    expect(choices(where(makeBot())).map(([value]) => value)).toEqual(["auto", "local", "browser"]);
    // A bot already kept on the private desktop still shows it, checked.
    expect(choices(where(makeBot({ computer: "vm" }))).at(-1)).toEqual(["vm", "Private desktop", true, true]);
    fixture.places.local = [false, false, "Not offered"];
    fixture.places.browser = [false, false, "Not offered"];
    expect(choices(where(makeBot())).map(([value]) => value)).toEqual(["auto"]);
    expect(choices(where(makeBot({ computer: "browser" }))).map(([value, , disabled]) => [value, disabled])).toEqual([["auto", false], ["browser", true]]);
  });

  it("names the browser My Chrome when the bot's profile is the person's own Chrome", () => {
    fixture.storeState = { ...fixture.storeState, config: { browserEngine: { myChrome: true }, browserProfiles: [{ id: "bank", name: "Bank", browser: "chrome" }] } };
    expect(find(where(makeBot({ browserProfile: "bank" })), "data-panel-choice", "browser").props.title).toBe("My Chrome");
    expect(find(where(makeBot()), "data-panel-choice", "browser").props.title).toBe("Browser");
  });

  it("says where the bot works right now when that is not the place chosen", () => {
    const html = where(makeBot({ computer: "cloud", tasks: [{ threadId: "thread-scout", title: "Main", surface: "local" }] as Bot["tasks"] })).html;
    expect(html).toContain("Right now: This PC");
  });

  it("warns before this computer for a bot that decides alone", () => {
    fixture.derived.approvalMode = "auto";
    const bot = makeBot();
    choose(where(bot), "local");
    expect(patch).not.toHaveBeenCalled();
    const warning = ofType(where(bot), LocalComputerAutoWarning)!;
    expect(warning.props.open).toBe(true);
    (warning.props.onConfirm as () => void)();
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "updateBot", botId: "scout", patch: { computer: "local", acknowledgeLocalAuto: true } });
  });
});

describe("the drill-in pages", () => {
  const PAGE = {
    settings: SettingsPage, apps: AppsPage, routines: RoutinesPage, threads: ThreadsPage, memory: MemoryPage, skills: SkillsPage, folder: FolderPage,
  } as const;
  // The walker reads only what a component returns, so each page is called as the function PageBody picks.
  const body = (page: keyof typeof PAGE, bot = makeBot()) => capture(() => PAGE[page]({ bot, derived: derived() }) as ReactNode);

  it("draws one component per Simple page", () => {
    for (const page of Object.keys(PAGE) as Array<keyof typeof PAGE>) {
      const picked = ofType(capture(() => PageBody({ page, bot: makeBot(), derived: derived() }) as ReactNode), PAGE[page])!;
      expect(picked.props.bot, page).toMatchObject({ id: "scout" });
    }
  });
  const row = (rendered: { nodes: Node[] }, id: string) => find(rendered, "data-panel-row", id);

  it("gives each connected app one switch that writes the same scopes as Access, with no scopes or tool grants", () => {
    fixture.apps = { phase: "ready", connectedSlugs: ["github", "gmail", "slack"], apps: [app("github", "write"), app("gmail", "write"), app("slack", "write")] };
    const rendered = body("apps");
    expect(switches(rendered.html)).toBe(3);
    expect(rendered.html).not.toContain("Let Scout use apps");
    expect(rendered.html).not.toContain("Read only");
    expect(rendered.html).not.toContain("github things");
    click(find(rendered, "aria-label", "Scout can use Github"));
    expect(patch).toHaveBeenLastCalledWith({ connectorScopes: { apps: { gmail: "write", slack: "write" } } });

    fixture.apps = { phase: "ready", connectedSlugs: ["github", "gmail", "slack"], apps: [app("github", null), app("gmail", "read"), app("slack", "write")] };
    const scoped = body("apps", makeBot({ connectorScopes: { apps: { gmail: "read", slack: "write" } } }));
    expect(find(scoped, "aria-label", "Scout can use Github").props.checked).toBe(false);
    click(find(scoped, "aria-label", "Scout can use Github"));
    expect(patch).toHaveBeenLastCalledWith({ connectorScopes: { apps: { gmail: "read", slack: "write", github: "write" } } });
  });

  it("switching an app on while apps are off for the bot turns them on with only that app", () => {
    fixture.derived.connectedAppsEnabled = false;
    fixture.apps = { phase: "ready", connectedSlugs: ["gmail", "slack"], apps: [app("gmail", null), app("slack", null)] };
    click(find(body("apps", makeBot({ composio: false })), "aria-label", "Scout can use Gmail"));
    expect(patch).toHaveBeenLastCalledWith({ connectorScopes: { apps: { gmail: "write" } }, composio: true });
    patch.mockReset();
    click(find(body("apps", makeBot({ composio: false, connectorScopes: { apps: { slack: "write" } } })), "aria-label", "Scout can use Gmail"));
    expect(patch).toHaveBeenLastCalledWith({ connectorScopes: { apps: { slack: "write", gmail: "write" } }, composio: true });
  });

  it("says what it knows about the apps: checking, unreadable, empty or unusable, and leads to the catalog", () => {
    fixture.apps = { phase: "loading", apps: [], connectedSlugs: [] };
    expect(body("apps").html).toContain("Checking…");
    fixture.apps = { phase: "unknown", apps: [], connectedSlugs: [] };
    expect(body("apps").html).toContain("Couldn&#x27;t check your apps just now.");
    fixture.apps = { phase: "ready", apps: [], connectedSlugs: [] };
    const empty = body("apps");
    expect(empty.html).toContain("No apps connected yet.");
    click(find(empty, "data-panel-link", "add-app"));
    expect((fixture.dispatch as ReturnType<typeof vi.fn>).mock.calls).toEqual([
      [{ type: "toggleSettings", open: false }],
      [{ type: "togglePlugins", open: true, surface: "apps" }],
    ]);
    fixture.derived.canUseConnectedApps = false;
    fixture.apps = { phase: "ready", connectedSlugs: ["gmail"], apps: [app("gmail", "write")] };
    const cannot = body("apps");
    expect(cannot.html).toContain("The model Scout runs on can&#x27;t use apps.");
    expect(switches(cannot.html)).toBe(0);
  });

  it("lists MCP servers under Apps and changes the selected server only", async () => {
    const savedBot = makeBot({ mcpServers: ["linear"] });
    fixture.api = vi.fn(async (path) => path === "/api/bots/scout" ? { bot: savedBot } : { servers: [] });
    fixture.mcp.servers = [{ name: "dodopayments-remote", enabled: true }, { name: "linear", enabled: true }];
    const rendered = body("apps");
    expect(rendered.html).toContain("MCP servers");
    expect(find(rendered, "aria-label", "Scout can use dodopayments-remote").props.checked).toBe(true);
    click(find(rendered, "aria-label", "Scout can use dodopayments-remote"));
    await vi.waitFor(() => expect(fixture.dispatch).toHaveBeenCalledWith({ type: "botPatched", bot: savedBot }));
    expect(fixture.api).toHaveBeenCalledWith("/api/bots/scout", expect.objectContaining({
      method: "PATCH",
      body: JSON.stringify({ mcpSwitch: { name: "dodopayments-remote", on: false } }),
    }));
    const narrowed = body("apps", savedBot);
    expect(find(narrowed, "aria-label", "Scout can use dodopayments-remote").props.checked).toBe(false);
    click(find(narrowed, "aria-label", "Scout can use dodopayments-remote"));
    await vi.waitFor(() => expect(fixture.dispatch).toHaveBeenCalledTimes(2));
    expect(fixture.api).toHaveBeenCalledWith("/api/bots/scout", expect.objectContaining({
      method: "PATCH",
      body: JSON.stringify({ mcpSwitch: { name: "dodopayments-remote", on: true } }),
    }));
  });

  it("keeps a selected-only server choice local to the new-bot draft", () => {
    const patchDraft = vi.fn();
    fixture.api = vi.fn();
    fixture.mcp.servers = [{ name: "notes", enabled: true }, { name: "search", enabled: true, optIn: true }];
    const rendered = capture(() => McpServersCard({ bot: makeBot(), patchDraft }));
    click(find(rendered, "aria-label", "Let this bot use search"));
    expect(patchDraft).toHaveBeenCalledExactlyOnceWith({ mcpServers: ["notes", "search"] });
    expect(fixture.api).not.toHaveBeenCalled();
  });

  it("shows a server that is off everywhere or for this bot as a disabled switch with why, and ignores it while busy", () => {
    fixture.mcp.servers = [{ name: "paused", enabled: false }, { name: "linear", enabled: true, offFor: ["scout"] }];
    const rendered = body("apps");
    expect(find(rendered, "aria-label", "Scout can use paused").props).toMatchObject({ checked: false, disabled: true });
    expect(rendered.html).toContain("Switched off in Apps");
    expect(rendered.html).toContain("Off for Scout, because it doesn&#x27;t start for them.");
    expect(find(rendered, "aria-label", "Scout can use linear").props.disabled).toBe(false);

    const busy = body("apps", makeBot({ busy: true }));
    expect(find(busy, "aria-label", "Scout can use linear").props.disabled).toBe(true);
    click(find(busy, "aria-label", "Scout can use linear"));
    expect(fixture.api).not.toHaveBeenCalled();
  });

  it("draws no MCP card while loading or when the bot has no server, and says so when the list cannot load", () => {
    fixture.mcp = { servers: null, error: false };
    expect(body("apps").html).not.toContain("MCP servers");
    fixture.mcp = { servers: [{ name: "theirs", enabled: true, bot: "other" }], error: false };
    expect(body("apps").html).not.toContain("MCP servers");
    fixture.mcp = { servers: null, error: true };
    const failed = body("apps");
    expect(failed.html).toContain("Could not refresh MCP servers.");
    expect(switches(failed.html)).toBe(0);
  });

  it("lists every routine with a switch, its last run and its run logs, says to ask in chat, and opens the editor locked to this bot when adding", () => {
    fixture.storeState = { ...fixture.storeState, routineRuns: [] };
    fixture.derived.botRoutines = [routine(), routine({ id: "r2", name: "Inbox sweep" }), routine({ id: "r3", name: "Weekly recap" }), routine({ id: "r4", name: "Fourth" })];
    const rendered = body("routines");
    expect(switches(rendered.html)).toBe(4);
    expect(rendered.html).toMatch(/aria-label="Run Morning brief on its schedule"[^>]*role="switch" aria-checked="true"/);
    expect(rendered.html).toContain("Or just ask Scout in chat: “every weekday at 8, send me a summary”.");
    expect(rendered.html).not.toContain("Open schedules");
    expect(rendered.html).toContain('aria-label="Run logs for Morning brief"');
    expect(rendered.html).toContain("Not run yet");
    expect(editorOf(rendered)).toBeUndefined();
    const adding = capture(() => RoutinesPage({ bot: makeBot(), derived: derived(), adding: true, onAdding: () => {} }));
    expect(editorOf(adding)!.props).toMatchObject({ lockedBotId: "scout", routine: undefined });
  });

  it("says what routines are while the bot has none, without opening the editor on its own", () => {
    fixture.storeState = { ...fixture.storeState, routinesLoadState: "ready" };
    const rendered = body("routines");
    expect(rendered.html).toContain("Jobs this bot runs on a schedule, like a news roundup every morning.");
    expect(editorOf(rendered)).toBeUndefined();
  });

  it("is MEMORY.md as plain text, with this conversation's notes above it when it keeps them, and nothing else", () => {
    fixture.memory.docs = [memoryDoc("# Notes\n- Likes short replies\n\n- Uses Resolve Studio\n")];
    const rendered = body("memory");
    expect(rendered.html).toContain("# Notes\n- Likes short replies\n\n- Uses Resolve Studio");
    expect(rendered.html).toContain('data-memory-scope="everywhere"');
    expect(rendered.html).not.toContain('data-memory-scope="thread"');
    expect(switches(rendered.html)).toBe(0);
    for (const text of ["Memory upkeep", "Tidy now", "Obsidian", "Daily logs", "Journal", "Edit as text", "Full window"]) expect(rendered.html).not.toContain(text);
    expect(has(rendered, "data-panel-form", "memory-add")).toBe(false);
    fixture.memory.thread = { ...memoryDoc("- Acme NDA: two years\n"), path: "memory/threads/t1.md", scoped: true };
    const scoped = body("memory").html;
    expect(scoped.indexOf("This thread")).toBeGreaterThan(-1);
    expect(scoped.indexOf("This thread")).toBeLessThan(scoped.indexOf("Everywhere"));
    expect(scoped).toContain("- Acme NDA: two years");
  });

  it("says when memory is off, empty or unreadable", () => {
    expect(body("memory", makeBot({ memoryEnabled: false })).html).toContain("Memory is off for Scout.");
    expect(body("memory", makeBot({ memoryEnabled: false })).html).not.toContain("textarea");
    fixture.memory.docs = [memoryDoc("")];
    expect(body("memory").html).toContain("Nothing remembered here yet. Write anything you want it to know.");
    fixture.memory = { ...fixture.memory, docs: null, error: true };
    expect(body("memory").html).toContain("Couldn&#x27;t read the memory file just now.");
  });

  it("switches skills, removes one, adds one from a link and opens the Skills page", async () => {
    const off = skill("summarise", false);
    const shared = skill("triage", true, "library");
    fixture.skills.skills = [shared, off];
    const rendered = body("skills");
    expect(row(rendered, "skill:summarise").props).toMatchObject({ checked: false, label: "Use summarise", hint: "summarise helper", disabled: false });
    (row(rendered, "skill:summarise").props.onChange as () => void)();
    expect(fixture.skills.toggle).toHaveBeenCalledWith(off);
    expect(rendered.html).not.toContain("Write a command");

    click(find(rendered, "data-panel-action", "remove-skill:summarise"));
    await Promise.resolve();
    expect(fixture.api).toHaveBeenCalledWith("/api/bots/scout/skills/summarise", { method: "DELETE" });
    await Promise.resolve();
    expect(fixture.skills.refresh).toHaveBeenCalled();
    click(find(rendered, "data-panel-action", "remove-skill:triage"));
    expect(fixture.api).toHaveBeenCalledWith("/api/bots/scout/skills/triage", { method: "DELETE" });
    expect(fixture.skills.putAssignments).not.toHaveBeenCalled();
    fixture.skills.skills = [skill("pdf", true, "imported"), skill("engine-notes", true, "native")];
    expect(has(body("skills"), "data-panel-action", "remove-skill:pdf")).toBe(false);
    expect(has(body("skills"), "data-panel-action", "remove-skill:engine-notes")).toBe(false);
    fixture.skills.skills = [shared, off];

    (find(rendered, "data-panel-form", "skill-import").props.onChange as (value: string) => void)("owner/repo");
    (find(body("skills"), "data-panel-form", "skill-import").props.onSubmit as () => void)();
    await Promise.resolve();
    expect(fixture.api).toHaveBeenCalledWith("/api/bots/scout/skills", { method: "POST", body: JSON.stringify({ source: "owner/repo" }) });

    click(find(rendered, "data-panel-link", "browse-skills"));
    expect(fixture.openExternal).not.toHaveBeenCalled();
    expect((fixture.dispatch as ReturnType<typeof vi.fn>).mock.calls.slice(-2)).toEqual([
      [{ type: "toggleSettings", open: false }],
      [{ type: "showSkills", botId: "scout" }],
    ]);
    fixture.skills.working = "triage";
    expect(row(body("skills"), "skill:summarise").props.disabled).toBe(true);
    fixture.skills.skills = [];
    expect(body("skills").html).toContain("No skills yet.");
  });

  it("passes the desktop picker's skill files to the bot import route and keeps cancellation a no-op", async () => {
    const action = "choose-skill-folder";
    expect(has(body("skills"), "data-panel-link", action)).toBe(false);
    const files = [{ path: "SKILL.md", base64: "YQ==", executable: false }];
    const pickSkillFolder = vi.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ files, skipped: [{ path: ".git/", reason: "hidden" }], skippedCount: 1 });
    (window as unknown as { ogb: unknown }).ogb = { pickSkillFolder, remoteClient: { active: true } };
    expect(has(body("skills"), "data-panel-link", action)).toBe(false);
    (window as unknown as { ogb: unknown }).ogb = { pickSkillFolder };
    fixture.api = vi.fn(async () => ({ imported: [{ name: "pdf-forms", files: 1, scripts: 0, skipped: [], skippedCount: 0 }] }));

    click(find(body("skills"), "data-panel-link", action));
    expect(find(body("skills"), "data-panel-link", action).props.disabled).toBe(true);
    await Promise.resolve();
    expect(fixture.api).not.toHaveBeenCalled();
    click(find(body("skills"), "data-panel-link", action));
    await Promise.resolve();
    expect(fixture.api).toHaveBeenCalledExactlyOnceWith("/api/bots/scout/skills?from=folder", {
      method: "POST", redirect: "error", body: JSON.stringify({ files }),
    });
    await Promise.resolve();
    expect(fixture.skills.refresh).toHaveBeenCalledOnce();
    expect(body("skills").html).toContain("Left out: .git/ (hidden).");
  });

  it("offers the organization's skills on the skills page, and says on Bot settings where an installed bot came from", async () => {
    const offered = ofType(body("skills"), OrgSkillsCard)!;
    expect(offered.props.bot).toMatchObject({ id: "scout" });
    (offered.props.onAdded as () => void)();
    expect(fixture.skills.refresh).toHaveBeenCalled();
    expect(ofType(settingsPage(makeBot()), PackageProvenance)?.props.bot).toMatchObject({ id: "scout" });
  });

  it("keeps the bot's own private folder, or a folder chosen with the native picker, saved through the bot route", async () => {
    const pickFolder = vi.fn(() => Promise.resolve("/Users/omkar/Projects/site"));
    (window as unknown as { ogb: unknown }).ogb = { pickFolder };
    const rendered = body("folder");
    expect(find(rendered, "data-panel-choice", "private").props.checked).toBe(true);
    expect(find(rendered, "data-panel-choice", "pick").props.checked).toBe(false);
    expect(has(rendered, "data-panel-action", "pick-folder")).toBe(false);
    expect(rendered.html).not.toContain("Changed in this chat");
    click(find(rendered, "data-panel-choice", "pick"));
    await Promise.resolve();
    expect(pickFolder).toHaveBeenCalledWith(undefined);
    await Promise.resolve();
    expect(fixture.api).toHaveBeenCalledWith("/api/bots/scout", { method: "PATCH", body: JSON.stringify({ cwd: "/Users/omkar/Projects/site" }) });

    fresh();
    const chosen = body("folder", makeBot({ cwd: "/Users/omkar/Projects/site" }));
    expect(find(chosen, "data-panel-choice", "pick").props.checked).toBe(true);
    expect(chosen.html).toContain("/Users/omkar/Projects/site");
    click(find(chosen, "data-panel-action", "pick-folder"));
    expect(pickFolder).toHaveBeenLastCalledWith("/Users/omkar/Projects/site");
    click(find(chosen, "data-panel-choice", "private"));
    expect(fixture.api).toHaveBeenLastCalledWith("/api/bots/scout", { method: "PATCH", body: JSON.stringify({ cwd: null }) });
  });

  it("takes a typed path where there is no native picker", () => {
    const rendered = body("folder");
    click(find(rendered, "data-panel-choice", "pick"));
    const typed = body("folder");
    expect(find(typed, "data-panel-choice", "pick").props.checked).toBe(true);
    const form = find(typed, "data-panel-form", "folder-path");
    change(nodes(form.props.children).find((node) => node.type === "input")!, "/tmp/work");
    submit(find(body("folder"), "data-panel-form", "folder-path"));
    expect(fixture.api).toHaveBeenLastCalledWith("/api/bots/scout", { method: "PATCH", body: JSON.stringify({ cwd: "/tmp/work" }) });
  });

  it("on a Cloud shares a folder of this computer from My Cloud's own page, and elsewhere says where to, in place of a path box nobody can fill", async () => {
    fixture.storeState = { ...fixture.storeState, config: { cloudHome: true } };
    const rendered = body("folder");
    expect(find(rendered, "data-panel-choice", "private").props.checked).toBe(true);
    expect(has(rendered, "data-panel-choice", "pick")).toBe(false);
    expect(has(rendered, "data-panel-form", "folder-path")).toBe(false);
    expect(rendered.html).toContain("Files");
    expect(rendered.html).not.toContain("Nothing on this computer is touched");

    expect(has(rendered, "data-panel-link", "share-folder")).toBe(false);

    const shareFolder = vi.fn(() => Promise.resolve({ name: "Clients" }));
    (window as unknown as { ogb: unknown }).ogb = { home: { shareFolder } };
    click(find(body("folder"), "data-panel-link", "share-folder"));
    await Promise.resolve(); await Promise.resolve();
    expect(shareFolder).toHaveBeenCalledOnce();
    expect(body("folder").html).toContain("“Clients” is shared");
    expect(fixture.api).not.toHaveBeenCalled();
    fixture.storeState = { ...fixture.storeState, config: { cloudHome: true, team: { id: "t", name: "Team" } } };
    expect(has(body("folder"), "data-panel-link", "share-folder")).toBe(false);
    fixture.storeState = { ...fixture.storeState, config: { cloudHome: true } };
    (window as unknown as { ogb: unknown }).ogb = {};

    const set = body("folder", makeBot({ cwd: "/data/Synced/mac/site" }));
    expect(find(set, "data-panel-choice", "pick").props.checked).toBe(true);
    click(find(set, "data-panel-choice", "private"));
    expect(fixture.api).toHaveBeenLastCalledWith("/api/bots/scout", { method: "PATCH", body: JSON.stringify({ cwd: null }) });
  });

  it("closes the Apps pop-up before Open browser shows the browser", () => {
    fixture.ownerOrAdmin = true;
    (ofType(opened(makeBot(), "apps", "data-panel-page"), BrowserLogins)!.props.onOpenBrowser as () => void)();
    expect(onPopup).toHaveBeenLastCalledWith(null);
    const dispatch = vi.mocked(fixture.dispatch);
    expect(dispatch).toHaveBeenCalledWith({ type: "toggleSettings", open: false });
    expect(dispatch).toHaveBeenCalledWith({ type: "toggleComputer", open: true });
    const shows = dispatch.mock.calls.findIndex(([action]) => (action as { type: string }).type === "toggleComputer");
    expect(onPopup.mock.invocationCallOrder.at(-1)!).toBeLessThan(dispatch.mock.invocationCallOrder[shows]!);
  });
  it("shows only the signed-in sites in the Apps pop-up's sites, with no browser or record-steps switch", () => {
    fixture.ownerOrAdmin = true;
    expect(ofType(opened(makeBot(), "apps", "data-panel-page"), BrowserLogins)!.props).toMatchObject({ bot: expect.objectContaining({ id: "scout" }), browserEnabled: true });
    const rendered = capture(() => BrowserLogins({ bot: makeBot(), browserEnabled: true, onOpenBrowser: vi.fn() }));
    expect(ofType(rendered, SignedInSites)!.props).toMatchObject({ bare: true, target: { bot: "scout" }, sharedBy: ["Scout"], disabled: false });
    expect(switches(rendered.html)).toBe(0);
    expect(rendered.html).not.toContain("Record");
    expect(rendered.html).not.toContain(">Logins<");
    const onOpenBrowser = vi.fn();
    click(find(capture(() => BrowserLogins({ bot: makeBot(), browserEnabled: true, onOpenBrowser })), "data-panel-action", "add-login"));
    expect(onOpenBrowser).toHaveBeenCalled();
    fixture.derived.browserEnabled = false;
    expect(ofType(settingsPage(makeBot()), BrowserLogins)!.props.browserEnabled).toBe(false);
    expect(capture(() => BrowserLogins({ bot: makeBot(), browserEnabled: false, onOpenBrowser: vi.fn() })).html).toContain("Scout&#x27;s browser is off.");
  });
});

describe("the bot settings dialog", () => {
  it("opens on the Simple panel without the accordion, and hands it the deep-linked section", () => {
    const bot = makeBot();
    const simple = dialog(bot);
    expect(simple.html).toContain('id="bot-panel"');
    const shell = ofType(simple, BotPanel)!;
    expect(shell.props.bot).toBe(bot);
    expect(shell.props.linkedSection).toBeNull();
    expect(simple.html).not.toContain("data-bot-settings-section");

    fresh();
    fixture.storeState = { settingsOpen: true, botSettingsSection: "model", botSettingsExpandAccordion: true };
    expect(ofType(dialog(bot), BotPanel)!.props.linkedSection).toBe("model");
  });

  it("a stored section never moves the Simple panel", () => {
    fixture.storeState = {
      settingsOpen: true, botSettingsSection: "model", botSettingsExpandAccordion: true,
      botSettingsSectionStored: true, botSettingsExpandRemembered: true,
    };
    expect(ofType(dialog(makeBot()), BotPanel)!.props.linkedSection).toBeNull();
  });

  it("leaves Advanced mode on the full accordion", () => {
    fixture.advanced = true;
    const rendered = dialog(makeBot());
    expect(ofType(rendered, BotPanel)).toBeUndefined();
    expect(rendered.html).not.toContain('id="bot-panel"');
    expect(rendered.html).toContain("Search settings");
    for (const label of ["Overview", "Identity", "Soul", "Skills", "Memory", "Routines", "Access", "Model", "Permissions", "Voice &amp; alerts", "History", "Usage"]) {
      expect(rendered.html).toContain(`>${label}</span>`);
    }
    // The accordion keeps the Memory and Access sections, where the memory, upkeep, browser and record-steps switches live.
    for (const section of ["memory", "access", "model", "permissions"]) expect(rendered.html).toContain(`data-bot-settings-section="${section}"`);
  });

  it("a stored section opens expanded in the full view", () => {
    fixture.advanced = true;
    fixture.storeState = {
      settingsOpen: true, botSettingsSection: "model", botSettingsExpandAccordion: true,
      botSettingsSectionStored: true, botSettingsExpandRemembered: true,
    };
    const rowOpen = (rendered: Rendered, id: string) =>
      (Children.toArray(find(rendered, "data-bot-settings-section", id).props.children)[0] as Node).props["aria-expanded"] === true;
    expect(rowOpen(dialog(makeBot()), "model")).toBe(true);
    const search = find(dialog(makeBot()), "aria-label", "Search settings");
    change(search, "model");
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "toggleSettings", open: true });
    fixture.storeState = { ...fixture.storeState, botSettingsExpandAccordion: false, botSettingsExpandRemembered: false };
    expect(rowOpen(dialog(makeBot()), "model")).toBe(false);
  });

  it("one click on a remembered-expanded row collapses it", () => {
    fixture.advanced = true;
    fixture.storeState = {
      settingsOpen: true, botSettingsSection: "model", botSettingsExpandAccordion: true,
      botSettingsSectionStored: true, botSettingsExpandRemembered: true,
    };
    const row = find(dialog(makeBot()), "data-bot-settings-section", "model");
    click(Children.toArray(row.props.children)[0] as Node);
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "toggleSettings", open: true });
  });

  it("shows Switch them too in the full Model section, and its button switches them", () => {
    fixture.advanced = true;
    fixture.storeState = { settingsOpen: true, botSettingsSection: "model", botSettingsExpandAccordion: true };
    const opus = { instanceId: "claude", model: "claude-opus-5-5" };
    const tasks = [
      { threadId: "thread-scout", title: "Follows", createdAt: 1, modelSelection: opus, followsBotModel: true },
      ...[0, 1, 2].map((index) => ({ threadId: `own-${index}`, title: `Own ${index}`, createdAt: 1, modelSelection: { instanceId: "codex", model: "gpt-5.6" }, followsBotModel: false })),
    ];
    const rendered = dialog(makeBot({ tasks }));
    expect(rendered.html).toContain("3 threads use their own model.");
    expect(rendered.html).toContain("Switch them too");
    fresh();
    const section = capture(() => ModelSection({ bot: makeBot({ tasks }) }));
    const line = ofType(section, ThreadModelsLine)!;
    click(capture(() => ThreadModelsLine(line.props as never)).nodes.find((node) => node.props["data-switch-them-too"] !== undefined)!);
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ type: "followBotModel", botId: "scout" }));
  });
});

describe("the panel's switches", () => {
  it("are the shared switch, in the bot's own color when on", () => {
    fixture.apps = { phase: "ready", connectedSlugs: ["gmail"], apps: [app("gmail", "write")] };
    const html = capture(() => PageBody({ page: "apps", bot: makeBot({ color: "blue" }), derived: derived() }) as ReactNode).html;
    expect(html.match(/role="switch"/g)).toHaveLength(1);
    expect(html).toContain("background-color:#377FE6");
    expect(Switch).toBeDefined();
  });
});

describe("the hero while an input method is composing", () => {
  const hero = (bot: Bot) => capture(() => PanelHero({ bot, activeState: "idle", patch, editorOpen: false, onToggleEditor: vi.fn() }));

  for (const [field, open, input] of [
    ["name", "data-panel-rename", "data-panel-rename-input"],
    ["label", "data-panel-label", "data-panel-label-input"],
  ] as const) {
    it(`keeps the ${field} field open, and the panel where it is, when Enter or Escape belongs to the input method`, () => {
      const bot = makeBot();
      click(find(hero(bot), open));
      change(find(hero(bot), input), "Ni");
      for (const nativeEvent of [{ isComposing: true, keyCode: 13 }, { isComposing: false, keyCode: 229 }]) {
        for (const name of ["Enter", "Escape"]) {
          const event = key(find(hero(bot), input), name, nativeEvent);
          expect(event.preventDefault).not.toHaveBeenCalled();
          // The panel goes back a page on an Escape that reaches it.
          expect(event.stopPropagation).toHaveBeenCalled();
        }
      }
      expect(patch).not.toHaveBeenCalled();
      expect(find(hero(bot), input).props.value).toBe("Ni");
    });
  }
});
