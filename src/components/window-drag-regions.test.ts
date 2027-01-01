import { readFileSync } from "node:fs";
import { createElement, type CSSProperties, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Window } from "happy-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { StoreProvider, type Bot, type Group } from "@/state/store";

type Chrome = "mac-inset" | "win-caption" | "linux-csd" | "native";
const PLATFORM: Record<Chrome, string | undefined> = { "mac-inset": "darwin", "win-caption": "win32", "linux-csd": "linux", native: undefined };
const fixture = vi.hoisted(() => ({
  chrome: "native" as Chrome,
  windowControlsLayout: undefined as WindowControlsLayout | undefined,
}));

vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => true, setAdvancedMode: () => {} }));
vi.mock("@/lib/desktop", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/desktop")>();
  return {
    ...actual,
    initialDesktopCapabilities: () => ({
      ...actual.initialDesktopCapabilities(),
      windowChrome: fixture.chrome,
      ...(fixture.chrome === "linux-csd" ? { windowControlsLayout: fixture.windowControlsLayout ?? { left: [], right: ["minimize", "maximize", "close"] } } : {}),
    }),
  };
});

const { ChatView } = await import("./ChatView");
const { GroupView } = await import("./GroupView");
const { NotificationsPanel } = await import("./NotificationsPanel");
const { ToolPageHeader } = await import("./ToolPageShell");
const { DesktopCapabilitiesProvider, WindowDragStrip, captionChrome, windowFramed } = await import("./DesktopCapabilities");

const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
const noDragRule = /\/\* Window drag regions\.[\s\S]*?\*\/\s*([^{]+)\{\s*-webkit-app-region: no-drag;/.exec(css);
const noDragSelector = noDragRule![1].trim();

const CONTROLS = "button, a[href], input, select, textarea, [role=button], [role=menuitem], [tabindex]:not([tabindex='-1'])";

const bot: Bot = {
  id: "bot", threadId: "thread", name: "Pepper", title: "", description: "", color: "green",
  notifications: true, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "test", model: "default" },
};
const room: Group = {
  id: "room", threadId: "room-thread", name: "Launch planning", memberIds: [],
  defaultResponder: { kind: "member", botId: "atlas" }, bulletin: "", unread: false,
  createdAt: 1, setupCompletedAt: 1, messages: [],
};

const dom = (element: ReactElement) => {
  const platform = PLATFORM[fixture.chrome];
  vi.stubGlobal("window", { ...globalThis.window, ogb: platform ? { platform } : undefined });
  const markup = renderToStaticMarkup(createElement(DesktopCapabilitiesProvider, null, createElement(StoreProvider, null, element)));
  const window = new Window();
  window.document.body.innerHTML = markup;
  return window.document;
};
type DomNode = { getAttribute(name: string): string | null; parentElement: DomNode | null; matches(selector: string): boolean };
// Read off the style attribute: happy-dom's CSSStyleDeclaration drops the Electron-only property.
const styleValue = (element: DomNode | null, property: string) =>
  new RegExp(`(?:^|;)\\s*${property}:\\s*([^;]+)`).exec(element?.getAttribute("style") ?? "")?.[1].trim() ?? "";
const region = (element: DomNode | null) => styleValue(element, "-webkit-app-region");
const cutOut = (control: DomNode, header: DomNode) => {
  for (let node: DomNode | null = control; node && node !== header; node = node.parentElement) {
    if (region(node) === "no-drag") return true;
  }
  return control.matches(noDragSelector);
};

beforeEach(() => {
  fixture.chrome = "native";
  fixture.windowControlsLayout = undefined;
  vi.stubGlobal("window", { ogb: undefined, location: { protocol: "http:", search: "" }, innerWidth: 1280 });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
});
afterEach(() => vi.unstubAllGlobals());

describe("caption chrome", () => {
  it.each<[Chrome, boolean]>([["mac-inset", true], ["win-caption", true], ["linux-csd", true], ["native", false]])(
    "%s headers drag: %s",
    (chrome, drags) => {
      const value = captionChrome(chrome);
      expect(value.draggable).toBe(drags);
      expect(value.dragProps["data-window-drag"] === "").toBe(drags);
      const appRegion = (style: CSSProperties | undefined) => (style as Record<string, unknown> | undefined)?.WebkitAppRegion;
      expect(appRegion(value.dragProps.style)).toBe(drags ? "drag" : undefined);
      expect(appRegion(value.noDragStyle)).toBe(drags ? "no-drag" : undefined);
    },
  );

  it("frames the window on macOS and Windows, while Linux CSD integrates controls into the app's own headerbar without an extra frame bar", () => {
    expect([windowFramed({ windowChrome: "mac-inset" }), windowFramed({ windowChrome: "win-caption" }), windowFramed({ windowChrome: "linux-csd" }), windowFramed({ windowChrome: "native" }), windowFramed(undefined)])
      .toEqual([true, true, false, false, false]);
    expect(windowFramed({ windowChrome: "mac-inset", windowFrame: false }), "the person turned it off").toBe(false);
    expect(windowFramed({ windowChrome: "linux-csd", windowFrame: false }), "the person turned it off").toBe(false);
    expect(captionChrome("mac-inset").draggable, "the headers still drag a window with no title bar of its own").toBe(true);
    expect(captionChrome("linux-csd", { left: ["close"], right: ["minimize", "maximize"] })).toMatchObject({ linuxCsd: true, captionLeft: 54, captionRight: 91 });
    expect(captionChrome("linux-csd", { left: [], right: [] })).toMatchObject({ linuxCsd: true, captionLeft: 0, captionRight: 0 });
    expect(captionChrome("linux-csd", undefined)).toMatchObject({ linuxCsd: true, captionLeft: 0, captionRight: 128 });
    expect(captionChrome("linux-csd").dragProps).not.toHaveProperty("onDoubleClick");
    expect(captionChrome("mac-inset").dragProps).not.toHaveProperty("onDoubleClick");
    for (const chrome of ["mac-inset", "win-caption", "linux-csd", "native"] as const) {
      expect(Object.keys(captionChrome(chrome))).not.toContain("padClass");
      expect(Object.keys(captionChrome(chrome))).not.toContain("controlsShiftStyle");
    }
  });

  it("makes ToolPageHeader draggable on Linux CSD and clears left window controls when not beside a sidebar", () => {
    fixture.chrome = "linux-csd";
    fixture.windowControlsLayout = { left: ["close", "minimize", "maximize"], right: [] };
    const document = dom(createElement(ToolPageHeader, { backLabel: "Back", onBack: () => {}, besideSidebar: false, children: "Calendar" }));
    const header = document.querySelector("header")!;
    expect(header.hasAttribute("data-window-drag")).toBe(true);
    expect(region(header)).toBe("drag");
    expect(styleValue(header, "padding-left")).toBe("128px");
    expect(css).toContain('[data-look="app"][data-linux-csd-right]');
    const appSource = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
    expect(appSource).toContain("left: `${captionChrome.captionLeft}px`");
    expect(appSource).not.toContain("calc(var(--rail-beside, 0px) + ${captionChrome.captionLeft}px)");
    const meetingSource = readFileSync(new URL("./MeetingStage.tsx", import.meta.url), "utf8");
    expect(meetingSource).toContain("<WindowCaptionButtons");
    expect(meetingSource).toContain("calc(var(--rail-beside, 0px) + ${captionLeft}px)");
    const finderWindowSource = readFileSync(new URL("./skills-finder/FinderWindow.tsx", import.meta.url), "utf8");
    expect(finderWindowSource).toContain("windowBarHeight(capabilities.windowChrome)");
    expect(finderWindowSource).toContain("<WindowCaptionButtons");
    const fullScreenSource = readFileSync(new URL("./FullScreenButton.tsx", import.meta.url), "utf8");
    expect(fullScreenSource).toContain("calc(var(--rail-beside, 0px) + ${captionLeft}px)");
    expect(fullScreenSource).toContain("<WindowCaptionButtons");
    const teamGroupPanelSource = readFileSync(new URL("./team/TeamGroupPanel.tsx", import.meta.url), "utf8");
    expect(teamGroupPanelSource).toContain('data-csd-overlay={overlay ? "" : undefined}');
    const workPanelSource = readFileSync(new URL("./team/WorkPanel.tsx", import.meta.url), "utf8");
    expect(workPanelSource).toContain('data-csd-overlay={overlay ? "" : undefined}');
    const teamSidebarSource = readFileSync(new URL("./team/TeamSidebar.tsx", import.meta.url), "utf8");
    expect(teamSidebarSource).toContain("data-linux-caption-space");
    expect(teamSidebarSource).toContain("pt-[60px]");
    expect(teamSidebarSource).toContain("paddingRight: linuxRight");
    const electronMainSource = readFileSync(new URL("../../electron/main.mjs", import.meta.url), "utf8");
    expect(electronMainSource).toContain('["window:toggle-maximize", toggleMaximizeWindow]');
    expect(css).toContain('[data-look="app"][data-linux-csd-left] [data-app-content] > aside:not([data-notification-rail]) [data-window-drag]:not([data-window-drag-strip])');
  });

  it("splits NotificationsPanel actions below its draggable title row when Linux CSD has right-side buttons", () => {
    fixture.chrome = "linux-csd";
    fixture.windowControlsLayout = { left: [], right: ["minimize", "maximize", "close"] };
    const rightDoc = dom(createElement(NotificationsPanel));
    expect(rightDoc.querySelector("[data-notifications-actions]")).not.toBeNull();
    expect(rightDoc.querySelector("[data-window-drag]")?.className).toContain("min-h-[60px]");

    fixture.windowControlsLayout = { left: ["close", "minimize", "maximize"], right: [] };
    const leftDoc = dom(createElement(NotificationsPanel));
    expect(leftDoc.querySelector("[data-notifications-actions]")).toBeNull();
  });

  it("opts controls, menus and dialogs out of a drag region in styles.css", () => {
    const document = new Window().document;
    document.body.innerHTML = `<div data-window-drag><button></button><input><a href="#"></a><span role="button"></span><span></span><div class="field"><select></select><svg></svg></div></div><div role="menu"></div><div class="fixed backdrop"><div role="dialog"></div></div><div class="fixed overlay"><p></p></div><div data-browser-transport="stream"></div>`;
    const matches = [...document.querySelectorAll("button, input, a, span, .field, [role], .backdrop, .overlay, [data-browser-transport]")].map((element) => element.matches(noDragSelector));
    expect(matches).toEqual([true, true, true, true, false, true, true, true, true, false, true]);
  });
});

describe.each([
  ["chat", () => createElement(ChatView, { bot }), "[data-chathead-row]"],
  ["room", () => createElement(GroupView, { group: room }), "[data-roomhead-row]"],
] as const)("%s header", (_name, view, rowSelector) => {
  it.each<Chrome>(["mac-inset", "win-caption", "linux-csd"])("is a drag region with every control cut out on %s", (chrome) => {
    fixture.chrome = chrome;
    const document = dom(view());
    const header = document.querySelector(rowSelector)!.parentElement!;
    expect(header.hasAttribute("data-window-drag")).toBe(true);
    expect(region(header)).toBe("drag");
    const controls = [...header.querySelectorAll(CONTROLS)];
    expect(controls.length).toBeGreaterThan(1);
    for (const control of controls) expect(cutOut(control, header), control.outerHTML.slice(0, 120)).toBe(true);
    expect(region(header.querySelector("[data-chathead-identity], [data-roomhead-identity]"))).toBe("no-drag");
  });

  it("keeps the right-hand controls level on Windows too: the caption buttons sit in the frame's top bar above it", () => {
    const controls = (chrome: Chrome) => {
      fixture.chrome = chrome;
      return dom(view()).querySelector("[data-chathead-controls], [data-roomhead-controls]");
    };
    expect(styleValue(controls("win-caption"), "margin-top")).toBe("");
    expect(styleValue(controls("linux-csd"), "margin-top")).toBe("");
    expect(styleValue(controls("mac-inset"), "margin-top")).toBe("");
  });

  it("leaves a native title bar alone", () => {
    fixture.chrome = "native";
    const document = dom(view());
    expect(document.querySelector("[data-window-drag]")).toBeNull();
    expect(document.body.innerHTML).not.toContain("app-region");
  });
});

describe("headerless views", () => {
  it.each<[Chrome, boolean]>([["mac-inset", true], ["win-caption", true], ["linux-csd", true], ["native", false]])(
    "get a top drag strip on %s: %s",
    (chrome, drags) => {
      fixture.chrome = chrome;
      const strip = dom(createElement(WindowDragStrip)).querySelector("[data-window-drag-strip]") as HTMLElement | null;
      expect(Boolean(strip)).toBe(drags);
      if (strip) {
        expect(region(strip)).toBe("drag");
        expect(strip.getAttribute("aria-hidden")).toBe("true");
        expect(strip.className).toContain("pointer-events-none");
      }
    },
  );
});
