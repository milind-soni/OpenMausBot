import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

import { initialState, StoreContext, type AppState, type Bot } from "@/state/store";
import { ChatHeadPill, type ChatHeadPrivacy } from "./ChatHeadPill";

const bot = (threadId: string, title = "New thread"): Bot => ({
  id: "rooms", threadId, mainThreadId: "main", name: "Rooms", title: "", description: "", notifications: true, color: "green", unread: false,
  modelSelection: { instanceId: "claude", model: "test" }, messages: [],
  tasks: [{ threadId: "main", title: "Shared chat", createdAt: 1 }, { threadId: "own", title, createdAt: 2 }],
} as unknown as Bot);
const pill = (of: Bot, privacy: ChatHeadPrivacy, memoryAlert?: string, settingsOpen = false) => renderToStaticMarkup(createElement(StoreContext.Provider,
  { value: { state: { ...initialState, settingsOpen } as AppState, dispatch: vi.fn(), flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as never },
  createElement(ChatHeadPill, { bot: of, avatar: { state: "idle", motion: "none", motionKey: 0, animated: false } as never, privacy, onToggle: vi.fn(), memoryAlert })));

it("names the shared chat beside the bot, so the person knows where they are", () => {
  expect(pill(bot("main"), { kind: "shared", team: "Acme" })).toContain("Shared chat");
});

it("says nothing extra off a team, and a private chat keeps its own name", () => {
  expect(pill(bot("main"), null)).not.toContain("Shared chat");
  expect(pill(bot("own"), { kind: "private" })).toContain("Untitled chat");
  expect(pill(bot("own", "Quarter numbers"), { kind: "private" })).toContain("Quarter numbers");
});

it("names it too from another conversation's list, in the person's language", () => {
  const away = { ...bot("main"), mainThreadId: "elsewhere", tasks: [...bot("main").tasks!, { threadId: "elsewhere", title: "Other", createdAt: 3 }] } as Bot;
  expect(pill(away, { kind: "shared", team: "Acme" })).toContain("Shared chat");
});

it("puts a red exclamation by the name when memory is past its limit", () => {
  const alert = "60 lines are not being loaded";
  const markup = pill(bot("main"), null, alert);
  expect(markup).toContain("data-memory-limit");
  expect(markup).toContain("text-danger");
  expect(markup).toContain(alert);
  expect(pill(bot("main"), null)).not.toContain("data-memory-limit");
});

it("keeps the chevron hidden until the pill is hovered or focused", () => {
  const chevron = pill(bot("main"), null).match(/<span[^>]*data-chathead-chevron[^>]*>/)![0];
  const classes = chevron.match(/class="([^"]*)"/)![1]!.split(" ");
  expect(classes).toEqual(expect.arrayContaining(["w-0", "opacity-0", "group-hover:opacity-100", "group-focus-visible:opacity-100"]));
});

it("fades out and leaves the tab order while the bot panel is open, and comes back when it closes", () => {
  const slot = (html: string) => html.match(/<div[^>]*data-chathead-pill-slot[^>]*>/)![0];
  const open = slot(pill(bot("main"), null, undefined, true));
  expect(open).toContain('data-chathead-pill-slot="covered"');
  expect(open).toContain('inert=""');
  expect(open.match(/class="([^"]*)"/)![1]!.split(" ")).toEqual(expect.arrayContaining(["opacity-0", "pointer-events-none", "motion-reduce:transition-none"]));
  const shut = slot(pill(bot("main"), null));
  expect(shut).toContain('data-chathead-pill-slot="shown"');
  expect(shut).not.toContain("inert");
  expect(shut).not.toContain("opacity-0");
});
