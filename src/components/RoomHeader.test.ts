// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot, Group } from "@/state/store";

const fixture = vi.hoisted(() => ({ advanced: false, state: null as Partial<AppState> | null, dispatch: vi.fn(), chrome: undefined as unknown }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, ...fixture.state }, dispatch: fixture.dispatch }) };
});
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.advanced, readAdvancedMode: () => fixture.advanced, setAdvancedMode: vi.fn() }));
vi.mock("./DesktopCapabilities", async (importOriginal) => {
  const original = await importOriginal<typeof import("./DesktopCapabilities")>();
  return {
    ...original,
    useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { platform: "darwin" } }, ready: true }),
    useCaptionChrome: () => fixture.chrome ?? original.captionChrome("native"),
  };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/live-call-media", () => ({
  dismissStartPrompt: vi.fn(),
  hangUpLiveCall: vi.fn(),
  isLiveCallRunning: () => false,
  startLiveCall: vi.fn(),
  useLiveMedia: () => ({ phase: "idle" }),
  handleLiveCallKey: vi.fn(),
  onLiveStreamConnected: vi.fn(),
  onServerCall: vi.fn(),
  liveCallChord: () => "",
  setLiveMuted: vi.fn(),
  dismissLiveNotice: vi.fn(),
}));
vi.mock("./GroupCallView", () => ({
  GroupCallOverlay: () => null,
  GroupCallButton: () => null,
  RoomHeaderCallButton: () => null,
}));

const { GroupView } = await import("./GroupView");
const { RoomHeader } = await import("./RoomHeader");
const { captionChrome } = await import("./DesktopCapabilities");
const { closeRoomPanel, useRoomPanel } = await import("@/lib/room-panel");

const NAMES = ["Desk Manager", "Vendor Bench", "Job Board Sourcer", "Paperwork", "Phone Screener", "Matcher", "Interview Coordinator", "Submission Writer", "Timesheets"];
const bots: Bot[] = NAMES.map((name, index) => ({
  id: `bot-${index}`, threadId: `thread-${index}`, name, title: "", description: "", color: "green",
  notifications: true, unread: false, busy: false, messages: [], modelSelection: { instanceId: "test", model: "m" },
}));
const room = (patch: Partial<Group> = {}): Group => ({
  id: "desk", threadId: "desk-thread", name: "Desk HQ", description: "The recruiting desk", memberIds: bots.map((bot) => bot.id),
  defaultResponder: { kind: "member", botId: "bot-0" }, bulletin: "Desk HQ: the recruiting desk's room.\nKeep it short.",
  unread: false, createdAt: 1, setupCompletedAt: 1, messages: [],
  usage: { input: 1200, output: 300, costUsd: 0.42, turns: 2 },
  tasks: [{ threadId: "desk-thread", title: "Desk HQ", createdAt: 1 }],
  ...patch,
});

const view = (group: Group, ogb?: unknown) => {
  vi.stubGlobal("window", { ...globalThis.window, ogb });
  try {
    return renderToStaticMarkup(createElement(GroupView, { group }));
  } finally {
    vi.unstubAllGlobals();
  }
};
const header = (markup: string) => /<div[^>]*data-roomhead-row[\s\S]*?(?=<div[^>]*role="log"|<form|$)/.exec(markup)?.[0] ?? "";

// Every control the header shows today, by what marks it in the markup.
const CONTROLS = {
  threads: 'aria-label="All threads"',
  find: 'aria-label="Find in conversation"',
  export: 'aria-label="Export conversation"',
  turnLimit: 'data-testid="conversation-turn-limit"',
  usage: 'data-testid="group-usage-chip"',
  folder: 'title="Group working folder"',
  responder: 'aria-label="Default responder"',
  members: 'aria-label="Manage members: 9 bots in this group"',
};
const shown = (markup: string) => Object.entries(CONTROLS).filter(([, mark]) => markup.includes(mark)).map(([name]) => name);
const BULLETIN = "Desk HQ: the recruiting desk&#x27;s room.";

beforeEach(() => {
  fixture.advanced = false;
  fixture.state = { bots };
  fixture.chrome = undefined;
  fixture.dispatch.mockReset();
});
afterEach(() => closeRoomPanel());

describe("the room header in Simple mode", () => {
  it("shows only the room's name and up to three faces with +N", () => {
    const markup = view(room());
    const head = header(markup);
    expect(shown(head)).toEqual(["members"]);
    expect(head).toContain("data-room-name=");
    expect(head).toContain('aria-label="Open settings for Desk HQ"');
    expect(head).toContain("The recruiting desk");
    expect(head.match(/data-held|title="(?:Desk Manager|Vendor Bench|Job Board Sourcer|Paperwork|Phone Screener|Matcher|Interview Coordinator|Submission Writer|Timesheets)"/g)).toHaveLength(3);
    expect(head).toContain(">+6</span>");
    expect(markup).not.toContain(BULLETIN);
  });

  it("on a team, says who reads the room once: one glyph by its name, the words in its tooltip, none by the message box", () => {
    expect(header(view(room()))).not.toContain("data-room-audience");
    fixture.state = { bots, config: { team: { id: "acme", name: "Acme" }, rooms: { turnTimeoutMinutes: 5 } } as unknown as AppState["config"] };
    for (const advanced of [false, true]) {
      fixture.advanced = advanced;
      const markup = view(room());
      expect(header(markup).match(/data-room-audience/g)).toHaveLength(1);
      expect(header(markup)).toContain('title="Shared · everyone in this group chat can see"');
      expect(markup.match(/everyone in this group chat can see/g), "said by the title alone").toHaveLength(2);
    }
  });

  it("draws no +N while every member has a face", () => {
    const head = header(view(room({ memberIds: ["bot-0", "bot-1", "bot-2"] })));
    expect(head.match(/title="(?:Desk Manager|Vendor Bench|Job Board Sourcer)"/g)).toHaveLength(3);
    expect(head).not.toMatch(/>\+\d/);
  });

  it("keeps every control and the instructions line in Advanced mode", () => {
    fixture.advanced = true;
    const markup = view(room());
    expect(shown(header(markup))).toEqual(Object.keys(CONTROLS));
    expect(header(markup)).not.toContain("data-room-name");
    expect(markup).toContain(BULLETIN);
  });

  it("caps Advanced-mode faces with +N so a crowded Everyone room cannot spill past the header", () => {
    fixture.advanced = true;
    const head = header(view(room()));
    expect(head).toContain("data-room-face-strip=");
    expect(head).toContain("gap-1.5");
    expect(head.match(/data-held|title="(?:Desk Manager|Vendor Bench|Job Board Sourcer|Paperwork|Phone Screener|Matcher|Interview Coordinator|Submission Writer|Timesheets)"/g)).toHaveLength(3);
    expect(head).toContain(">+6</span>");
    expect(head).toMatch(/title="[^"]*Paperwork/);
    expect(head).toContain("max-w-full");
  });

  it("lists overflow members on the +N chip for a remote client that cannot open Manage members", () => {
    fixture.advanced = true;
    const head = header(view(room(), { remoteClient: { active: true } }));
    expect(head).toContain(">+6</span>");
    expect(head).toMatch(/title="[^"]*(?:Paperwork|Phone Screener|Matcher)/);
  });

  it("keeps today's header on a remote client, which cannot open the Room panel", () => {
    const markup = view(room(), { remoteClient: { active: true } });
    // A remote client never had the folder chip, the responder picker or Manage members.
    expect(shown(header(markup))).toEqual(["threads", "find", "export", "turnLimit", "usage"]);
    expect(header(markup)).not.toContain("data-room-name");
    expect(markup).toContain(BULLETIN);
  });

  it("leaves a DM's header as it is", () => {
    const markup = view(room({ dm: true, memberIds: ["bot-0"], name: "Desk Manager" }));
    expect(shown(header(markup))).toEqual(["find", "export", "turnLimit", "usage"]);
    expect(header(markup)).not.toContain("data-room-name");
  });

  it("gives a room an older app left without setup the same calm header", () => {
    const markup = view(room({ setupCompletedAt: null, setupSkippedAt: null }));
    expect(header(markup)).toContain("data-room-name");
  });
});

describe("the Simple header's buttons", () => {
  let host: HTMLDivElement;
  let root: Root;
  const opened = { id: null as string | null };
  function Probe() {
    opened.id = useRoomPanel();
    return null;
  }
  const onOpenMembers = vi.fn();
  const draw = () => flushSync(() => root.render([
    createElement(RoomHeader, {
      key: "header", group: room(), members: bots, simple: true, remoteClient: false, findOpen: false,
      onToggleFind: vi.fn(), onToggleFolder: vi.fn(), onOpenMembers, membersTriggerRef: { current: null },
    }),
    createElement(Probe, { key: "probe" }),
  ]));
  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    flushSync(() => root.unmount());
    host.remove();
  });

  it("opens the Room panel from the room's name, and Manage members from the faces", () => {
    draw();
    flushSync(() => host.querySelector<HTMLButtonElement>("[data-room-name]")!.click());
    expect(opened.id).toBe("desk");
    flushSync(() => host.querySelector<HTMLButtonElement>("[data-room-faces]")!.click());
    expect(onOpenMembers).toHaveBeenCalledTimes(1);
  });

  it("cuts both buttons out of the window's drag region", () => {
    fixture.chrome = captionChrome("mac-inset");
    // Read off the markup: happy-dom's CSSStyleDeclaration drops the Electron-only property.
    const markup = renderToStaticMarkup(createElement(RoomHeader, {
      group: room(), members: bots, simple: true, remoteClient: false, findOpen: false,
      onToggleFind: vi.fn(), onToggleFolder: vi.fn(), onOpenMembers, membersTriggerRef: { current: null },
    }));
    expect(markup).toMatch(/^<div data-window-drag="" style="-webkit-app-region:drag"/);
    const buttons = markup.match(/<button[^>]*>/g)!;
    expect(buttons).toHaveLength(2);
    for (const button of buttons) expect(button).toContain('style="-webkit-app-region:no-drag"');
  });
});
