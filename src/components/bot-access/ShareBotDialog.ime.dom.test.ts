// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const server = vi.hoisted(() => ({ calls: [] as Array<{ path: string; body: unknown }> }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: vi.fn(async (path: string, init?: RequestInit) => {
    server.calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return { bot: {} };
  }),
  useStore: () => ({ state: { config: { team: { id: "team-acme", name: "Acme" } } }, dispatch: vi.fn() }),
}));

const { setTeamPeople } = await import("@/state/team-people");
const { ShareBotDialog } = await import("./ShareBotDialog");

const ADA = { email: "ada@acme.test", name: "Ada", role: "admin" };
const BOB = { email: "bob@acme.test", name: "Bob", role: "member" };
const DAN = { email: "dan@acme.test", name: "Dan", role: "member" };
const EDITABLE_BOT: Bot = {
  id: "payroll",
  threadId: "t-main",
  name: "Payroll",
  title: "",
  description: "",
  notifications: true,
  color: "teal",
  unread: false,
  modelSelection: { instanceId: "claude", model: "claude-opus-5-5" },
  messages: [],
  createdBy: ADA.email,
  yourAccess: "edit",
  access: { everyone: "none", people: { [BOB.email]: "view" } },
};

let host: HTMLDivElement;
let root: Root;

function composingKeyEvent(key: string, opts: { isComposing?: boolean; keyCode?: number } = {}): KeyboardEvent {
  const ev = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    isComposing: opts.isComposing ?? false,
  });
  if (opts.keyCode !== undefined) {
    Object.defineProperty(ev, "keyCode", { value: opts.keyCode });
  }
  return ev;
}

function setInputValue(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

beforeEach(() => {
  server.calls.length = 0;
  setTeamPeople({ people: [{ ...ADA, you: true }, BOB, DAN], me: { ...ADA, you: true }, admin: true, needsYou: [] });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  setTeamPeople(null);
});

describe("ShareBotDialog IME composition guard", () => {
  it("ignores Escape on the dialog during IME composition while still stopping propagation", async () => {
    const onClose = vi.fn();
    const documentKeydown = vi.fn();
    document.addEventListener("keydown", documentKeydown);
    try {
      await act(async () => {
        root.render(createElement(ShareBotDialog, { bot: EDITABLE_BOT, teamName: "Acme", onClose, onChanged: vi.fn() }));
      });
      const dialog = document.querySelector<HTMLElement>("[data-share-bot]")!;

      for (const ev of [
        composingKeyEvent("Escape", { isComposing: true }),
        composingKeyEvent("Escape", { keyCode: 229 }),
      ]) {
        await act(async () => { dialog.dispatchEvent(ev); });
        expect(onClose).not.toHaveBeenCalled();
      }
      expect(documentKeydown).not.toHaveBeenCalled();

      await act(async () => { dialog.dispatchEvent(composingKeyEvent("Escape")); });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener("keydown", documentKeydown);
    }
  });

  it("ignores ArrowDown, Enter, and Escape in the AddPerson combobox during IME composition", async () => {
    const onClose = vi.fn();
    await act(async () => {
      root.render(createElement(ShareBotDialog, { bot: EDITABLE_BOT, teamName: "Acme", onClose, onChanged: vi.fn() }));
    });

    const input = document.querySelector<HTMLInputElement>('[data-share-bot] input[role="combobox"]')!;
    await act(async () => {
      input.focus();
      setInputValue(input, "d");
    });
    expect(document.querySelectorAll("[data-share-suggestion]").length).toBeGreaterThan(0);

    for (const ev of [
      composingKeyEvent("ArrowDown", { isComposing: true }),
      composingKeyEvent("ArrowDown", { keyCode: 229 }),
      composingKeyEvent("Enter", { isComposing: true }),
      composingKeyEvent("Enter", { keyCode: 229 }),
      composingKeyEvent("Escape", { isComposing: true }),
      composingKeyEvent("Escape", { keyCode: 229 }),
    ]) {
      await act(async () => { input.dispatchEvent(ev); });
      expect(ev.defaultPrevented).toBe(false);
    }
    expect(server.calls).toEqual([]);
    expect(onClose).not.toHaveBeenCalled();
    expect(document.querySelectorAll("[data-share-suggestion]").length).toBeGreaterThan(0);

    const submitEvent = composingKeyEvent("Enter");
    await act(async () => { input.dispatchEvent(submitEvent); });
    expect(submitEvent.defaultPrevented).toBe(true);
    expect(server.calls).toHaveLength(1);
  });
});
