// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Bot } from "@/state/store";
import { restoreComposerDraft } from "@/lib/drafts";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), api: vi.fn(), profileEmail: "", session: vi.fn(async () => ({ kind: "loopback" })) }));
const ENGINE = "claude-3f0c2b1e-9d1a-4c55-8a51-0a3a6f1e2b7c";
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, api: fixture.api, useStore: () => ({
    state: { ...original.initialState, bots: [scout], config: { profile: { name: "", email: fixture.profileEmail }, privacy: { usageData: true } },
      instances: [{ instanceId: ENGINE, driverKind: "claudeAgent", displayName: "Claude", capabilities: { agentsMcp: true } }] },
    dispatch: fixture.dispatch,
  }) };
});
vi.mock("@/lib/shared-session", () => ({ readSharedSessionState: fixture.session }));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("./CallView", () => ({ CallButton: () => null }));
vi.mock("./GroupCallView", () => ({ GroupCallButton: () => null }));

import { Composer } from "./Composer";

const scout: Bot = {
  id: "scout", threadId: "scout-thread", name: "Scout", title: "Support agent", description: "",
  color: "blue", notifications: false, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: ENGINE, model: "fake" },
};
const DRAFT = `bot:${scout.id}:${scout.threadId}`;

let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  restoreComposerDraft(DRAFT, { text: "", attachments: [] });
  fixture.profileEmail = "";
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  flushSync(() => root.render(createElement(Composer, { bot: scout })));
  await new Promise((resolve) => setTimeout(resolve, 0));
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  restoreComposerDraft(DRAFT, { text: "", attachments: [] });
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const textarea = () => container.querySelector("textarea")!;
const dialog = () => document.querySelector<HTMLElement>("[data-devs-email-dialog]");
const sent = () => fixture.dispatch.mock.calls.map(([action]) => action).filter((action) => action.type === "send");
function send(text: string) {
  flushSync(() => restoreComposerDraft(DRAFT, { text, attachments: [] }));
  flushSync(() => textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
}
function fill(value: string) {
  const field = dialog()!.querySelector("input")!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
  flushSync(() => field.dispatchEvent(new Event("input", { bubbles: true })));
}

describe("a @devs report with no email to answer it at", () => {
  it("reads the session only for a @devs message, never as the composer mounts", () => {
    expect(fixture.session).not.toHaveBeenCalled();
    send("the reply froze");
    expect(fixture.session).not.toHaveBeenCalled();
  });

  it("waits for an email, saves it to the profile, then sends the message", async () => {
    fixture.api.mockResolvedValue({ profile: { name: "", email: "ada@example.com" } });
    send("@devs the reply froze");
    expect(sent()).toEqual([]);
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    expect(dialog()!.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);

    fill(" Ada@Example.com ");
    flushSync(() => dialog()!.querySelector("form")!.requestSubmit());
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
    expect(fixture.api).toHaveBeenCalledWith("/api/config", expect.objectContaining({ method: "PUT", body: JSON.stringify({ profile: { email: "ada@example.com" } }) }));
    expect(sent()[0]).toEqual(expect.objectContaining({ botId: scout.id, text: "@devs the reply froze" }));
    expect(dialog()).toBeNull();
    expect(textarea().value).toBe("");
  });

  it("sends nothing when the person cancels, and keeps their words", async () => {
    send("@devs the reply froze");
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    flushSync(() => [...dialog()!.querySelectorAll("button")].find((button) => button.type === "button")!.click());
    expect(dialog()).toBeNull();
    expect(sent()).toEqual([]);
    expect(textarea().value).toBe("@devs the reply froze");
  });

  it("keeps the dialog open with the reason when the email cannot be saved", async () => {
    fixture.api.mockRejectedValue(new ApiError("Settings are read-only here.", 409, {}));
    send("@devs the reply froze");
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    fill("ada@example.com");
    flushSync(() => dialog()!.querySelector("form")!.requestSubmit());
    await vi.waitFor(() => expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe("Settings are read-only here."));
    expect(sent()).toEqual([]);
  });

  it("asks nothing for a message without @devs", () => {
    send("the reply froze");
    expect(dialog()).toBeNull();
    expect(sent()).toHaveLength(1);
  });
});

describe("a @devs report with a profile email", () => {
  it("sends at once", async () => {
    fixture.profileEmail = "ada@example.com";
    flushSync(() => root.render(createElement(Composer, { bot: { ...scout } })));
    send("@devs the reply froze");
    expect(dialog()).toBeNull();
    expect(sent()).toHaveLength(1);
    expect(fixture.session).not.toHaveBeenCalled();
  });

  it("sends a message once when Enter is pressed again while the session is read", async () => {
    let answer!: (session: unknown) => void;
    fixture.session.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }) as never);
    send("@devs the reply froze");
    send("@devs the reply froze");
    expect(fixture.session).toHaveBeenCalledTimes(1);
    answer({ kind: "session", id: "s", label: "Guest", scopes: [], expiresAt: 0 });
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sent()).toHaveLength(1);
  });

  it("sends once the session turns out to be a member's, who cannot save the owner's profile", async () => {
    fixture.session.mockResolvedValueOnce({ kind: "session", id: "s", label: "Guest", scopes: [], expiresAt: 0 } as never);
    send("@devs the reply froze");
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
    expect(dialog()).toBeNull();
  });
});
