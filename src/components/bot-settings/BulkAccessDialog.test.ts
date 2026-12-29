// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Bot } from "@/state/store";
import { BulkAccessDialog } from "./BulkAccessDialog";

const fixture = vi.hoisted(() => {
  class ApiError extends Error {
    readonly status: number;
    readonly body?: Record<string, unknown>;
    constructor(message: string, status: number, body?: Record<string, unknown>) {
      super(message);
      this.name = "ApiError";
      this.status = status;
      this.body = body;
    }
  }
  return { api: vi.fn(), dispatch: vi.fn(), ApiError };
});
vi.mock("@/state/api", () => ({ api: fixture.api, ApiError: fixture.ApiError }));
vi.mock("@/state/store-select", () => ({ useStoreDispatch: () => fixture.dispatch }));

const bot = (id: string, name: string, hidden = false, section?: string) => ({ id, name, hidden, section, targetBotIds: [] } as unknown as Bot);
const source = bot("source", "Source");
const first = bot("first", "First");
const second = bot("second", "Second");
const hidden = bot("hidden", "Hidden", true);

let host: HTMLDivElement;
let root: Root;
const button = (label: string) => [...document.body.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === label)!;

beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

describe("BulkAccessDialog", () => {
  it("selects visible target bots, confirms widening once, updates the store and can Undo", async () => {
    fixture.api
      .mockRejectedValueOnce(new fixture.ApiError("This copy gives First more connected-app access. Confirm it once to continue.", 409, {
        code: "confirm_widen", widening: [{ id: "first", name: "First" }],
      }))
      .mockResolvedValueOnce({ bots: [first], changed: 1, undoToken: "undo-1" });
    flushSync(() => root.render(createElement(BulkAccessDialog, { bot: source, bots: [source, first, second, hidden], onClose: vi.fn() })));
    const labels = [...document.body.querySelectorAll("label")].map((label) => label.textContent?.trim());
    expect(labels).toEqual(["First", "Second"]);
    flushSync(() => document.body.querySelector<HTMLInputElement>('label input[type="checkbox"]')!.click());
    flushSync(() => button("Apply to 1 bot").click());
    await vi.waitFor(() => expect(fixture.api).toHaveBeenCalledTimes(1));
    expect(fixture.api).toHaveBeenLastCalledWith("/api/bots/access/bulk-apply", {
      method: "POST",
      body: JSON.stringify({ sourceBotId: "source", targetBotIds: ["first"], confirmWiden: false }),
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("Give more access?"));
    flushSync(() => button("Apply anyway").click());
    await vi.waitFor(() => expect(fixture.dispatch).toHaveBeenCalledWith({ type: "updateBot", botId: "first", patch: expect.objectContaining({ id: "first" }) }));
    expect(fixture.api).toHaveBeenLastCalledWith("/api/bots/access/bulk-apply", {
      method: "POST",
      body: JSON.stringify({ sourceBotId: "source", targetBotIds: ["first"], confirmWiden: true }),
    });
    await vi.waitFor(() => expect(document.body.textContent).toContain("Copied to 1 bot."));
    fixture.api.mockResolvedValueOnce({ bots: [first], restored: 1 });
    flushSync(() => button("Undo").click());
    await vi.waitFor(() => expect(fixture.api).toHaveBeenLastCalledWith("/api/bots/access/bulk-undo", {
      method: "POST",
      body: JSON.stringify({ token: "undo-1" }),
    }));
    expect(fixture.dispatch).toHaveBeenCalledTimes(2);
  });

  it("filters to a department and selects every bot in it at once", async () => {
    const repyFirst = bot("repy-1", "REPY One", false, "REPY");
    const repySecond = bot("repy-2", "REPY Two", false, "REPY");
    const mpr = bot("mpr-1", "MPR One", false, "MPR");
    fixture.api.mockResolvedValueOnce({ bots: [repyFirst, repySecond], changed: 2, undoToken: "undo-dept" });
    flushSync(() => root.render(createElement(BulkAccessDialog, { bot: source, bots: [source, repyFirst, repySecond, mpr], sections: ["REPY", "MPR"], onClose: vi.fn() })));
    const select = document.body.querySelector<HTMLSelectElement>("select[data-select-native]")!;
    select.value = "REPY";
    flushSync(() => select.dispatchEvent(new Event("change", { bubbles: true })));
    expect([...document.body.querySelectorAll('input[type="checkbox"]')].map((input) => input.closest("label")?.textContent?.trim())).toEqual(["REPY One", "REPY Two"]);
    flushSync(() => button("Select all").click());
    flushSync(() => button("Apply to 2 bots").click());
    await vi.waitFor(() => expect(fixture.api).toHaveBeenCalledWith("/api/bots/access/bulk-apply", {
      method: "POST",
      body: JSON.stringify({ sourceBotId: "source", targetBotIds: ["repy-1", "repy-2"], confirmWiden: false }),
    }));
  });

  it("ignores Escape that was already handled or belongs to an IME composition", () => {
    const onClose = vi.fn();
    flushSync(() => root.render(createElement(BulkAccessDialog, {
      bot: source, bots: [source, first, second], onClose,
    })));
    const search = document.body.querySelector<HTMLInputElement>('input[type="search"]')!;
    const handled = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    handled.preventDefault();
    flushSync(() => { search.dispatchEvent(handled); });
    const composing = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, isComposing: true });
    flushSync(() => { search.dispatchEvent(composing); });
    const keyCode229 = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    Object.defineProperty(keyCode229, "keyCode", { value: 229 });
    flushSync(() => { search.dispatchEvent(keyCode229); });
    expect(onClose).not.toHaveBeenCalled();
    flushSync(() => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
