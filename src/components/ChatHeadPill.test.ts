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
const pill = (of: Bot, privacy: ChatHeadPrivacy, memoryAlert?: string, settingsOpen = false, extra: { switcher?: boolean; onRename?: (name: string) => void } = {}) =>
  renderToStaticMarkup(createElement(StoreContext.Provider,
    { value: { state: { ...initialState, settingsOpen } as AppState, dispatch: vi.fn(), flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as never },
    createElement(ChatHeadPill, { bot: of, avatar: { state: "idle", motion: "none", motionKey: 0, animated: false } as never, privacy, onToggle: vi.fn(), memoryAlert, switcher: true, ...extra })));
const classesOf = (tag: string) => tag.match(/class="([^"]*)"/)![1]!.split(" ");

it("names the shared chat beside the bot, so the person knows where they are", () => {
  expect(pill(bot("main"), { kind: "shared", team: "Acme" })).toContain("Shared chat");
});

it("says nothing extra off a team, and a private chat keeps its own name", () => {
  expect(pill(bot("main"), null)).not.toContain("Shared chat");
  expect(pill(bot("main"), null)).not.toContain("data-chathead-conversation");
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

it("is two buttons in one pill: the bare face opens the bot panel, the name and an always-shown chevron open the menu", () => {
  const markup = pill(bot("own", "Quarter numbers"), null);
  const face = markup.match(/<button[^>]*data-chathead-avatar[^>]*>/)![0];
  expect(face).toContain('aria-label="Open Rooms&#x27;s profile"');
  expect(face).toContain('aria-expanded="false"');
  expect(classesOf(face)).toEqual(expect.arrayContaining(["rounded-full", "hover:opacity-80", "focus-visible:outline-2", "motion-reduce:transition-none"]));
  expect(face, "no circle is drawn around the face").not.toMatch(/\bring(?:-|\b)|\bbg-(?!transparent)|shadow-/);
  const trigger = markup.match(/<button[^>]*aria-haspopup="menu"[^>]*>/)![0];
  expect(trigger).toContain('aria-label="Show Rooms&#x27;s conversations, Quarter numbers"');
  expect(trigger).not.toContain("data-tour");
  // The tour's "open its panel" step lights the whole pill, so the face, which opens the panel, is inside it.
  expect(markup).toMatch(/<div[^>]*data-chathead-pill="true" data-tour="bot-pill"/);
  expect(classesOf(trigger)).toEqual(expect.arrayContaining(["ps-1", "pe-3", "rounded-e-full"]));
  const chevron = markup.slice(markup.indexOf('aria-haspopup="menu"')).match(/<svg[^>]*lucide-chevron-down[^>]*>/)![0];
  expect(classesOf(chevron)).not.toContain("opacity-0");
  expect(classesOf(chevron)).toContain("motion-reduce:transition-none");
});

it("gives way on a narrow header in order: working first, then the conversation, the bot's name last", () => {
  const markup = pill({ ...bot("own", "Quarter numbers"), busy: true } as Bot, null);
  const working = markup.match(/<span[^>]*data-chathead-working[^>]*>/)![0];
  expect(classesOf(working)).toEqual(expect.arrayContaining(["basis-0", "grow", "max-w-max", "min-w-0", "truncate"]));
  const conversation = markup.match(/<span class="([^"]*)"><span data-chathead-conversation/)![1]!.split(" ");
  expect(conversation).toEqual(expect.arrayContaining(["basis-12", "grow-[999]", "max-w-max", "min-w-0"]));
  const name = markup.match(/<span dir="auto" title="Rooms" class="([^"]*)"/)![1]!.split(" ");
  expect(name).toEqual(expect.arrayContaining(["min-w-[3ch]", "max-w-[200px]", "truncate"]));
  expect(name.some((token) => token.startsWith("grow") || token.startsWith("basis"))).toBe(false);
  expect(markup.indexOf("Quarter numbers")).toBeLessThan(markup.indexOf("· Working"));
});

it("stays in place while the bot panel is open: the face is marked expanded, with no circle, and points at the panel", () => {
  const face = pill(bot("main"), null, undefined, true).match(/<button[^>]*data-chathead-avatar[^>]*>/)![0];
  expect(face).toContain('aria-expanded="true"');
  expect(face).toContain('aria-controls="bot-panel"');
  expect(face).not.toMatch(/\bring(?:-|\b)|\bbg-(?!transparent)|shadow-/);
  expect(pill(bot("main"), null, undefined, true)).not.toContain("inert");
});

it("is the same look as one button with no chevron in a forked conversation's panel, which names the conversation itself", () => {
  const markup = pill(bot("own", "Quarter numbers"), { kind: "private" }, undefined, false, { switcher: false });
  expect(markup).not.toContain("aria-haspopup");
  expect(markup).not.toContain("lucide-chevron-down");
  expect(markup).not.toContain("data-chathead-conversation");
  expect(markup.match(/<button/g)).toHaveLength(1);
  const button = markup.match(/<button[^>]*data-chathead-pill[^>]*>/)![0];
  expect(button).toContain('aria-label="Open Rooms&#x27;s profile, Private · only you"');
  expect(button).toContain("group");
  expect(markup).toContain("group-hover:opacity-80");
  expect(markup.match(/<span data-chathead-avatar[^>]*>/)![0]).not.toMatch(/\bring(?:-|\b)|\bbg-(?!transparent)|shadow-/);
});

it("offers a rename pencil beside the pill only when it may rename", () => {
  expect(pill(bot("main"), null)).not.toContain("data-chathead-rename");
  const markup = pill(bot("main"), null, undefined, false, { onRename: vi.fn() });
  const pencil = markup.match(/<button[^>]*data-chathead-rename[^>]*>/)![0];
  expect(pencil).toContain('aria-label="Rename Rooms"');
  // A phone has no room for it; the bot panel's name renames there.
  expect(classesOf(pencil)).toContain("max-md:hidden");
  // Beside the pill, never inside its menu button.
  expect(markup.indexOf("data-chathead-rename")).toBeGreaterThan(markup.lastIndexOf("lucide-chevron-down"));
});
