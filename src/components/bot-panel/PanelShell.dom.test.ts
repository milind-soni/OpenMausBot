// @vitest-environment happy-dom
// The Simple bot panel in a real DOM, where effects run and focus moves: named links, Escape and focus, and the chat
// header's pill that opens it.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, BotSettingsSection } from "@/state/store";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), settingsOpen: false, bots: [] as Bot[], team: null as null | { admin: boolean; me: { email: string } }, config: null as null | { team: { name: string } } }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    useStore: () => ({ state: { ...original.initialState, settingsOpen: fixture.settingsOpen, bots: fixture.bots, config: fixture.config ?? original.initialState.config }, dispatch: fixture.dispatch, flushBotPatches: () => Promise.resolve(null) }),
  };
});
vi.mock("@/state/team-people", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/team-people")>(),
  useTeamPeople: () => fixture.team,
}));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => false, readAdvancedMode: () => false, setAdvancedMode: vi.fn() }));
vi.mock("../DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("../DesktopCapabilities")>(),
  useCaptionChrome: () => ({ dragProps: {}, padClass: "" }),
}));
vi.mock("../Avatar", () => ({ BotAvatar: () => null, MausAvatar: () => null }));
vi.mock("../AvatarImageGenerator", () => ({ AvatarImageGenerator: () => null }));
vi.mock("@/lib/use-organization-branding", () => ({ useOrganizationBranding: () => null }));
const stub = (name: string) => () => createElement("div", { [`data-stub-${name}`]: true });
vi.mock("./DetailsTab", () => ({ DetailsTab: stub("details") }));
vi.mock("./LibraryTab", () => ({ LibraryTab: stub("library") }));
vi.mock("./pages", () => ({
  PageBody: ({ page, popup }: { page: string; popup?: string | null }) =>
    createElement("div", { "data-stub-page": page, "data-popup": popup ?? undefined },
      createElement("section", { "data-panel-card": "approval" })),
  pageSurfaceCls: "",
}));

const { BotPanel } = await import("./PanelShell");
const { openBotSettings } = await import("./panel-link");
const { ChatHeadPill } = await import("../ChatHeadPill");

const bot: Bot = {
  id: "scout", threadId: "thread-scout", name: "Scout", title: "Researcher", description: "", soul: "",
  notifications: true, color: "green", unread: false, messages: [],
  modelSelection: { instanceId: "claude", model: "claude-opus-5-5" },
};
const onClose = vi.fn();
const derived = { activeState: "idle", patch: vi.fn() } as never;

let host: HTMLDivElement;
let root: Root;
// The panel sits inside BotSettingsDialog's <aside role="dialog">, as it does in the app.
const render = (linkedSection: BotSettingsSection | null) =>
  flushSync(() => root.render(createElement("aside", { role: "dialog" }, createElement(BotPanel, { bot, derived, linkedSection, onClose }))));
// Passive effects and the renders they schedule.
const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};
const tab = () => host.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute("data-panel-tab") ?? null;
const page = () => host.querySelector("[data-panel-page-view]")?.getAttribute("data-panel-page-view") ?? null;
const click = (element: Element | null) => {
  if (!element) throw new Error("nothing to click");
  flushSync(() => element.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })));
};
const press = (element: Element | null, key: string) => {
  if (!element) throw new Error("nothing to press");
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  flushSync(() => element.dispatchEvent(event));
  return event;
};
const menu = () => document.querySelector('[role="menu"]');
const moreButton = () => host.querySelector("[data-panel-more]")?.closest("button") ?? null;
const menuKeys = () => [...menu()!.querySelectorAll("[data-menu-key]")].map((row) => row.getAttribute("data-menu-key"));
const gear = () => host.querySelector<HTMLButtonElement>("[data-panel-gear]");
const openSettings = () => click(gear());
// What BotSettingsDialog's window listener would do with the key: close the whole panel.
const dialogCloses = vi.fn();
const onWindowKey = (event: KeyboardEvent) => {
  if (event.key === "Escape" && !event.defaultPrevented) dialogCloses();
};

beforeEach(() => {
  fixture.dispatch.mockReset();
  fixture.bots = [];
  fixture.team = null;
  fixture.config = null;
  onClose.mockReset();
  dialogCloses.mockReset();
  window.addEventListener("keydown", onWindowKey);
  // Menus close at once instead of animating out.
  document.documentElement.dataset.reducedMotion = "true";
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  window.removeEventListener("keydown", onWindowKey);
  flushSync(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  // A link without a page lands where its section does, so no test sees another's page.
  openBotSettings(vi.fn(), "overview");
});

describe("named links into the bot panel", () => {
  it("opens on the page a link names, and moves there when a link arrives while it is open", async () => {
    openBotSettings(fixture.dispatch, "access", { page: "apps" });
    render("access");
    await settle();
    expect(page()).toBe("apps");

    flushSync(() => openBotSettings(fixture.dispatch, "access", { page: "folder" }));
    await settle();
    expect(page()).toBe("folder");

    // MCP servers are listed on the apps page.
    flushSync(() => openBotSettings(fixture.dispatch, "access", { page: "mcp" }));
    await settle();
    expect(page()).toBe("apps");

    flushSync(() => openBotSettings(fixture.dispatch, "access"));
    await settle();
    expect(page()).toBe("settings");
  });

  it("follows the same link again after the panel has moved on", async () => {
    openBotSettings(fixture.dispatch, "access");
    render("access");
    await settle();
    expect(page()).toBe("settings");

    click(host.querySelector("[data-panel-back]"));
    expect([tab(), page()]).toEqual(["details", null]);

    flushSync(() => openBotSettings(fixture.dispatch, "access"));
    render("access");
    await settle();
    expect(page()).toBe("settings");
  });

  it("opens Bot settings with the Instructions pop-up for a soul link, and closes it when the panel moves on", async () => {
    openBotSettings(fixture.dispatch, "soul");
    render("soul");
    await settle();
    expect(page()).toBe("settings");
    expect(host.querySelector('[data-stub-page="settings"]')?.getAttribute("data-popup")).toBe("instructions");
    click(host.querySelector("[data-panel-back]"));
    expect([tab(), page()]).toEqual(["details", null]);
    openSettings();
    expect(page()).toBe("settings");
    expect(host.querySelector('[data-stub-page="settings"]')?.getAttribute("data-popup")).toBeNull();
  });

  it("scrolls a permissions link to Before it acts on the Bot settings page", async () => {
    const scrolled = vi.mocked(HTMLElement.prototype.scrollIntoView);
    openBotSettings(fixture.dispatch, "permissions");
    render("permissions");
    await settle();
    expect(page()).toBe("settings");
    expect(scrolled.mock.contexts).toContain(host.querySelector('[data-panel-card="approval"]'));
  });

  it("lands usage, history and overview links on the Details tab, with no Advanced page", async () => {
    for (const section of ["usage", "history", "overview"] as const) {
      openBotSettings(fixture.dispatch, section);
      render(section);
      await settle();
      expect([tab(), page()], section).toEqual(["details", null]);
    }
  });

  it("opens voice, visibility and Slack links on Bot settings, in the pop-up that holds them", async () => {
    for (const [section, popup] of [["voice", "voice"], ["visibility", "access"], ["slack", "connect"]] as const) {
      openBotSettings(fixture.dispatch, section);
      render(section);
      await settle();
      expect(page(), section).toBe("settings");
      expect(host.querySelector('[data-stub-page="settings"]')?.getAttribute("data-popup"), section).toBe(popup);
    }
  });
});

describe("the panel's tabs", () => {
  it("moves keyboard focus with the active tab and wraps at the end", async () => {
    render(null);
    await settle();
    const first = host.querySelector<HTMLButtonElement>('[data-panel-tab="details"]')!;
    const second = host.querySelector<HTMLButtonElement>('[data-panel-tab="library"]')!;
    first.focus();
    for (const [key, target] of [["End", second], ["ArrowRight", first], ["ArrowLeft", second], ["Home", first]] as const) {
      press(document.activeElement, key);
      expect(document.activeElement).toBe(target);
      expect(target.tabIndex).toBe(0);
      expect(target.getAttribute("aria-selected")).toBe("true");
    }
  });

  it("are Activity and Library, opening on Activity, each drawing its own tab", async () => {
    render(null);
    await settle();
    expect([...host.querySelectorAll('[role="tab"]')].map((element) => [element.getAttribute("data-panel-tab"), element.textContent]))
      .toEqual([["details", "Activity"], ["library", "Library"]]);
    expect(tab()).toBe("details");
    const strip = host.querySelector('[role="tablist"]')!.className.split(" ");
    expect(strip).toEqual(expect.arrayContaining(["sticky", "top-0", "bg-app"]));
    expect(host.querySelector('[role="tab"]')!.parentElement!.className.split(" ")).toEqual(expect.arrayContaining(["rounded-full", "bg-ink/[0.05]"]));
    expect(host.querySelector('[role="tab"]')!.className.split(" ")).toEqual(expect.arrayContaining(["h-[26px]", "text-[13px]", "bg-ink/[0.1]", "font-medium"]));
    for (const id of ["library", "details"]) {
      click(host.querySelector(`[data-panel-tab="${id}"]`));
      expect(tab()).toBe(id);
      expect(host.querySelector(`[data-stub-${id}]`), id).not.toBeNull();
    }
  });
});

describe("the panel's top", () => {
  it("has a round Bot settings gear, then one round ⋯ menu that finds, shares the bot as a template or copies or downloads the conversation, then a round × at the row's end that closes the panel", async () => {
    render(null);
    await settle();
    const top = [...host.querySelectorAll("button")].slice(0, 3);
    expect(top.map((button) => button.getAttribute("aria-label") ?? button.getAttribute("title"))).toEqual(["Bot settings", "More", "Close settings"]);
    expect(top[0]).toBe(gear());
    expect(top[0]!.getAttribute("title")).toBe("Bot settings");
    expect(top[0]!.className).toContain("rounded-full");
    expect(top[1]).toBe(moreButton());
    expect(top[2]!.hasAttribute("data-panel-close")).toBe(true);
    expect(top[2]!.getAttribute("title")).toBe("Close settings");
    expect(top[2]!.className).toContain("rounded-full");
    expect(top[2]!.className, "pushed to the row's end").toContain("ms-auto");
    expect(top[2]!.querySelector("svg")!.getAttribute("class")).toContain("lucide-x");
    expect(host.querySelector(".lucide-chevron-left"), "no back chevron on the first page").toBeNull();
    for (const button of top) expect(button.querySelector("span, svg")).not.toBeNull();
    click(moreButton());
    const keys = menuKeys();
    expect(keys[0]).toBe("find");
    expect(keys).not.toContain("bot-settings");
    expect(keys.slice(-3)).toEqual(["publish", "copy", "download"]);
    press(moreButton(), "Escape");
    click(top[2]!);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("adds the round Share button that opens who has access after the ⋯ menu on a team, with × still last", async () => {
    fixture.config = { team: { name: "Acme" } };
    render(null);
    await settle();
    const top = [...host.querySelectorAll("button")].slice(0, 4);
    expect(top.map((button) => button.getAttribute("aria-label") ?? button.getAttribute("title"))).toEqual(["Bot settings", "More", "Share", "Close settings"]);
    expect(top[1]).toBe(moreButton());
    expect(top[2]!.hasAttribute("data-share-bot-button")).toBe(true);
    expect(top[3]!.hasAttribute("data-panel-close")).toBe(true);
    expect(top[3]!.className).toContain("ms-auto");
  });

  it("opens Bot settings from the header's gear on any tab, hides the gear on that page, with Back to Activity", async () => {
    render(null);
    await settle();
    click(host.querySelector('[data-panel-tab="library"]'));
    openSettings();
    expect(page()).toBe("settings");
    const header = [...host.querySelector("[data-panel-page-header]")!.children];
    expect(header.map((part) => part.hasAttribute("data-panel-back") ? "back" : part.tagName === "H3" ? part.textContent : part.contains(moreButton()) ? "actions" : part.outerHTML))
      .toEqual(["back", "Bot settings", "actions"]);
    expect(gear()).toBeNull();
    click(moreButton());
    expect(menuKeys()).not.toContain("bot-settings");
    press(moreButton(), "Escape");
    expect(host.querySelector("[data-panel-back]")!.getAttribute("aria-label")).toBe("Back to Activity");
    click(host.querySelector("[data-panel-back]"));
    expect([tab(), page()]).toEqual(["details", null]);
    expect(gear()).not.toBeNull();
  });

  it("shows the gear in an inner page's header, before ⋯ in the same square style, and opens Bot settings from there", async () => {
    openBotSettings(fixture.dispatch, "overview", { page: "threads" });
    render("overview");
    await settle();
    const actions = [...host.querySelectorAll("[data-panel-page-header] button")];
    expect(actions.indexOf(gear()!)).toBeGreaterThan(-1);
    expect(actions.indexOf(gear()!)).toBe(actions.indexOf(moreButton()!) - 1);
    expect(gear()!.className).toContain("rounded-lg");
    expect(gear()!.className).not.toContain("rounded-full");
    click(gear());
    expect(page()).toBe("settings");
    expect(gear()).toBeNull();
  });

  it.each([
    ["ltr", { left: 60, right: 94 }, 60],
    ["rtl", { left: 900, right: 934 }, 934 - 288],
  ] as const)("opens the ⋯ menu from its start edge into the panel in %s, under the button", async (dir, edges, left) => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(288);
    host.dir = dir;
    host.style.direction = dir;
    render(null);
    await settle();
    vi.spyOn(moreButton()!, "getBoundingClientRect").mockReturnValue({ ...edges, top: 13, bottom: 47, width: 34, height: 34, x: edges.left, y: 13, toJSON: () => ({}) });
    click(moreButton());
    await settle();
    const sheet = menu() as HTMLElement;
    expect(sheet.getAttribute("data-sidebar-popover-menu")).toBe("anchored");
    expect(sheet.style.left).toBe(`${left}px`);
    expect(sheet.style.top).toBe("53px");
    press(moreButton(), "Escape");
  });

  it.each([
    ["ltr", { left: 950, right: 984 }, 984 - 288],
    ["rtl", { left: 40, right: 74 }, 40],
  ] as const)("opens an inner page's ⋯ menu from its end edge into the panel in %s, under the button", async (dir, edges, left) => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(288);
    host.dir = dir;
    host.style.direction = dir;
    openBotSettings(fixture.dispatch, "skills");
    render("skills");
    await settle();
    vi.spyOn(moreButton()!, "getBoundingClientRect").mockReturnValue({ ...edges, top: 13, bottom: 47, width: 32, height: 32, x: edges.left, y: 13, toJSON: () => ({}) });
    click(moreButton());
    await settle();
    expect((menu() as HTMLElement).style.left).toBe(`${left}px`);
    expect((menu() as HTMLElement).style.top).toBe("53px");
    press(moreButton(), "Escape");
  });

  it("draws the home ⋯ round and raised when open, and an inner page's ⋯ square with a quiet fill when open", async () => {
    render(null);
    await settle();
    expect(moreButton()!.className).toContain("rounded-full");
    openSettings();
    const trigger = moreButton()!;
    expect(trigger.className).toContain("rounded-lg");
    expect(trigger.className).not.toContain("rounded-full");
    click(trigger);
    expect(trigger.querySelector("[data-panel-more]")!.className).toContain("bg-ink/[0.08]");
    press(trigger, "Escape");
  });

  it("names the icon-only New thread and New routine in the page header", async () => {
    openBotSettings(fixture.dispatch, "overview", { page: "threads" });
    render("overview");
    await settle();
    const thread = host.querySelector("[data-panel-page-header] [data-conversations-new]")!;
    expect([thread.getAttribute("aria-label"), thread.getAttribute("title"), thread.textContent]).toEqual(["New thread", "New thread", ""]);
    flushSync(() => root.unmount());
    root = createRoot(host);
    openBotSettings(fixture.dispatch, "overview", { page: "routines" });
    render("overview");
    await settle();
    const routine = host.querySelector('[data-panel-page-header] [data-panel-action="new-routine"]')!;
    expect([routine.getAttribute("aria-label"), routine.getAttribute("title"), routine.textContent]).toEqual(["New routine", "New routine", ""]);
  });

  it("opens the ⋯ menu from the keyboard on its first item, closes it on Tab, and gives focus back to ⋯", async () => {
    render(null);
    await settle();
    moreButton()!.focus();
    press(moreButton(), "ArrowDown");
    await settle();
    expect(menu()).not.toBeNull();
    expect(document.activeElement?.getAttribute("data-menu-key")).toBe("find");
    press(document.activeElement, "Tab");
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(moreButton());
  });

  it("closes an open ⋯ menu when the panel moves to another thread", async () => {
    render(null);
    await settle();
    click(moreButton());
    expect(menu()).not.toBeNull();
    flushSync(() => root.render(createElement("aside", { role: "dialog" }, createElement(BotPanel, { bot: { ...bot, threadId: "thread-other" }, derived, linkedSection: null, onClose }))));
    expect(menu()).toBeNull();
  });

  it("puts the name right under the avatar, with no call button beside it", async () => {
    render(null);
    await settle();
    const row = host.querySelector("[data-panel-name-row]")!;
    expect(row.querySelector("[data-panel-rename]")!.textContent).toBe("Scout");
    expect(host.querySelector("[data-panel-avatar]")!.nextElementSibling).toBe(row);
    expect(host.querySelector("[data-call-button]")).toBeNull();
  });
});

describe("the chat header's pill", () => {
  const withTasks: Bot = { ...bot, tasks: [
    { threadId: "thread-scout", title: "Plan the launch", createdAt: 1 },
    { threadId: "other", title: "Older notes", createdAt: 0, unread: true },
  ] };
  const pill = (props: Partial<Parameters<typeof ChatHeadPill>[0]> = {}) => {
    const header = document.createElement("div");
    document.body.append(header);
    const headerRoot = createRoot(header);
    const onToggle = vi.fn();
    flushSync(() => headerRoot.render(createElement(ChatHeadPill, { bot: withTasks, avatar: { state: "idle" }, privacy: null, onToggle, ...props })));
    return { header, onToggle, done: () => { flushSync(() => headerRoot.unmount()); header.remove(); } };
  };

  it("names the bot, opens the bot panel from its face, and dots another conversation that needs a look", () => {
    const { header, onToggle, done } = pill({ switcher: true });
    try {
      const face = header.querySelector<HTMLButtonElement>("[data-chathead-avatar]")!;
      expect(header.querySelector('[data-chathead-pill] span[title="Scout"]')!.textContent).toBe("Scout");
      expect(face.getAttribute("aria-label")).toBe("Open Scout's profile");
      expect(face.getAttribute("aria-expanded")).toBe("false");
      expect(face.hasAttribute("aria-controls")).toBe(false);
      expect(header.querySelector("[aria-haspopup=menu]")!.getAttribute("aria-label")).toBe("Show Scout's conversations, Other activity (1)");
      expect(header.querySelector("[data-chathead-elsewhere]")).not.toBeNull();
      click(face);
      expect(onToggle).toHaveBeenCalledOnce();
    } finally {
      done();
    }
  });

  it("says the panel is open and points at it from the face, which stays in reach to close it", () => {
    fixture.settingsOpen = true;
    const { header, done } = pill({ switcher: true });
    try {
      const face = header.querySelector<HTMLButtonElement>("[data-chathead-avatar]")!;
      expect(face.getAttribute("aria-expanded")).toBe("true");
      expect(face.getAttribute("aria-controls")).toBe("bot-panel");
      expect(header.querySelector("[inert]")).toBeNull();
    } finally {
      fixture.settingsOpen = false;
      done();
    }
  });

  it("names the conversation on screen when it is not the bot's main one", () => {
    const { header, done } = pill({ switcher: true, bot: { ...withTasks, mainThreadId: "other" } });
    try {
      expect(header.querySelector("[data-chathead-conversation]")!.textContent).toBe("Plan the launch");
      expect(header.querySelector("[aria-haspopup=menu]")!.getAttribute("aria-label")).toBe("Show Scout's conversations, Plan the launch, Other activity (1)");
    } finally {
      done();
    }
    const untitled = pill({ switcher: true, bot: { ...withTasks, mainThreadId: "other", tasks: [{ ...withTasks.tasks![0]!, title: "New thread" }, withTasks.tasks![1]!] } });
    try {
      expect(untitled.header.querySelector("[data-chathead-conversation]")!.textContent).toBe("Untitled chat");
    } finally {
      untitled.done();
    }
  });

  it("is one button that opens the bot panel in a forked conversation's panel", () => {
    const { header, onToggle, done } = pill();
    try {
      const button = header.querySelector<HTMLButtonElement>("button[data-chathead-pill]")!;
      expect(button.getAttribute("aria-label")).toBe("Open Scout's profile, Other activity (1)");
      expect(header.querySelector("[aria-haspopup=menu]")).toBeNull();
      click(button);
      expect(onToggle).toHaveBeenCalledOnce();
    } finally {
      done();
    }
  });

  it("has no dot when the other conversations are quiet, and says who can read a team chat", () => {
    const quiet = pill({ bot: { ...withTasks, tasks: withTasks.tasks!.map((task) => ({ ...task, unread: false })) }, privacy: { kind: "private" } });
    try {
      expect(quiet.header.querySelector("[data-chathead-elsewhere]")).toBeNull();
      expect(quiet.header.querySelector('[data-chathead-privacy="private"]')!.textContent).toBe("Private · only you");
    } finally {
      quiet.done();
    }
  });
});

describe("Escape in the bot panel", () => {
  const onPage = async () => {
    openBotSettings(fixture.dispatch, "skills");
    render("skills");
    await settle();
    expect(page()).toBe("skills");
  };

  it("goes back from a drill-in page instead of closing the panel, though the panel sits in a dialog", async () => {
    await onPage();
    const back = host.querySelector<HTMLElement>("[data-panel-back]");
    back?.focus();
    const event = press(back, "Escape");
    expect(event.defaultPrevented).toBe(true);
    expect([tab(), page()]).toEqual(["details", null]);
    expect(dialogCloses).not.toHaveBeenCalled();
    // On a tab, Escape is the dialog's: it closes the panel.
    press(host.querySelector('[data-panel-tab="details"]'), "Escape");
    expect(dialogCloses).toHaveBeenCalledTimes(1);
  });

  it("closes the ⋯ menu first, on a tab and on a page, and only the next Escape reaches the panel", async () => {
    render(null);
    await settle();
    moreButton()?.focus();
    click(moreButton());
    expect(menu()).not.toBeNull();
    press(moreButton(), "Escape");
    expect(menu()).toBeNull();
    expect(dialogCloses).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(moreButton());

    flushSync(() => root.unmount());
    root = createRoot(host);
    await onPage();
    moreButton()?.focus();
    click(moreButton());
    expect(menu()).not.toBeNull();
    press(moreButton(), "Escape");
    expect(menu()).toBeNull();
    expect(page()).toBe("skills");
    press(moreButton(), "Escape");
    expect([tab(), page()]).toEqual(["details", null]);
    expect(dialogCloses).not.toHaveBeenCalled();
  });

  it("keeps focus in the panel after Bot settings opens from ⋯ and after Back, so Escape goes back, then closes", async () => {
    render(null);
    await settle();
    moreButton()!.focus();
    openSettings();
    await settle();
    expect(page()).toBe("settings");
    expect(document.activeElement?.hasAttribute("data-panel-back")).toBe(true);
    press(document.activeElement, "Escape");
    await settle();
    expect(page()).toBeNull();
    expect(document.activeElement?.hasAttribute("data-panel-close")).toBe(true);
    expect(dialogCloses).not.toHaveBeenCalled();

    openSettings();
    await settle();
    click(document.activeElement);
    await settle();
    expect(page()).toBeNull();
    expect(host.contains(document.activeElement)).toBe(true);
    press(document.activeElement, "Escape");
    expect(dialogCloses).toHaveBeenCalledTimes(1);
  });
});

describe("focus around the hero", () => {
  const avatar = () => host.querySelector<HTMLElement>("[data-panel-avatar]");
  const card = () => host.querySelector("[data-panel-avatar-editor]");

  it("moves focus into the avatar editor, and back to the avatar however it closes", async () => {
    render(null);
    await settle();
    avatar()!.focus();
    click(avatar());
    await settle();
    expect(card()).not.toBeNull();
    expect(document.activeElement?.getAttribute("data-avatar-tab")).toBe("bot");

    const event = press(document.activeElement, "Escape");
    expect(event.defaultPrevented).toBe(true);
    expect(card()).toBeNull();
    expect(document.activeElement).toBe(avatar());
    expect(dialogCloses).not.toHaveBeenCalled();

    click(avatar());
    await settle();
    click(host.querySelector("[data-panel-scrim]"));
    expect(card()).toBeNull();
    expect(document.activeElement).toBe(avatar());
    // Focus is back where Escape is heard: the next one is the dialog's.
    press(document.activeElement, "Escape");
    expect(dialogCloses).toHaveBeenCalledTimes(1);
  });

  it.each([["data-panel-rename", "Enter"], ["data-panel-rename", "Escape"], ["data-panel-label", "Enter"], ["data-panel-label", "Escape"]])(
    "gives focus back to the %s button after %s, so the next Escape still works",
    async (attr, key) => {
      render(null);
      await settle();
      click(host.querySelector(`[${attr}]`));
      const input = host.querySelector<HTMLInputElement>(`[${attr}-input]`);
      expect(document.activeElement).toBe(input);
      press(input, key);
      await settle();
      expect(host.querySelector(`[${attr}-input]`)).toBeNull();
      expect(document.activeElement).toBe(host.querySelector(`[${attr}]`));
      expect(dialogCloses).not.toHaveBeenCalled();
      press(document.activeElement, "Escape");
      expect(dialogCloses).toHaveBeenCalledTimes(1);
    },
  );
});

describe("one body for every bot", () => {
  const roundBot: Bot = { ...bot, mascotBody: "circle" };
  const everywhere = () => host.querySelector("[data-avatar-body-everywhere]");
  const openEditor = async (shown: Bot) => {
    flushSync(() => root.render(createElement("aside", { role: "dialog" }, createElement(BotPanel, { bot: shown, derived, linkedSection: null, onClose }))));
    await settle();
    click(host.querySelector("[data-panel-avatar]"));
    await settle();
  };

  it("gives this bot's body to every other bot that wears another one", async () => {
    fixture.bots = [roundBot, { ...bot, id: "ada", mascotBody: "cursor" }, { ...bot, id: "bob" }, { ...bot, id: "cara", mascotBody: "circle" }];
    await openEditor(roundBot);
    expect(everywhere()?.textContent).toBe("Give this body to the other bots (2)");
    click(everywhere());
    expect(fixture.dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: "updateBot", botId: "ada", patch: { mascotBody: "circle" } },
      { type: "updateBot", botId: "bob", patch: { mascotBody: "circle" } },
    ]);
  });

  it("on a Team Cloud, leaves out the bots this person may not restyle", async () => {
    fixture.team = { admin: false, me: { email: "me@example.test" } };
    fixture.bots = [
      roundBot,
      { ...bot, id: "edits", yourAccess: "edit" },
      { ...bot, id: "chats", yourAccess: "chat" },
      { ...bot, id: "my-mausbot", yourAccess: "chat", defaultBot: { person: "me@example.test" } },
      { ...bot, id: "their-mausbot", yourAccess: "chat", defaultBot: { person: "ada@example.test" } },
    ] as Bot[];
    await openEditor(roundBot);
    expect(everywhere()?.textContent).toBe("Give this body to the other bots (2)");
    click(everywhere());
    expect(fixture.dispatch.mock.calls.map(([action]) => action.botId)).toEqual(["edits", "my-mausbot"]);
  });

  it("is not offered once every bot wears this body, or while the bot shows a picture", async () => {
    fixture.bots = [roundBot, { ...bot, id: "cara", mascotBody: "circle" }];
    await openEditor(roundBot);
    expect(everywhere()).toBeNull();
    flushSync(() => root.unmount());
    root = createRoot(host);
    fixture.bots = [roundBot, { ...bot, id: "ada" }];
    await openEditor({ ...roundBot, avatarUrl: "/avatars/scout.png", avatarCrop: "circle" });
    expect(everywhere()).toBeNull();
  });
});
