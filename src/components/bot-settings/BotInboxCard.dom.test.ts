// @vitest-environment happy-dom
// The Bot inbox card against the harness's answers: the key rides in the command once, settings save in one patch.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { Bot } from "@/state/store";

const URL_ = "https://scout.example.test/hooks/bot-inbox/b1/messages";
const fixture = vi.hoisted(() => ({ view: null as Record<string, unknown> | null, sent: [] as Array<{ path: string; body?: unknown }>, copied: [] as string[], offline: false, minted: 0 }));
vi.mock("@/lib/copy-text", () => ({ copyText: async (text: string) => { fixture.copied.push(text); return "copied"; } }));
vi.mock("@/state/store", () => ({
  api: async (path: string, init?: { method?: string; body?: string }) => {
    if (fixture.offline) throw new Error("offline");
    if (!init?.method || init.method === "GET") return fixture.view;
    const body = init.body ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    fixture.sent.push({ path, body });
    if (path.endsWith("/new-key")) {
      fixture.view = { ...fixture.view, key: `bik_key${++fixture.minted}` };
      return fixture.view;
    }
    if (body && "enabled" in body) {
      fixture.view = { ...fixture.view, enabled: body.enabled === true, ...(body.enabled ? { key: `bik_key${++fixture.minted}` } : {}) };
      return fixture.view;
    }
    fixture.view = { ...fixture.view, ...body };
    return fixture.view;
  },
}));

const { BotInboxCard } = await import("./BotInboxCard");

let host: HTMLDivElement;
let root: Root;
const bot = { id: "b1", name: "Scout" } as Bot;
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const mount = async () => { flushSync(() => root.render(createElement(BotInboxCard, { bot }))); await settle(); };
const unmount = () => { flushSync(() => root.unmount()); root = createRoot(host); };
const find = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const click = async (id: string) => { flushSync(() => find(id)!.click()); await settle(); };
const type = async (id: string, value: string) => {
  const input = find(id) as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  flushSync(() => { input.dispatchEvent(new Event("input", { bubbles: true })); });
  await settle();
};

beforeEach(() => {
  setLocale("en");
  Object.assign(fixture, {
    view: { enabled: false, address: "inbox:b1", url: URL_, allowSenders: [], notify: true, canManage: true, unread: 0, entries: [] },
    sent: [], copied: [], offline: false, minted: 0,
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); });

describe("the Bot inbox card", () => {
  it("turns the inbox on, shows the key once in the curl, and copies it", async () => {
    await mount();
    expect(find("bot-inbox-curl")).toBeNull();
    await click("bot-inbox-switch");
    expect(fixture.sent[0]).toEqual({ path: "/api/bots/b1/bot-inbox", body: { enabled: true } });
    expect(find("bot-inbox-address")!.textContent).toBe("inbox:b1");
    const curl = find("bot-inbox-curl")!.textContent!;
    expect(curl).toContain("Bearer bik_key1");
    expect(curl).toContain(URL_);
    expect(find("bot-inbox-key-note")!.textContent).toContain("shown this once");
    await click("bot-inbox-copy");
    expect(fixture.copied).toEqual([curl]);
    expect(find("bot-inbox-copy")!.textContent).toContain("Copied");
  });

  it("replaces the key only after the person confirms", async () => {
    Object.assign(fixture.view!, { enabled: true });
    await mount();
    expect(find("bot-inbox-curl")!.textContent).toContain("YOUR_INBOX_KEY");
    await click("bot-inbox-new-key");
    expect(fixture.sent).toEqual([]);
    expect(host.textContent).toContain("A new key replaces the old one.");
    await click("bot-inbox-replace");
    expect(fixture.sent).toEqual([{ path: "/api/bots/b1/bot-inbox/new-key", body: undefined }]);
    expect(find("bot-inbox-curl")!.textContent).toContain("Bearer bik_key1");
  });

  it("saves the allowlist and automation in one patch and toggles notifications at once", async () => {
    Object.assign(fixture.view!, { enabled: true, notify: false });
    await mount();
    await type("bot-inbox-senders", "advisor, ops");
    await type("bot-inbox-automation", "auto-1");
    await click("bot-inbox-save");
    expect(fixture.sent[0]).toEqual({ path: "/api/bots/b1/bot-inbox", body: { allowSenders: ["advisor", "ops"], automationId: "auto-1" } });
    expect(find("bot-inbox-saved")).not.toBeNull();
    await click("bot-inbox-notify");
    expect(fixture.sent[1]).toEqual({ path: "/api/bots/b1/bot-inbox", body: { notify: true } });
  });

  it("shows waiting messages to a manager and hides the controls from someone who cannot edit", async () => {
    Object.assign(fixture.view!, {
      enabled: true, unread: 1,
      entries: [{ id: "e1", sender: "advisor", text: "Please review the draft.", at: 1, status: "replied", reply: { text: "Reviewed.", at: 2, by: "bot" } }],
    });
    await mount();
    expect(find("bot-inbox-entry")!.textContent).toContain("advisor");
    expect(find("bot-inbox-entry")!.textContent).toContain("Please review the draft.");
    expect(find("bot-inbox-entry")!.textContent).toContain("Reply: Reviewed.");
    unmount();
    Object.assign(fixture.view!, { canManage: false });
    await mount();
    expect(find("bot-inbox-switch")!.hasAttribute("disabled")).toBe(true);
    for (const gone of ["bot-inbox-curl", "bot-inbox-new-key", "bot-inbox-save", "bot-inbox-entry"]) expect(find(gone), gone).toBeNull();
    expect(host.textContent).toContain("Only people who can edit Scout can change this.");
  });

  it("shows its own error words when the server cannot be reached", async () => {
    fixture.offline = true;
    await mount();
    expect(host.textContent).toContain("Couldn’t read the bot inbox. Try again.");
    expect(find("bot-inbox-switch")!.hasAttribute("disabled")).toBe(true);
  });
});
