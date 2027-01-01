import { afterEach, describe, expect, it, vi } from "vitest";

const sounds = vi.hoisted(() => ({ enabled: true, finished: true, reports: true, changed: null as (() => void) | null }));
vi.mock("./notification-preferences", () => ({
  notificationSoundsEnabled: () => sounds.enabled,
  finishedNotificationsEnabled: () => sounds.finished,
  reportNotificationsEnabled: () => sounds.reports,
  subscribeNotificationPreferences: (listener: () => void) => { sounds.changed = listener; return () => { sounds.changed = null; }; },
}));

import { setLocale } from "./i18n";
import {
  personOfNotice,
  requestNotificationPermission,
  setNotificationPlace,
  shareNotificationChoices,
  showDirectNotification,
  showNotification,
  type NotifyFrame,
} from "./notify";

const frame: NotifyFrame = {
  kind: "done",
  botId: "bot-1",
  botName: "Maus",
  threadId: "thread-1",
  title: "Maus finished",
  body: "All done",
};

function installNotification(permission: NotificationPermission, focused = false) {
  const notices: Array<{ title: string; options?: NotificationOptions; onclick: (() => void) | null }> = [];
  const requestPermission = vi.fn(async () => "granted" as NotificationPermission);
  class FakeNotification {
    static permission = permission;
    static requestPermission = requestPermission;
    onclick: (() => void) | null = null;
    constructor(public title: string, public options?: NotificationOptions) {
      notices.push(this);
    }
  }
  vi.stubGlobal("Notification", FakeNotification);
  vi.stubGlobal("document", { hasFocus: () => focused });
  vi.stubGlobal("window", { focus: vi.fn() });
  return { notices, requestPermission };
}

afterEach(() => {
  vi.unstubAllGlobals();
  sounds.enabled = true;
  sounds.finished = true;
  sounds.reports = true;
});

describe("desktop notifications", () => {
  it("does not request permission from a background notification frame", () => {
    const { notices, requestPermission } = installNotification("default");
    showNotification(frame, vi.fn());
    expect(requestPermission).not.toHaveBeenCalled();
    expect(notices).toHaveLength(0);
  });

  it("requests permission through the explicit settings action", async () => {
    const { requestPermission } = installNotification("default");
    await requestNotificationPermission();
    expect(requestPermission).toHaveBeenCalledOnce();
  });

  it("contains rejected and synchronous permission failures so Settings can retry", async () => {
    const { requestPermission } = installNotification("default");
    requestPermission.mockRejectedValueOnce(new Error("blocked"));
    await expect(requestNotificationPermission()).resolves.toBe("default");
    requestPermission.mockImplementationOnce(() => { throw new Error("unavailable"); });
    await expect(requestNotificationPermission()).resolves.toBe("default");
    await expect(requestNotificationPermission()).resolves.toBe("granted");
  });

  it("reports a permission already decided without asking again", async () => {
    const { requestPermission } = installNotification("granted");
    await expect(requestNotificationPermission()).resolves.toBe("granted");
    expect(requestPermission).not.toHaveBeenCalled();
  });

  it("this device's switch mutes finished-work notices, never approval, sign-in or spend ones", () => {
    const { notices } = installNotification("granted");
    sounds.finished = false;
    showNotification(frame, vi.fn());
    expect(notices).toHaveLength(0);
    showNotification({ ...frame, kind: "approval" }, vi.fn());
    showNotification({ ...frame, kind: "sign-in" }, vi.fn());
    showNotification({ ...frame, kind: "spend" }, vi.fn());
    expect(notices).toHaveLength(3);
  });

  it("keeps scheduled reports on their own switch, apart from chat replies", () => {
    const { notices } = installNotification("granted");
    const report: NotifyFrame = { ...frame, routine: true, title: "Maus finished: Daily digest" };
    sounds.finished = false;
    showNotification(frame, vi.fn());
    showNotification(report, vi.fn());
    expect(notices.map((notice) => notice.title)).toEqual([report.title]);
    sounds.finished = true;
    sounds.reports = false;
    showNotification(frame, vi.fn());
    showNotification(report, vi.fn());
    expect(notices.map((notice) => notice.title)).toEqual([report.title, frame.title]);
  });

  it("keeps a suggestion on the finished-replies switch, and an urgent one off it", () => {
    const { notices } = installNotification("granted");
    const suggestion: NotifyFrame = { ...frame, kind: "suggestion", title: "Maus has a suggestion" };
    sounds.reports = false;
    showNotification(suggestion, vi.fn());
    sounds.finished = false;
    showNotification(suggestion, vi.fn());
    showNotification({ ...suggestion, title: "Maus: due today", urgent: "today" }, vi.fn());
    expect(notices.map((notice) => notice.title)).toEqual(["Maus has a suggestion", "Maus: due today"]);
  });

  it("shows an urgent suggestion over any chat but its own, where another banner of its bot does not replace it", () => {
    const urgent: NotifyFrame = { ...frame, kind: "suggestion", urgent: "clash" };
    const { notices } = installNotification("granted", true);
    showNotification(urgent, vi.fn(), undefined, frame.threadId);
    showNotification({ ...urgent, urgent: undefined }, vi.fn(), undefined, frame.threadId);
    expect(notices).toHaveLength(0);
    showNotification(urgent, vi.fn(), undefined, "another-thread");
    showNotification(frame, vi.fn(), undefined, "another-thread");
    expect(notices).toHaveLength(2);
    expect(notices[0]!.options?.tag).not.toBe(notices[1]!.options?.tag);
    showNotification({ ...urgent, threadId: "its-other-chat" }, vi.fn(), undefined, "another-thread");
    expect(notices[2]!.options?.tag).not.toBe(notices[0]!.options?.tag);
    const behind = installNotification("granted", false);
    showNotification(urgent, vi.fn(), undefined, frame.threadId);
    expect(behind.notices).toHaveLength(1);
  });

  it("of what a bot watches, an urgent one has a sound on the desktop, a roundup does not", () => {
    const { notices } = installNotification("granted");
    const watch: NotifyFrame = { ...frame, kind: "watch", title: "Maus has news for you", body: "Dana answered" };
    showNotification({ ...watch, urgent: true }, vi.fn());
    showNotification(watch, vi.fn());
    showNotification({ ...frame, kind: "suggestion" }, vi.fn());
    expect(notices.map((notice) => notice.options?.silent ?? false)).toEqual([false, true, false]);
    sounds.enabled = false;
    showNotification({ ...watch, urgent: true }, vi.fn());
    expect(notices[3]!.options?.silent).toBe(true);
  });

  it("keeps a roundup on the finished-replies switch, and an urgent watch off it, in a place of its own", () => {
    const { notices } = installNotification("granted");
    const watch: NotifyFrame = { ...frame, kind: "watch" };
    sounds.finished = false;
    showNotification(watch, vi.fn());
    expect(notices).toHaveLength(0);
    showNotification({ ...watch, urgent: true }, vi.fn());
    showNotification({ ...frame, kind: "suggestion", urgent: "today" }, vi.fn());
    showNotification({ ...frame, kind: "approval" }, vi.fn());
    expect(new Set(notices.map((notice) => notice.options?.tag)).size).toBe(3);
  });

  it("shows a notification after permission is granted", () => {
    const { notices } = installNotification("granted");
    showNotification(frame, vi.fn());
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ title: frame.title, options: { body: frame.body, tag: `openmausbot:${frame.botId}` } });
  });

  it("stays quiet only when the exact target thread is already visible", () => {
    const { notices } = installNotification("granted", true);

    showNotification(frame, vi.fn(), undefined, frame.threadId);

    expect(notices).toHaveLength(0);
  });

  it("shows a spend notice even over the thread it points at, in its own stack", () => {
    const { notices } = installNotification("granted", true);

    showNotification({ ...frame, kind: "spend", title: "Monthly spend limit reached" }, vi.fn(), "https://avatar.test/a.png", frame.threadId);

    expect(notices).toHaveLength(1);
    expect(notices[0]!.options).toMatchObject({ tag: "openmausbot:spend", icon: undefined });
  });

  it("shows a stored Markdown body as plain text", () => {
    const { notices } = installNotification("granted");
    showNotification({ ...frame, body: "**Facture reçue** — [voir](https://example.com)" }, vi.fn());
    expect(notices[0]?.options?.body).toBe("Facture reçue — voir");
  });

  it("keeps literal backticks and markup in a notification's code span", () => {
    const { notices } = installNotification("granted");
    showNotification({ ...frame, body: "Use ``**value** ` [name](target)`` now" }, vi.fn());
    expect(notices[0]?.options?.body).toBe("Use **value** ` [name](target) now");
  });

  it("still alerts a focused app when another task is visible", () => {
    const { notices } = installNotification("granted", true);

    showNotification(frame, vi.fn(), undefined, "another-thread");

    expect(notices).toHaveLength(1);
  });

  it("opens the exact detached task carried by the notification", () => {
    const { notices } = installNotification("granted");
    const onOpen = vi.fn();

    showNotification({ ...frame, threadId: "detached-routine-thread" }, onOpen);
    notices[0]!.onclick?.();

    expect(window.focus).toHaveBeenCalledOnce();
    expect(onOpen).toHaveBeenCalledOnce();
    expect(onOpen).toHaveBeenCalledWith({
      botId: frame.botId,
      threadId: "detached-routine-thread",
    });
  });

  it("groups under the bot, not the thread", () => {
    const { notices } = installNotification("granted");

    showNotification(frame, vi.fn());
    showNotification(
      { ...frame, threadId: "thread-2", body: "Second task done" },
      vi.fn(),
    );

    expect(notices[0]?.options?.tag).toBe(`openmausbot:${frame.botId}`);
    expect(notices[1]?.options?.tag).toBe(`openmausbot:${frame.botId}`);
    showNotification({ ...frame, botId: "bot-2" }, vi.fn());
    expect(notices[2]?.options?.tag).toBe(`openmausbot:bot-2`);
  });

  it("carries the bot's avatar when its profile has one", () => {
    const { notices } = installNotification("granted");
    const avatarUrl = "/api/attachments/123e4567-e89b-12d3-a456-426614174000.png";

    showNotification(frame, vi.fn(), avatarUrl);
    expect(notices[0]?.options?.icon).toBe(avatarUrl);

    showNotification(frame, vi.fn(), null);
    expect(notices[1]?.options?.icon).toBeUndefined();
  });
});

describe("a colleague's message", () => {
  const cara = { email: "cara@acme.test", name: "Cara", pictureUrl: "/face.png" };

  it("is told in their name and words, one per person, by the same switches as a bot's", () => {
    const { notices } = installNotification("granted");
    const open = vi.fn();
    setNotificationPlace("Acme");
    sounds.enabled = false;
    showDirectNotification(cara, "2 * 3 * 4?", true, open);
    setNotificationPlace(null);
    expect(notices[0]).toMatchObject({ title: "Acme · Cara", options: { body: "2 * 3 * 4?", tag: "openmausbot:direct:cara@acme.test", icon: "/face.png", silent: true } });
    notices[0]!.onclick!();
    expect(window.focus).toHaveBeenCalled();
    expect(open).toHaveBeenCalled();
  });

  it("is not told over their chat on screen, nor without permission", () => {
    const looking = installNotification("granted", true);
    showDirectNotification(cara, "Hi", true, vi.fn());
    expect(looking.notices).toHaveLength(0);
    showDirectNotification(cara, "Hi", false, vi.fn());
    expect(looking.notices).toHaveLength(1);
    const { notices } = installNotification("default");
    showDirectNotification(cara, "Hi", false, vi.fn());
    expect(notices).toHaveLength(0);
  });
});

describe("on the desktop app, where main shows the banner so its click outlives the page", () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  function installBridge(answer: () => Promise<boolean>) {
    const installed = installNotification("granted");
    const show = vi.fn((_note: { botId: string; threadId: string }) => answer());
    vi.stubGlobal("window", { focus: vi.fn(), ogb: { desktopNotifications: { show } } });
    return { ...installed, show };
  }

  it("asks main, with the thread to come back to, and shows no banner of its own", async () => {
    const { notices, show } = installBridge(async () => true);
    showNotification(frame, vi.fn(), "/api/attachments/face.png");
    await flush();
    expect(show).toHaveBeenCalledWith({
      title: frame.title, body: frame.body, tag: "openmausbot:bot-1", silent: false, picture: "/api/attachments/face.png", botId: "bot-1", threadId: "thread-1",
    });
    expect(notices).toHaveLength(0);
  });

  it("asks main for a colleague's message too, and knows them again from the two ids main hands back", async () => {
    const { notices, show } = installBridge(async () => true);
    showDirectNotification({ email: "zoë.o'neil+work@acme.test", name: "Zoë", pictureUrl: "/face.png" }, "Hi", false, vi.fn());
    await flush();
    expect(notices).toHaveLength(0);
    const { botId, threadId, ...note } = show.mock.calls[0][0];
    expect(note).toEqual({ title: "Zoë", body: "Hi", tag: "openmausbot:direct:zoë.o'neil+work@acme.test", silent: false, picture: "/face.png" });
    expect(`${botId}${threadId}`).toMatch(/^[\w-]{1,128}$/);
    expect(personOfNotice({ botId, threadId })).toBe("zoë.o'neil+work@acme.test");
    expect(personOfNotice({ botId: "bot-1", threadId })).toBeNull();
    expect(personOfNotice({ botId, threadId: "not base64url!" })).toBeNull();
  });

  it("shows a colleague's message itself when main shows nothing", async () => {
    const { notices } = installBridge(async () => false);
    const open = vi.fn();
    showDirectNotification({ email: "cara@acme.test", name: "Cara" }, "Hi", false, open);
    await flush();
    notices[0]!.onclick!();
    expect(open).toHaveBeenCalledOnce();
  });

  it("offers the translated denial only on the original approval banner", () => {
    installNotification("granted");
    const show = vi.fn(async (_note: object) => true);
    vi.stubGlobal("window", { ogb: { desktopNotifications: { show, onDeny: vi.fn() } } });
    const denial = { threadId: frame.threadId, requestId: "req", messageId: "card" };
    const approval: NotifyFrame = { ...frame, kind: "approval", denial };
    showNotification(approval, vi.fn());
    showNotification({ ...approval, threadId: "inbox" }, vi.fn());
    showNotification({ ...approval, kind: "question" }, vi.fn());
    expect(show.mock.calls[0][0]).toMatchObject({ denial: { ...denial, label: "Decline" } });
    expect(show.mock.calls[1][0]).not.toHaveProperty("denial");
    expect(show.mock.calls[2][0]).not.toHaveProperty("denial");
  });

  it("hands main the same plain line for an older Markdown body", async () => {
    const { show } = installBridge(async () => true);
    showNotification({ ...frame, body: "**Facture reçue**" }, vi.fn());
    await flush();
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ body: "Facture reçue" }));
  });

  it("asks main for nothing without the person's permission or over the thread on screen, as ever", async () => {
    const denied = installBridge(async () => true);
    vi.stubGlobal("Notification", class { static permission = "denied"; });
    showNotification(frame, vi.fn());
    await flush();
    expect(denied.show).not.toHaveBeenCalled();
    const { show } = installBridge(async () => true);
    vi.stubGlobal("document", { hasFocus: () => true });
    showNotification(frame, vi.fn(), undefined, frame.threadId);
    await flush();
    expect(show).not.toHaveBeenCalled();
  });

  it.each([["says no", async () => false], ["fails", async () => { throw new Error("no handler"); }]])("shows its own when main %s, so a banner is never lost", async (_case, answer) => {
    const { notices } = installBridge(answer as () => Promise<boolean>);
    const onOpen = vi.fn();
    showNotification(frame, onOpen);
    await flush();
    expect(notices).toHaveLength(1);
    notices[0]!.onclick!();
    expect(onOpen).toHaveBeenCalledWith({ botId: "bot-1", threadId: "thread-1" });
  });
});

describe("this device's switches, for what main shows with no window open", () => {
  it("reach main now and at each change, until the page lets go", () => {
    const keepChoices = vi.fn(async () => {});
    vi.stubGlobal("window", { ogb: { desktopNotifications: { keepChoices } } });
    const stop = shareNotificationChoices();
    expect(keepChoices).toHaveBeenLastCalledWith({ sounds: true, finished: true, reports: true });
    sounds.enabled = sounds.reports = false;
    sounds.changed?.();
    expect(keepChoices).toHaveBeenLastCalledWith({ sounds: false, finished: true, reports: false });
    stop();
    expect(sounds.changed).toBeNull();
  });

  it("stay with the page in a browser and in an older app", () => {
    vi.stubGlobal("window", {});
    expect(() => shareNotificationChoices()()).not.toThrow();
    vi.stubGlobal("window", { ogb: { desktopNotifications: { show: vi.fn() } } });
    expect(() => shareNotificationChoices()()).not.toThrow();
  });
});

describe("notification sounds", () => {
  it("lets the platform play its sound by default", () => {
    const { notices } = installNotification("granted");
    showNotification(frame, vi.fn());
    expect(notices[0]?.options?.silent).toBeUndefined();
  });

  it("posts silently when sounds are muted on this computer, keeping the banner", () => {
    sounds.enabled = false;
    const { notices } = installNotification("granted");
    showNotification(frame, vi.fn());
    expect(notices).toHaveLength(1);
    expect(notices[0]?.options).toMatchObject({ body: frame.body, silent: true });
  });
});

describe("notification titles", () => {
  afterEach(() => setLocale("en"));

  it.each(["en", "pt-br"] as const)("displays the server's title unchanged with client language %s", (language) => {
    const { notices } = installNotification("granted");
    setLocale(language);
    for (const title of ["Maus em Launch tem uma pergunta", "Maus in Launch has a question", "Maus in Launch hat eine Frage"]) {
      showNotification({ ...frame, kind: "question", groupId: "g1", title }, vi.fn());
      expect(notices.at(-1)?.title).toBe(title);
    }
  });
});
