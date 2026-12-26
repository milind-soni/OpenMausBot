import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo } from "@/state/store";
import type { ModelPicker } from "./ModelPicker";
import { CODEX_USAGE_LIMIT_REACHED, CODEX_USAGE_URL } from "../../shared/codex-usage-limit";
import { failedTurnTool } from "../../shared/failed-turn";
import { PROVIDER_SAFETY_GUIDANCE } from "../../shared/provider-safety";
import { en } from "@/locales";

const fixture = vi.hoisted(() => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  return { showThreads: true, advanced: true, menus: [] as { ariaLabel: string; items: MenuRow[] }[], dispatch: vi.fn(), canWrite: null as boolean | null, showToolCalls: false, platform: "other", localReasonCode: "cua-driver-unavailable", localMessage: "", model: null as ComponentProps<typeof ModelPicker> | null,
  };
});
type MenuRow = { key: string; disabled?: boolean; heading?: string; active?: boolean; note?: string; submenu?: MenuRow[]; onSelect?: () => void };
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, config: fixture.showToolCalls ? { features: { showToolCalls: true } } : null,
      instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test" } as InstanceInfo] },
    dispatch: fixture.dispatch,
  }) };
});
// The real useCaptionChrome rides along: it only asks this module for the window chrome.
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: fixture.platform }, localComputer: { available: false, reasonCode: fixture.localReasonCode, message: fixture.localMessage } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/thread-preferences", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/thread-preferences")>(),
  useShowThreads: () => fixture.advanced && fixture.showThreads,
}));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.advanced, setAdvancedMode: vi.fn() }));
// The trigger still renders, so the markup assertions in this file see the same header.
vi.mock("./SidebarPopoverMenu", async (importOriginal) => ({
  ...await importOriginal<typeof import("./SidebarPopoverMenu")>(),
  SidebarPopoverMenu: (props: { ariaLabel: string; items: never[]; renderTrigger: (state: { open: boolean }) => unknown }) => {
    fixture.menus.push({ ariaLabel: props.ariaLabel, items: props.items });
    return props.renderTrigger({ open: false });
  },
}));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => fixture.canWrite, useReactor: () => "user", useSpeakerViewer: () => null }));
vi.mock("./CitationUI", async (importOriginal) => ({
  ...await importOriginal<typeof import("./CitationUI")>(),
  CitationSelectionToolbar: () => createElement("span", { "data-testid": "citation-toolbar" }),
}));
vi.mock("./ModelPicker", () => ({ ModelPicker: (props: ComponentProps<typeof ModelPicker>) => {
  fixture.model = props;
  return createElement("span", { "data-test-model-control": true });
} }));

const { ChatView, ErrorRow, FailedTurnRow } = await import("./ChatView");
const { claudeUpdateTarget } = await import("@/lib/failed-turn");
const { NewConversationInstead } = await import("./NewConversationInstead");
const { activityPreview } = await import("@/lib/failed-turn");
afterAll(() => vi.unstubAllGlobals());

const bot: Bot = {
  id: "bot", threadId: "selected", name: "Pepper", title: "", description: "", color: "green",
  notifications: true, unread: false, busy: true, messages: [],
  modelSelection: { instanceId: "test", model: "profile-default" },
  tasks: [{ threadId: "selected", title: "Selected", createdAt: 1, busy: false, activity: "idle",
    modelSelection: { instanceId: "test", model: "thread-model" }, approvalMode: "ask" }],
};

describe("the header's right side", () => {
  const header = (of: Bot = bot) => {
    fixture.menus = [];
    fixture.model = null;
    const markup = renderToStaticMarkup(createElement(ChatView, { bot: of }));
    return { markup, controls: markup.slice(markup.indexOf("data-chathead-controls"), markup.indexOf("role=\"log\"")) };
  };

  it("keeps the model picker and the bot's computer in view in Simple mode, with ⋯ left to the bot panel", () => {
    fixture.advanced = false;
    try {
      const { markup, controls } = header();
      expect(controls).toContain("data-test-model-control");
      expect(fixture.model).toMatchObject({ threadId: "selected" });
      const computer = controls.match(/<button[^>]*data-tour="computer"[^>]*>/)?.[0] ?? "";
      expect(computer.split(" ")).toEqual(expect.arrayContaining(["rounded-full", "size-9", "shadow-(--shadow-float)"]));
      expect(markup).not.toContain('data-testid="chat-more"');
      expect(fixture.menus.find((menu) => menu.ariaLabel === "More")).toBeUndefined();
      expect(markup).toContain("data-chathead-pill");
    } finally {
      fixture.advanced = true;
    }
  });

  it("keeps the model, the computer and ⋯ in a remote client's Simple header, whose settings panel has no room for them", () => {
    fixture.advanced = false;
    window.ogb = { remoteClient: { active: true } } as NonNullable<Window["ogb"]>;
    try {
      const { markup } = header();
      // The host checks the model against its own catalog, so a paired desktop can change it like the phone can.
      expect(markup).toContain("data-test-model-control");
      expect(fixture.model).toMatchObject({ bot: { id: "bot" }, threadId: "selected" });
      expect(markup).toContain('data-tour="computer"');
      expect(markup).toContain('data-testid="chat-more"');
      const more = fixture.menus.find((menu) => menu.ariaLabel === "More")!;
      expect(more.items.map((item) => item.key)).toEqual(["find", "new-thread", "start-fresh", "pin-thread", "publish", "copy", "download"]);
    } finally {
      delete window.ogb;
      fixture.advanced = true;
    }
  });

  it("moves Stop out of the Simple header into the composer's round button while a turn runs, Call beside it", () => {
    fixture.advanced = false;
    try {
      const busy = { ...bot, busy: true, tasks: (bot.tasks ?? []).map((task) => ({ ...task, busy: true })) };
      const { markup, controls } = header(busy);
      expect(controls).not.toContain("Stop this turn");
      const stop = markup.match(/<button[^>]*data-composer-stop="slot"[^>]*>/)?.[0] ?? "";
      expect(stop).toContain('aria-label="Stop this turn"');
      expect(markup).toContain('data-call-button="composer"');
      expect(header({ ...busy, waitingForTeammates: true, busy: false, tasks: (bot.tasks ?? []).map((task) => ({ ...task, busy: false, waitingForTeammates: true })) }).markup)
        .toContain('data-composer-stop="slot"');
    } finally {
      fixture.advanced = true;
    }
  });

  it("keeps Stop in the Advanced header while a turn runs", () => {
    const { controls } = header({ ...bot, busy: true, tasks: (bot.tasks ?? []).map((task) => ({ ...task, busy: true })) });
    expect(controls).toContain('title="Stop this turn"');
  });

  it("leaves Advanced mode's model, computer and ⋯ exactly as they were, the inspector unlocked", () => {
    fixture.advanced = true;
    const { markup } = header();
    expect(markup).toContain("data-test-model-control");
    expect(markup).toContain('data-tour="computer"');
    expect(markup).toContain('data-testid="chat-more"');
    const more = fixture.menus.find((menu) => menu.ariaLabel === "More")!;
    expect(more.items.map((item) => item.key)).toEqual(["find", "start-fresh", "pin-thread", "publish", "copy", "download", "activity", "inspector"]);
    const inspector = more.items.find((item) => item.key === "inspector")!;
    expect(inspector.disabled).toBeFalsy();
    expect(inspector.heading).toBeUndefined();
  });
});

describe("the Simple header", () => {
  it("is one pill: the avatar and name, the conversation away from the main one, a dot for another busy conversation, and a menu of its conversations, with no title, role or way back", () => {
    const busyElsewhere: Bot = { ...bot, title: "Research", mainThreadId: "other", tasks: [...bot.tasks!, { threadId: "other", title: "Other", createdAt: 0, busy: true, activity: "working" }] };
    fixture.advanced = false;
    fixture.menus = [];
    try {
      const simple = renderToStaticMarkup(createElement(ChatView, { bot: busyElsewhere }));
      const identity = simple.slice(simple.indexOf("data-chathead-identity"), simple.indexOf("data-chathead-controls"));
      const pill = identity.slice(identity.indexOf('data-chathead-pill="true"'), identity.indexOf("data-chathead-status"));
      expect(pill).toContain(">Pepper</span>");
      expect(pill).toContain('data-chathead-elsewhere="true"');
      expect(pill).toContain("lucide-chevron-down");
      expect(pill).toMatch(/data-chathead-conversation="true"[^>]*>Selected<\/span>/);
      for (const gone of ["data-chathead-switch", "data-chathead-threads"]) expect(pill, gone).not.toContain(gone);
      // The pill's menu lists the bot's conversations, then pinning and archiving the open side one, a new one and the bot panel.
      const switcher = fixture.menus.find((menu) => menu.ariaLabel === "Conversations")!;
      expect(switcher.items.map((item) => item.key)).toEqual(busyElsewhere.tasks!.map((task) => `thread:${task.threadId}`).concat("pin-thread", "archive-thread", "new-thread", "about"));
      expect(switcher.items[0]!.heading).toBe("Conversations");
      // The one real button beside the (mocked) menu is the face, which opens the bot panel.
      expect(identity.match(/<(button|a)[\s>]/g)).toHaveLength(1);
      expect(identity).toContain("data-chathead-avatar");
      for (const gone of ["data-chathead-role", "data-background-activity", "data-chathead-back", 'data-testid="chat-more"']) {
        expect(simple, gone).not.toContain(gone);
      }
      window.ogb = { remoteClient: { active: true } } as NonNullable<Window["ogb"]>;
      try {
        const remote = renderToStaticMarkup(createElement(ChatView, { bot: busyElsewhere }));
        // The same pill, its face and its menu, on a remote client: the activity row below stands in for the dot.
        expect(remote).toContain("data-chathead-avatar");
        expect(remote).not.toContain("data-chathead-elsewhere");
        expect(remote).toContain("data-background-activity");
      } finally {
        delete window.ogb;
      }
    } finally {
      fixture.advanced = true;
    }
    fixture.showThreads = false;
    const advanced = renderToStaticMarkup(createElement(ChatView, { bot: busyElsewhere }));
    expect(advanced, "Advanced draws the same pill").toContain("data-chathead-avatar");
    expect(advanced).not.toContain("data-chathead-elsewhere");
    expect(advanced).toContain("data-background-activity");
    expect(advanced).toContain("data-chathead-back");
    expect(advanced).toContain("data-chathead-role");
    fixture.showThreads = true;
  });

  it("opens the bot panel from the pill's menu", () => {
    fixture.advanced = false;
    fixture.menus = [];
    fixture.dispatch.mockClear();
    try {
      renderToStaticMarkup(createElement(ChatView, { bot }));
      fixture.menus.find((menu) => menu.ariaLabel === "Conversations")!.items.find((item) => item.key === "about")!.onSelect!();
      expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "toggleSettings", open: true }));
    } finally {
      fixture.advanced = true;
    }
  });
});

describe("header name", () => {
  it("renames only from the bot's settings in Simple mode: no pencil in the pill", () => {
    fixture.advanced = false;
    try {
      const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
      expect(markup).not.toContain('aria-label="Rename Pepper"');
      expect(markup.slice(markup.indexOf('data-chathead-pill="true"'), markup.indexOf("data-chathead-status"))).toContain(">Pepper</span>");
    } finally {
      fixture.advanced = true;
    }
  });

  it("keeps the rename pencil in Advanced mode, right beside the pill with the avatar and name", () => {
    fixture.advanced = true;
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    const start = markup.indexOf('<div data-chathead-pill="true"');
    expect(start).toBeGreaterThan(-1);
    const pill = markup.slice(start, markup.indexOf("data-chathead-controls"));
    expect(pill).toContain('aria-label="Open Pepper&#x27;s profile"');
    expect(pill).toContain("Rename Pepper");
    // The pencil is a button of its own beside the pill's menu button, never inside it.
    expect(pill.indexOf('aria-label="Rename Pepper"')).toBeGreaterThan(pill.indexOf("lucide-chevron-down"));
  });

  it("shows the bot's role beside the pill in Advanced mode, taking only the room the name leaves, and leaves it to the bot panel in Simple", () => {
    fixture.advanced = false;
    expect(renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, title: " Research " } }))).not.toContain("data-chathead-role");
    for (const advanced of [true]) {
      fixture.advanced = advanced;
      const markup = renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, title: " Research " } }));
      const identity = markup.slice(markup.indexOf("data-chathead-identity"), markup.indexOf("data-chathead-controls"));
      const role = identity.match(/<span data-chathead-role="true" class="([^"]*)"><span title="Research" class="([^"]*)">Research<\/span><\/span>/);
      expect(role, `advanced ${advanced}`).toBeTruthy();
      expect(role![1].split(" ")).toEqual(expect.arrayContaining(["min-w-0", "max-w-fit", "grow", "basis-0"]));
      expect(role![2].split(" ")).toEqual(expect.arrayContaining(["truncate", "text-[13px]", "text-ink-secondary"]));
      expect(identity.indexOf("data-chathead-role")).toBeGreaterThan(identity.indexOf("Rename Pepper"));
      expect(renderToStaticMarkup(createElement(ChatView, { bot }))).not.toContain("data-chathead-role");
    }
    fixture.advanced = true;
  });

  it("leaves a Chief's role out of the header when it only repeats the Chief of Staff badge", () => {
    const header = (title: string) => renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, chiefOfStaff: true, title } }));
    expect(header("chief of staff ")).not.toContain("data-chathead-role");
    expect(header("Operations lead")).toContain('<span title="Operations lead"');
    expect(renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, title: "Chief of Staff" } }))).toContain("data-chathead-role");
  });

  it("draws no working dots in the header pill, which says it in words in both modes, while a status still tells a screen reader", () => {
    for (const advanced of [true, false]) {
      fixture.advanced = advanced;
      const busyMarkup = renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, busy: true, tasks: (bot.tasks ?? []).map((task) => ({ ...task, busy: true })) } }));
      const idleMarkup = renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, busy: false } }));
      const pillOf = (markup: string) => {
        const start = markup.indexOf("data-chathead-pill");
        return markup.slice(start, markup.indexOf("data-chathead-status", start));
      };
      expect(pillOf(busyMarkup)).not.toContain("animate-status-pulse");
      expect(pillOf(busyMarkup).replace(/<span data-chathead-working[^>]*>· Working<\/span>/, "")).toBe(pillOf(idleMarkup));
      expect(/<span data-chathead-working="true" class="[^"]*lowercase text-ink-secondary">· Working<\/span>/.test(pillOf(busyMarkup))).toBe(true);
      expect(busyMarkup).toMatch(/<span role="status" class="sr-only" data-chathead-status="true">Working…<\/span>/);
      expect(idleMarkup).toMatch(/<span role="status" class="sr-only" data-chathead-status="true"><\/span>/);
      expect(busyMarkup).toContain(advanced ? 'title="Stop this turn"' : 'aria-label="Stop this turn"');
    }
    fixture.advanced = true;
  });

  it("marks the computer button live while a turn works in the browser, so a closed panel still shows it", () => {
    const working = (computer: Bot["computer"], busy: boolean) => renderToStaticMarkup(createElement(ChatView, {
      bot: { ...bot, computer, busy, tasks: (bot.tasks ?? []).map((task) => ({ ...task, busy })) },
    }));
    const button = (markup: string) => markup.match(/<button[^>]*data-tour="computer"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? "";
    expect(button(working("browser", true))).toContain('data-testid="computer-button-live"');
    expect(button(working("browser", true))).toContain('aria-label="Bot&#x27;s screen, In use now"');
    expect(button(working("browser", false))).toContain('aria-label="Bot&#x27;s screen"');
    expect(button(working("browser", false))).not.toContain("computer-button-live");
    expect(button(working("local", true))).not.toContain("computer-button-live");
    const pinned = renderToStaticMarkup(createElement(ChatView, {
      bot: { ...bot, computer: undefined, busy: true, tasks: (bot.tasks ?? []).map((task) => ({ ...task, busy: true, surface: "browser" as const })) },
    }));
    expect(button(pinned)).toContain('data-testid="computer-button-live"');
  });

  it("offers a Watch button only while a running tool uses the bot's screen", () => {
    const working = (tool: string, busy = true, computer: Bot["computer"] | "auto" = "cloud", ok?: boolean) => renderToStaticMarkup(createElement(ChatView, {
      bot: { ...bot, computer: computer === "auto" ? undefined : computer, busy, turnStartedAt: 1, tasks: (bot.tasks ?? []).map((task) => ({ ...task, busy, turnStartedAt: 1 })), messages: [
        { id: "ask", role: "user", kind: "text", at: 1, text: "Check the site" },
        { id: "tool", role: "bot", kind: "activity", at: 2, tool: { name: tool, ok } },
      ] } as Bot,
    }));
    const watch = (markup: string) => markup.match(/<button[^>]*data-testid="watch-screen"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? "";
    expect(watch(working("mcp__computer__click"))).toContain(">Watch<");
    expect(watch(working("mcp__browser__browser_snapshot", true, "auto"))).toContain(">Watch<");
    expect(watch(working("mcp__computer__click", false))).toBe("");
    expect(watch(working("Bash"))).toBe("");
    expect(watch(working("screenshot", true, "auto"))).toBe("");
    expect(watch(working("mcp__browser__browser_snapshot", true, "cloud", true))).toBe("");
    fixture.advanced = false;
    try {
      // Simple: one round monitor button, on the model's inline-start side. It is Watch while a screen is live.
      const monitors = (markup: string) => markup.match(/<button[^>]*data-tour="computer"[^>]*>/g) ?? [];
      const live = working("mcp__computer__click"), idle = working("Bash");
      expect(monitors(live)).toHaveLength(1);
      expect(watch(live)).toContain('aria-label="Watch"');
      expect(watch(live).split(" ")).toEqual(expect.arrayContaining(["size-9", "rounded-full"]));
      expect(watch(live)).not.toContain(">Watch<");
      expect(monitors(idle)).toHaveLength(1);
      expect(monitors(idle)[0]).toContain('aria-label="Bot&#x27;s screen"');
      for (const markup of [live, idle]) expect(markup.indexOf('data-tour="computer"')).toBeGreaterThan(markup.indexOf("data-test-model-control"));
    } finally {
      fixture.advanced = true;
    }
  });

  it("opens an empty chat in Simple mode on the welcome, and keeps Advanced mode's plain empty chat", () => {
    const markup = () => renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, busy: false } }));
    expect(markup()).not.toContain("data-chat-welcome");
    fixture.advanced = false;
    try {
      expect(markup()).toContain(">I can help you do anything.</h2>");
      expect(markup()).toContain("Just say what you need. Pepper sets itself up for the job.");
      expect(markup().match(/<button[^>]*data-starter=/g)).toHaveLength(4);
    } finally {
      fixture.advanced = true;
    }
  });

  it("centres the bot in the header's middle column, which gives way before the controls on either side", () => {
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    const row = markup.match(/data-chathead-row="true" class="([^"]*)"/)?.[1] ?? "";
    expect(row.split(" ")).toEqual(expect.arrayContaining(["grid", "grid-cols-[minmax(max-content,1fr)_minmax(0,auto)_minmax(max-content,1fr)]", "gap-x-6"]));
    expect(markup).toMatch(/data-chathead-identity="true" class="[^"]*min-w-0[^"]*col-start-2 justify-center-safe/);
    expect(markup).toMatch(/data-chathead-controls="true" class="[^"]*shrink-0[^"]*col-start-3 justify-self-end/);
  });
});

describe("glass header", () => {
  it("floats the header over the transcript, which starts below it and scrolls on underneath", () => {
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    const frame = markup.indexOf("data-glass-frame");
    const header = markup.indexOf('data-glass-bar="top"');
    const name = markup.indexOf("data-chathead-row");
    const scroller = markup.indexOf('class="glass-scroller ');
    expect(frame).toBeGreaterThan(-1);
    expect(frame).toBeLessThan(header);
    expect(header).toBeLessThan(name);
    expect(name).toBeLessThan(scroller);
    expect(markup.slice(frame, header)).toContain("[--glass-tint:var(--color-app)]");
    expect(markup.slice(scroller)).toMatch(/class="glass-scroller-content[^"]*"[^>]*role="log"/);
  });

  it("fades the transcript into the canvas under the header in both modes", () => {
    const bar = (markup: string) => markup.match(/<div data-glass-bar="top"[^>]*>/)?.[0] ?? "";
    const advanced = renderToStaticMarkup(createElement(ChatView, { bot }));
    expect(bar(advanced)).toContain('data-glass-fade=""');
    // Advanced keeps its band: no floating header, no mask on the transcript.
    expect(bar(advanced)).not.toContain("data-chathead-float");
    expect(advanced).not.toContain("data-top-fade");
    expect(advanced).toMatch(/class="glass-scroller [^"]*" data-composer-cut="" style="--composer-top:\d+px;scroll-padding-bottom:calc\(/);
    fixture.advanced = false;
    try {
      const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
      expect(bar(markup)).toContain('data-glass-fade=""');
      expect(bar(markup)).not.toContain("before:hidden");
      // Simple has no band: its controls float, and the transcript runs to the top edge under them and fades in.
      expect(bar(markup)).toContain('data-chathead-float=""');
      expect(markup).toMatch(/class="glass-scroller [^"]*" data-top-fade="" data-composer-cut="" style="--composer-top:\d+px;scroll-padding-bottom:calc\(/);
    } finally {
      fixture.advanced = true;
    }
  });

  it("holds every row's positioned parts inside the transcript, so nothing in it can make the window scroll", () => {
    // An absolutely positioned reply label with no positioned ancestor in the scroller is placed past
    // the window, which then scrolls by script: an app frame's scrollIntoView lifts the whole app off the top.
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    const transcript = markup.match(/class="(glass-scroller-content[^"]*)"[^>]*role="log"/)?.[1] ?? "";
    expect(transcript.split(" ")).toContain("relative");
  });
});

/** The approval levels in the composer's + menu, from the newest render. */
const levelRows = () => fixture.menus.findLast((menu) => menu.ariaLabel === "Add")!.items.find((row) => row.key === "approval")!.submenu!;
const pickLevel = (mode: string) => levelRows().find((row) => row.key === `approval:${mode}`)!.onSelect!();

describe("thread control placement", () => {
  it.each([true, false])("leaves All threads out of the header in both modes (advanced: %s)", (advanced) => {
    fixture.advanced = advanced;
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    expect(markup).not.toContain('aria-label="All threads"');
    expect(markup.includes('data-testid="chat-more"')).toBe(advanced);
    fixture.advanced = true;
  });

  it.each([true, false])("calls from the composer beside dictation, not the header (advanced %s)", (advanced) => {
    fixture.advanced = advanced;
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    const header = markup.slice(markup.indexOf("data-chathead-controls"), markup.indexOf("data-composer-row"));
    expect(header).not.toContain("data-call-button");
    expect(markup).not.toContain('data-call-button="header"');
    const actions = markup.slice(markup.indexOf("data-composer-actions"));
    expect(actions).toContain('data-call-button="composer"');
    expect(markup.match(/data-call-button=/g)).toHaveLength(1);
    fixture.advanced = true;
  });

  it("gives the editor its own line above the composer's footer of controls", () => {
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    expect(markup).toContain("@container/composer");
    const row = /data-composer-row="[^"]*" class="([^"]*)"/.exec(markup)!.at(1)!.split(" ");
    expect(row).toContain("flex-wrap");
    const editor = /class="mention-editor ([^"]*)"/.exec(markup)!.at(1)!.split(" ");
    expect(editor).toEqual(expect.arrayContaining(["min-w-0", "flex-1", "basis-full"]));
    const textarea = /<textarea[^>]*class="([^"]*)"/.exec(markup)!.at(1)!.split(" ");
    expect(textarea).toContain("min-h-6");
    expect(textarea).not.toContain("min-h-14");
  });

  it("keeps the composer inert until the deleted thread's replacement transcript arrives", () => {
    const markup = renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, awaitingThreadSnapshot: true } }));
    expect(markup).toMatch(/<textarea[^>]*disabled=""[^>]*aria-busy="true"/);
    expect(markup).not.toContain("Finish group setup");
  });
  it("offers trusted modes in the composer without requiring a Full bot default", () => {
    const fullBot = { ...bot, busy: false, approvalMode: "full" as const };
    expect(renderToStaticMarkup(createElement(ChatView, { bot: fullBot }))).not.toContain("Use bot’s Full access for this thread");
    window.ogb = { approvals: { setMode: vi.fn() } } as unknown as NonNullable<Window["ogb"]>;
    expect(renderToStaticMarkup(createElement(ChatView, { bot: fullBot }))).not.toContain("Use bot’s Full access for this thread");
    renderToStaticMarkup(createElement(ChatView, { bot }));
    pickLevel("custom");
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "updateTask", botId: "bot", threadId: "selected", patch: { approvalMode: "custom" } });
    delete window.ogb;
  });

  it("applies Full access from the composer at once, with or without the desktop bridge", () => {
    for (const bridge of [false, true]) {
      if (bridge) window.ogb = { approvals: { setMode: vi.fn() } } as unknown as NonNullable<Window["ogb"]>;
      fixture.dispatch.mockClear();
      const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
      expect(levelRows().some((row) => row.key === "approval:custom")).toBe(bridge);
      pickLevel("full");
      expect(fixture.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "updateTask", botId: "bot", threadId: "selected", patch: { approvalMode: "full" } });
      expect(markup).not.toContain('role="alertdialog"');
      delete window.ogb;
    }
  });

  it("explains provider safety errors without offering an ineffective Retry", () => {
    const markup = renderToStaticMarkup(createElement(ErrorRow, { message: "Blocked by our safety systems", onRetry: () => {} }));
    expect(markup).toContain("Full access controls tool approvals, not provider safety checks");
    expect(markup).not.toContain("<button");
    expect(renderToStaticMarkup(createElement(ErrorRow, { message: "Network timeout", onRetry: () => {} }))).toContain("<button");
  });
  it("shows the provider safety guidance from the catalog, word for word", () => {
    expect(en["chat.providerSafety.guidance"]).toBe(PROVIDER_SAFETY_GUIDANCE);
  });
  it("draws a failure that a later message followed as a grey note with its details, and only the current one in red", () => {
    const row = (quiet: boolean) => renderToStaticMarkup(createElement(FailedTurnRow, { tool: { name: "error: process exited with code 1", ok: false }, engine: undefined, quiet }));
    expect(row(false)).toContain('data-error-row="current"');
    expect(row(false)).toContain("bg-danger/10");
    expect(row(true)).toContain('data-error-row="past"');
    expect(row(true)).not.toContain("danger");
    expect(row(true)).toContain("text-ink-secondary");
    expect(row(true).includes("<details")).toBe(row(false).includes("<details"));
  });
  it("draws Retry and the next action on the 28px control step", () => {
    const retry = renderToStaticMarkup(createElement(ErrorRow, { message: "Network timeout", onRetry: () => {} }));
    const action = renderToStaticMarkup(createElement(ErrorRow, { message: "Network timeout", action: { label: "Open", onClick: () => {} } }));
    for (const markup of [retry, action]) {
      expect(markup).toContain('class="ui-button ui-button-md ');
      expect(markup).not.toContain("text-[13px]");
    }
  });
  it("directs ChatGPT plan limits to usage settings rather than repeatedly retrying", () => {
    const markup = renderToStaticMarkup(createElement(ErrorRow, { message: "ChatGPT plan usage limit reached (subscription_sharing_usage_limit_exceeded)", onRetry: () => {} }));
    expect(markup).toContain("Manage usage");
    expect(markup).toContain("https://chatgpt.com/settings/usage");
    expect(markup).not.toContain(">Retry<");
  });
  it("sends a Codex usage limit to the account's Codex usage page, not Retry", () => {
    const codex = { instanceId: "codex", driverKind: "codex", displayName: "Codex", snapshot: { state: "available", authenticated: true } } as unknown as InstanceInfo;
    const limit = `${CODEX_USAGE_LIMIT_REACHED} This is OpenAI's limit, not your MausBot plan. It resets at 5:23 PM (UTC).`;
    const markup = renderToStaticMarkup(createElement(FailedTurnRow, { tool: failedTurnTool(limit), engine: codex, onRetry: () => {} }));
    expect(markup).toContain(limit.replaceAll("'", "&#x27;"));
    expect(markup).toContain(`href="${CODEX_USAGE_URL}"`);
    expect(markup).toContain("Manage usage");
    expect(markup).not.toContain("<button");
  });
  it("turns an expired usage-limit error into history without hiding a new refusal", () => {
    const codex = { instanceId: "codex", driverKind: "codex", displayName: "Codex",
      snapshot: { state: "available", authenticated: true } } as unknown as InstanceInfo;
    const reset = Date.now() - 60_000;
    const limit = failedTurnTool(CODEX_USAGE_LIMIT_REACHED, { limitResetsAt: reset });
    const historical = renderToStaticMarkup(createElement(FailedTurnRow, {
      tool: limit, engine: codex, messageAt: reset - 10_000,
    }));
    expect(historical).toContain("Past usage-limit notice");
    expect(historical).toContain(CODEX_USAGE_LIMIT_REACHED.replaceAll("'", "&#x27;"));
    expect(historical).not.toContain("Manage usage");

    const recent = renderToStaticMarkup(createElement(FailedTurnRow, {
      tool: limit, engine: codex, messageAt: reset + 1_000,
    }));
    expect(recent).not.toContain("Past usage-limit notice");
    expect(recent).toContain("Manage usage");

    const pending = renderToStaticMarkup(createElement(FailedTurnRow, {
      tool: failedTurnTool(CODEX_USAGE_LIMIT_REACHED, { limitResetsAt: Date.now() + 60_000 }),
      engine: codex, messageAt: Date.now() - 1_000,
    }));
    expect(pending).not.toContain("Past usage-limit notice");
    expect(pending).toContain("Manage usage");

    const unknown = renderToStaticMarkup(createElement(FailedTurnRow, {
      tool: failedTurnTool(CODEX_USAGE_LIMIT_REACHED), engine: codex, messageAt: reset - 10_000,
    }));
    expect(unknown).toContain("Manage usage");

    const auth = renderToStaticMarkup(createElement(FailedTurnRow, {
      tool: failedTurnTool("Not logged in - please sign in", { setup: true, limitResetsAt: reset }),
      engine: codex, messageAt: reset - 10_000,
    }));
    expect(auth).not.toContain("Past usage-limit notice");
    expect(auth).toContain("Not logged in");
  });
  it("opens a signed-out engine's failed turn with one sentence and the sign-in, the CLI's words under Details", () => {
    const claude = {
      instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
      snapshot: { state: "available", authenticated: false },
      install: { command: { darwin: "x", linux: "x", win32: "x" }, signInCommand: "claude /login", server: { package: "@anthropic-ai/claude-code" } },
      authentication: { method: "paste-code" },
      models: { default: "sonnet", options: [] },
    } as InstanceInfo;
    const markup = renderToStaticMarkup(createElement(FailedTurnRow, { tool: { name: "error: Not logged in · Please run /login", ok: false, setup: true }, engine: claude, onRetry: () => {} }));
    expect(markup).toContain(">Claude isn&#x27;t signed in yet. Sign in below, then send your message again.</span>");
    expect(markup).toContain("Open Claude sign-in</button>");
    expect(markup).toMatch(/<summary[^>]*>Details<\/summary><p[^>]*>Not logged in · Please run \/login<\/p>/);
    expect(markup).not.toContain(">Retry<");
    const update = { name: "error: Claude Code 2.1.268 does not support this model", ok: false, setup: true, claudeUpdate: true };
    for (const engine of [claude, { ...claude, readOnly: true }]) {
      const row = renderToStaticMarkup(createElement(FailedTurnRow, { tool: update, engine }));
      expect(row).toContain(">Claude Code 2.1.268 does not support this model</span>");
      expect(row).not.toContain("isn&#x27;t signed in");
      expect(activityPreview(update, engine)).toBe("Claude Code 2.1.268 does not support this model");
    }
  });
  it("opens a failed turn with a technical cause on one plain line, the engine's words under Details", () => {
    const raw = 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}';
    const markup = renderToStaticMarkup(createElement(FailedTurnRow, { tool: { name: `error: ${raw}`, ok: false }, engine: undefined, onRetry: () => {} }));
    expect(markup).toContain(">The service is busy right now. Try again in a moment.</span>");
    expect(markup).toMatch(/<summary[^>]*>Details<\/summary><p[^>]*>API Error: 529/);
    expect(markup).toContain(" Retry</button>");
    const plain = renderToStaticMarkup(createElement(FailedTurnRow, { tool: { name: "error: no activity for 10 minutes — the turn was stopped", ok: false }, engine: undefined }));
    expect(plain).toContain(">no activity for 10 minutes — the turn was stopped</span>");
    expect(plain).not.toContain(">Details</summary>");
  });
  it("offers to update Claude Code for a too-old install, or hands over the command", () => {
    const claude = { instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available", authenticated: true } } as InstanceInfo;
    const markup = renderToStaticMarkup(createElement(ErrorRow, {
      message: "API Error: 400 Claude Code 2.1.268 does not support this model; version 2.1.280 or newer is required.",
      onRetry: () => {},
      setupInstance: claude,
      claudeUpdateInstance: claude,
    }));
    expect(markup).toContain("Update Claude for me");
    expect(markup).toContain("I&#x27;ll do it myself");
    expect(markup).not.toContain(">Retry<");
  });
  it("updates only a local Claude Code engine from chat", () => {
    const claude = { instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude" } as InstanceInfo;
    expect(claudeUpdateTarget(claude)).toBe(claude);
    expect(claudeUpdateTarget({ ...claude, readOnly: true })).toBeUndefined();
    expect(claudeUpdateTarget({ ...claude, driverKind: "codex" })).toBeUndefined();
    expect(claudeUpdateTarget(undefined)).toBeUndefined();
  });
  it("keeps Retry on the last failed turn after its digest, but never on an older turn", () => {
    const messages: Bot["messages"] = [
      { id: "ask", role: "user", kind: "text", at: 1, text: "Try the new model" },
      { id: "error", role: "bot", kind: "activity", at: 2, tool: { name: "error: outdated engine", ok: false } },
      { id: "digest", role: "bot", kind: "digest", at: 3, text: "no tool activity" },
    ];
    const render = () => renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, busy: false, messages } }));
    expect(render()).toContain("Retry</button>");
    messages.push({ id: "next", role: "user", kind: "text", at: 4, text: "A different request" });
    expect(render()).not.toContain("Retry</button>");
  });
  it("keeps Retry on a failed turn after hanging up, when the call's record is the last row", () => {
    const messages: Bot["messages"] = [
      { id: "ask", role: "user", kind: "text", at: 1, text: "Try the new model", via: "call", callId: "c1" },
      { id: "error", role: "bot", kind: "activity", at: 2, tool: { name: "error: outdated engine", ok: false } },
      {
        id: "record", role: "bot", kind: "call", at: 3, text: "Call with Pepper · 0:42",
        call: { callId: "c1", botId: "bot", client: "ios", startedAt: 0, endedAt: 3, seconds: 42, endReason: "hung-up" },
      },
    ];
    const render = () => renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, busy: false, messages } }));
    expect(render()).toContain("Retry</button>");
    expect(render()).toContain('data-testid="call-record"');
    messages.push({ id: "next", role: "user", kind: "text", at: 4, text: "A different request" });
    expect(render()).not.toContain("Retry</button>");
  });
  it.each([false, true])("keeps recovery visible and outside tool folds when tool calls are %s", (showToolCalls) => {
    fixture.showToolCalls = showToolCalls;
    const explanation = "Automatic recovery: Qwen could not start. Trying Backup · fixture-model once in this thread.";
    const messages: Bot["messages"] = [
      { id: "read", role: "bot", kind: "activity", at: 1, tool: { name: "Read", ok: true } },
      { id: "edit", role: "bot", kind: "activity", at: 2, tool: { name: "Edit", ok: true } },
      { id: "recovery", role: "bot", kind: "activity", at: 3, tool: { name: `recovery: ${explanation}`, ok: true } },
      { id: "bash", role: "bot", kind: "activity", at: 4, tool: { name: "Bash", ok: true } },
      { id: "write", role: "bot", kind: "activity", at: 5, tool: { name: "Write", ok: true } },
    ];
    try {
      const markup = renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, busy: false, messages } }));
      expect(markup).toContain('data-mid="recovery"><div role="status"');
      expect(markup).toContain(explanation);
      expect(markup).not.toContain(`recovery: ${explanation}`);
      expect(markup.match(/Automatic recovery:/g)).toHaveLength(1);
      if (!showToolCalls) expect(markup).not.toContain('data-testid="tool-activity"');
    } finally {
      fixture.showToolCalls = false;
    }
  });
  it.each([false, true])("shows a model notice as a status row when tool calls are %s", (showToolCalls) => {
    fixture.showToolCalls = showToolCalls;
    const explanation = "OpenCode no longer offers opencode/x-preview-f-free, so this conversation uses opencode/big-pickle.";
    const messages: Bot["messages"] = [
      { id: "read", role: "bot", kind: "activity", at: 1, tool: { name: "Read", ok: true } },
      { id: "notice", role: "bot", kind: "activity", at: 2, tool: { name: `notice: ${explanation}`, ok: true } },
      { id: "bash", role: "bot", kind: "activity", at: 3, tool: { name: "Bash", ok: true } },
      { id: "reply", role: "bot", kind: "text", at: 4, text: "ok" },
    ];
    try {
      const markup = renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, busy: false, messages } }));
      expect(markup).toContain('data-mid="notice"><div role="status"');
      expect(markup.match(/no longer offers/g)).toHaveLength(1);
      expect(markup).not.toContain(`notice: ${explanation}`);
      if (!showToolCalls) expect(markup).not.toContain('data-testid="tool-activity"');
    } finally {
      fixture.showToolCalls = false;
    }
  });

  it.each([false, true])("draws an answered skill card only with tool calls, and always one the bot applied on its own (tool calls: %s)", (showToolCalls) => {
    fixture.showToolCalls = showToolCalls;
    const card = (id: string, name: string, more: object = {}): Bot["messages"][number] => ({
      id, role: "bot", kind: "options", at: 1,
      card: { title: "Update a skill?", subtitle: name, options: ["Allow", "Deny"], requestId: id, tool: "stage_skill", answered: "allow",
        skillRequest: { version: 1, requestId: id, botId: "bot", threadId: "selected", stagedId: id, action: "update", name, gist: "", warnings: [], createdAt: 1 }, ...more },
    });
    try {
      const markup = renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, busy: false, messages: [card("a", "weekly-report"), card("b", "invoice-check", { autoApplied: true })] } }));
      expect(markup.includes("weekly-report")).toBe(showToolCalls);
      expect(markup).toContain("invoice-check");
    } finally {
      fixture.showToolCalls = false;
    }
  });

  it("offers the matching macOS Settings and relaunch actions only for a named CUA permission failure", () => {
    fixture.platform = "darwin";
    fixture.localMessage = "Screen Recording required";
    window.ogb = { platform: "darwin", permOpenSettings: vi.fn(), relaunch: vi.fn() } as unknown as NonNullable<Window["ogb"]>;
    const screen = renderToStaticMarkup(createElement(ErrorRow, {
      message: "OpenMausBot can't use this computer yet — embedded host failed: Screen Recording required. Relaunch OpenMausBot after granting any missing macOS permission.",
    }));
    expect(screen).toContain("Open Screen Recording Settings");
    expect(screen).toContain("Relaunch OpenMausBot");
    expect(screen).not.toContain("Open Accessibility Settings");
    fixture.localMessage = "Accessibility required";
    const accessibility = renderToStaticMarkup(createElement(ErrorRow, {
      message: "OpenMausBot can't use this computer yet — Accessibility required",
    }));
    expect(accessibility).toContain("Open Accessibility Settings");
    expect(accessibility).not.toContain("Open Screen Recording Settings");
    expect(renderToStaticMarkup(createElement(ErrorRow, {
      message: "OpenMausBot can't use this computer yet — Screen Recording required",
    }))).not.toContain("Open Screen Recording Settings");
    expect(renderToStaticMarkup(createElement(ErrorRow, { message: "Network timeout" }))).not.toContain("Open Screen Recording Settings");
    fixture.localReasonCode = "remote-server";
    expect(renderToStaticMarkup(createElement(ErrorRow, { message: "OpenMausBot can't use this computer yet — Screen Recording required" }))).not.toContain("Open Screen Recording Settings");
    fixture.localReasonCode = "cua-driver-unavailable";
    fixture.platform = "other";
    fixture.localMessage = "";
    delete window.ogb;
  });
  it.each([
    "شغّل الاختبارات\nThen run typecheck\nوبعدها ارفع الفرع",
    "שלום עולם\nThen run typecheck\nתודה רבה",
    `${"مرحبا\n".repeat(10)}Then run typecheck`,
  ])("applies per-line direction to the actual user text, including collapsed messages", (text) => {
    const markup = renderToStaticMarkup(createElement(ChatView, { bot: {
      ...bot,
      messages: [{ id: "mixed-script", role: "user", kind: "text", at: 1, text }],
    } }));
    // unicode-bidi does not inherit, so the class must sit on the node holding the prose.
    expect(markup).toMatch(/<div class="chat-text[^"]*"[^>]*>(?:شغّل|שלום|مرحبا)/);
    expect(markup).not.toMatch(/class="[^"]*chat-text[^"\n]*bg-bubble-user/);
  });

  it("keeps the header on one row however narrow the column: the name gives way, the controls never wrap under it", () => {
    for (const advanced of [true, false]) {
      fixture.advanced = advanced;
      const markup = renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, busy: false } }));
      const row = /data-chathead-row="[^"]*" class="([^"]*)"/.exec(markup)!;
      const identity = /data-chathead-identity="[^"]*" class="([^"]*)"/.exec(markup)!;
      const controls = /data-chathead-controls="[^"]*" class="([^"]*)"/.exec(markup)!;
      for (const classes of [row[1], identity[1], controls[1]]) expect(classes).not.toMatch(/wrap|basis-full/);
      expect(identity[1].split(" ")).toContain("min-w-0");
      expect(controls[1].split(" ")).toContain("shrink-0");
    }
    fixture.advanced = true;
  });

  it("keeps the Chief of Staff badge on one line instead of stacking a word per line", () => {
    const markup = renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, busy: false, chiefOfStaff: true } }));
    const badge = /<span title="Chief of Staff" class="([^"]*)"><svg[^>]*lucide-crown[^]*?<\/svg> <span class="([^"]*)">Chief of Staff<\/span>/.exec(markup)!;
    expect(badge[1].split(" ")).toEqual(expect.arrayContaining(["shrink-0", "whitespace-nowrap"]));
    expect(badge[2].split(" ")).toContain("@max-4xl/chathead:sr-only");
  });

  it("shows the selected thread's model and its level under the composer's field in Advanced", () => {
    fixture.menus = [];
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    expect(markup.match(/data-test-model-control/g)).toHaveLength(1);
    expect(markup.indexOf("data-test-model-control")).toBeGreaterThan(markup.indexOf("<textarea"));
    expect(markup.slice(markup.indexOf("data-chathead-controls"), markup.indexOf('role="log"'))).not.toContain("data-test-model-control");
    expect(markup).not.toContain('aria-label="Thread settings"');
    expect(fixture.model).toMatchObject({ threadId: "selected", quiet: true, bot: { busy: false, modelSelection: { model: "thread-model" } } });
    expect(levelRows().find((row) => row.key === "approval:ask")?.active).toBe(true);
    pickLevel("auto");
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "updateTask", botId: "bot", threadId: "selected", patch: { approvalMode: "auto" } });
  });

  it("keeps the model in Simple mode's header", () => {
    fixture.advanced = false;
    try {
      const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
      expect(markup.match(/data-test-model-control/g)).toHaveLength(1);
      expect(markup.indexOf("data-test-model-control")).toBeLessThan(markup.indexOf('role="log"'));
      expect(fixture.model?.quiet).toBeUndefined();
    } finally {
      fixture.advanced = true;
    }
  });

  it("changes a working thread's level from the composer, saying the bot is working", () => {
    fixture.menus = [];
    renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, busy: true, tasks: (bot.tasks ?? []).map((task) => ({ ...task, busy: true })) } }));
    const level = fixture.menus.findLast((menu) => menu.ariaLabel === "Add")!.items.find((row) => row.key === "approval")!;
    expect(level.note).toBe(en["approvalMode.whileWorking"]);
    pickLevel("full");
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "updateTask", botId: "bot", threadId: "selected", patch: { approvalMode: "full" } });
  });

  it("offers remote clients the model picker but keeps approval changes on the host", () => {
    window.ogb = { remoteClient: { active: true } } as NonNullable<Window["ogb"]>;
    try {
      fixture.model = null;
      fixture.menus = [];
      const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
      expect(markup).toContain("data-test-model-control");
      expect(fixture.model).toMatchObject({ bot: { id: "bot" }, threadId: "selected" });
      expect(fixture.menus.findLast((menu) => menu.ariaLabel === "Add")!.items.map((row) => row.key)).not.toContain("approval");
    } finally {
      delete window.ogb;
    }
  });

  it.each([true, false])("pins a place per conversation from the composer only in Advanced (advanced: %s)", (advanced) => {
    fixture.advanced = advanced;
    fixture.menus = [];
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    const plus = fixture.menus.findLast((menu) => menu.ariaLabel === "Add");
    expect(plus?.items.some((row) => row.key === "place") ?? false).toBe(advanced);
    expect(markup).not.toContain('data-testid="place-chip"');
    const pinned = renderToStaticMarkup(createElement(ChatView, { bot: { ...bot, tasks: (bot.tasks ?? []).map((task) => ({ ...task, surface: "browser" as const })) } }));
    expect(pinned.match(/data-testid="place-chip"/g) ?? []).toHaveLength(advanced ? 1 : 0);
    fixture.advanced = true;
  });
});

describe("screen reader announcements", () => {
  it("keeps the transcript log out of live announcements", () => {
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    expect(markup).toMatch(/role="log" aria-live="off" aria-label="Conversation with Pepper"/);
  });

  it("does not make the working label a second live region", async () => {
    const { TurnPresence } = await import("./TurnPresence");
    const markup = renderToStaticMarkup(createElement(TurnPresence, { avatar: null, visible: true, label: "Running a command", since: 1 }));
    expect(markup).toContain("Running a command");
    expect(markup).not.toMatch(/thinking-shimmer[^"]*" aria-live/);
  });

  it("renders one visually hidden status line for finished replies", () => {
    const markup = renderToStaticMarkup(createElement(ChatView, { bot }));
    expect(markup.match(/data-testid="transcript-announcer"/g)).toHaveLength(1);
    expect(markup).toMatch(/<p role="status" aria-live="polite" aria-atomic="true" class="sr-only" data-testid="transcript-announcer">/);
  });
});

describe("a guest's composer on a Cloud home", () => {
  it("offers a new conversation in one click, with no dialog", () => {
    const onNew = vi.fn();
    const markup = renderToStaticMarkup(createElement(NewConversationInstead, { onNew }));
    expect(markup).toContain("You can only write in conversations you started on this Cloud.");
    expect(markup).toContain(">New conversation<");
    expect(markup).not.toContain("<textarea");
    const tree = NewConversationInstead({ onNew }) as { props: { children: Array<{ type: string; props: { onClick?: () => void } }> } };
    tree.props.children.find((child) => child.type === "button")!.props.onClick!();
    expect(onNew).toHaveBeenCalledOnce();
  });

  it("takes the composer's place only where the device may not write", () => {
    fixture.canWrite = false;
    const refused = renderToStaticMarkup(createElement(ChatView, { bot }));
    expect(refused).toContain('data-testid="cloud-guest-composer"');
    expect(refused).not.toContain("<textarea");
    expect(refused).not.toContain('data-testid="citation-toolbar"');
    fixture.canWrite = true;
    const allowed = renderToStaticMarkup(createElement(ChatView, { bot }));
    expect(allowed).not.toContain('data-testid="cloud-guest-composer"');
    expect(allowed).toContain("<textarea");
    expect(allowed).toContain('data-testid="citation-toolbar"');
    fixture.canWrite = null;
  });
});

const { awayFromMainThread, openBot } = await import("@/state/store");

describe("the way back to the bot's own conversation", () => {
  const visiting: Bot = {
    ...bot, threadId: "side", mainThreadId: "main",
    tasks: [
      { threadId: "main", title: "Our chat", createdAt: 1, busy: false, activity: "idle" },
      { threadId: "side", title: "Routine report", createdAt: 2, busy: false, activity: "idle" },
    ],
  };
  const header = (shown: boolean, of: Bot) => {
    fixture.showThreads = shown;
    try { return renderToStaticMarkup(createElement(ChatView, { bot: of })); } finally { fixture.showThreads = true; }
  };

  it("offers it with threads hidden while a side thread is open, and opens the main thread", () => {
    expect(header(false, visiting)).toContain("data-chathead-back");
    expect(header(false, visiting)).toContain("Back to your chat");
    expect(awayFromMainThread(visiting, false)).toBe(true);
    fixture.dispatch.mockReset();
    openBot(fixture.dispatch, visiting, false);
    expect(fixture.dispatch.mock.calls.map(([action]) => action)).toContainEqual(expect.objectContaining({ threadId: "main" }));
  });

  it("never with threads shown, nor in the main thread itself", () => {
    expect(header(true, visiting)).not.toContain("data-chathead-back");
    expect(header(false, { ...visiting, threadId: "main" })).not.toContain("data-chathead-back");
    expect(header(false, { ...visiting, mainThreadId: "unknown" })).not.toContain("data-chathead-back");
  });
});
