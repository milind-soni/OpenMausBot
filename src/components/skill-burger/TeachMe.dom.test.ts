// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { DraftView } from "../../../shared/skill-burger/draft-view";

const fixture = vi.hoisted(() => ({ api: vi.fn(), closed: vi.fn() }));
vi.mock("@/state/api", () => ({ api: (...args: unknown[]) => fixture.api(...args) }));

const { TeachMe } = await import("./TeachMe");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;

const draft: DraftView = {
  goal: "Do what I demonstrated in the browser.",
  inputs: [{ name: "to", value: "priya@example.com" }],
  steps: [
    { id: "open", kind: "browser", label: "Open mail.example.com", exact: true, needs: [] },
    { id: "send", kind: "ai", label: "Send the message", exact: false, needs: [] },
  ],
};
const recording = { id: "rec-1", botId: "scout", startedAt: 1, count: 2 };
const skill = { name: "send-the-invoice", summary: "Send the invoice", sha256: "f".repeat(64), savedAt: "2026-11-30T00:00:00.000Z", layers: [], args: [] };

const byText = (text: string) => [...host.querySelectorAll("button")].find((node) => node.textContent?.trim() === text);
const phase = () => host.querySelector<HTMLElement>("[data-teach-me]")?.dataset.teachMe;
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

const render = async () => {
  await act(async () => {
    root.render(createElement(TeachMe, { botId: "scout", threadId: "t1", open: true, onClose: fixture.closed }));
    await settle();
  });
};

beforeEach(() => {
  fixture.api.mockReset();
  fixture.closed.mockReset();
  fixture.api.mockImplementation(async (path: string) => {
    if (path === "/api/skill-burgers/record/start") return { recording: { botId: "scout", threadId: "t1", startedAt: 1 } };
    if (path === "/api/skill-burgers/record/stop") return { recording };
    if (path === "/api/skill-burgers/record/compile") return { draft };
    if (path === "/api/skill-burgers/record/scout/rec-1") return { removed: true };
    if (path === "/api/skill-burgers") return { skill };
    throw new Error(`unexpected ${path}`);
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it("watches while the person shows the steps, then keeps them with one save", async () => {
  await render();
  expect(phase()).toBe("recording");
  expect(fixture.api).toHaveBeenCalledWith("/api/skill-burgers/record/start", { method: "POST", body: JSON.stringify({ botId: "scout", threadId: "t1" }) });

  await act(async () => { byText("Stop")!.click(); await settle(); });
  expect(phase()).toBe("preview");
  expect(host.textContent).toContain("Open mail.example.com");
  expect(host.textContent).toContain("Send the message");
  const field = host.querySelector<HTMLInputElement>('input[maxlength="160"]')!;
  expect(field.value).toBe("");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "Send the invoice to Priya");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });

  await act(async () => { byText("Save skill")!.click(); await settle(); });
  expect(fixture.api).toHaveBeenCalledWith("/api/skill-burgers", {
    method: "POST", body: JSON.stringify({ botId: "scout", recordingId: "rec-1", summary: "Send the invoice to Priya" }),
  });
  expect(phase()).toBe("saved");
  await act(async () => { byText("Done")!.click(); });
  expect(fixture.closed).toHaveBeenCalledTimes(1);
});

it("stops an abandoned demonstration when the panel goes away", async () => {
  await render();
  expect(phase()).toBe("recording");
  await act(async () => { root.unmount(); await settle(); });
  root = createRoot(host);
  expect(fixture.api).toHaveBeenCalledWith("/api/skill-burgers/record/stop", { method: "POST", body: JSON.stringify({ botId: "scout", threadId: "t1", discard: true }) });
});

it("drops a demonstration the person does not want", async () => {
  await render();
  await act(async () => { byText("Discard")!.click(); await settle(); });
  expect(fixture.api).toHaveBeenCalledWith("/api/skill-burgers/record/stop", { method: "POST", body: JSON.stringify({ botId: "scout", threadId: "t1", discard: true }) });
  expect(fixture.closed).toHaveBeenCalledTimes(1);
  expect(phase()).toBeUndefined();
});

it("holds both recording buttons while Discard is in flight", async () => {
  let release: (value: unknown) => void = () => {};
  fixture.api.mockImplementation(async (path: string) => {
    if (path === "/api/skill-burgers/record/start") return { recording: { botId: "scout", threadId: "t1", startedAt: 1 } };
    if (path === "/api/skill-burgers/record/stop") return new Promise((resolve) => { release = resolve; });
    throw new Error(`unexpected ${path}`);
  });
  await render();
  await act(async () => { byText("Discard")!.click(); await settle(); });
  expect(byText("Discard")!.disabled).toBe(true);
  expect(byText("Stop")!.disabled).toBe(true);
  await act(async () => { release({ cancelled: true }); await settle(); });
  expect(fixture.closed).toHaveBeenCalledTimes(1);
});

it("deletes a saved demonstration the person discards at the preview", async () => {
  await render();
  await act(async () => { byText("Stop")!.click(); await settle(); });
  expect(phase()).toBe("preview");
  await act(async () => { byText("Discard")!.click(); await settle(); });
  expect(fixture.api).toHaveBeenCalledWith("/api/skill-burgers/record/scout/rec-1", { method: "DELETE" });
  expect(fixture.closed).toHaveBeenCalledTimes(1);
  expect(phase()).toBeUndefined();
});

it("deletes a saved demonstration left at the preview when the panel goes away", async () => {
  await render();
  await act(async () => { byText("Stop")!.click(); await settle(); });
  expect(phase()).toBe("preview");
  await act(async () => { root.unmount(); await settle(); });
  root = createRoot(host);
  expect(fixture.api).toHaveBeenCalledWith("/api/skill-burgers/record/scout/rec-1", { method: "DELETE" });
});

it("says why it cannot start", async () => {
  fixture.api.mockImplementation(async () => { throw new Error("Open this bot's browser first."); });
  await render();
  expect(phase()).toBe("error");
  expect(host.textContent).toContain("Open this bot's browser first.");
});

it("asks for a summary before saving, and keeps the preview", async () => {
  await render();
  await act(async () => { byText("Stop")!.click(); await settle(); });
  const field = host.querySelector<HTMLInputElement>('input[maxlength="160"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { byText("Save skill")!.click(); await settle(); });
  expect(phase()).toBe("preview");
  expect(host.textContent).toContain("Say in a few words what this skill does.");
  expect(fixture.api).not.toHaveBeenCalledWith("/api/skill-burgers", expect.anything());
});

it("cancels a recording it still owns when Stop fails", async () => {
  let stops = 0;
  fixture.api.mockImplementation(async (path: string) => {
    if (path === "/api/skill-burgers/record/start") return { recording: { botId: "scout", threadId: "t1", startedAt: 1 } };
    if (path === "/api/skill-burgers/record/stop") {
      stops += 1;
      if (stops === 1) throw new Error("The browser stopped answering.");
      return { cancelled: true };
    }
    throw new Error(`unexpected ${path}`);
  });
  await render();
  await act(async () => { byText("Stop")!.click(); await settle(); });
  expect(phase()).toBe("error");
  expect(host.textContent).toContain("The browser stopped answering.");

  await act(async () => { byText("Close")!.click(); await settle(); });
  expect(fixture.api).toHaveBeenCalledWith("/api/skill-burgers/record/stop", { method: "POST", body: JSON.stringify({ botId: "scout", threadId: "t1", discard: true }) });
  expect(fixture.closed).toHaveBeenCalledTimes(1);
});

it("keeps the preview when Discard cannot delete the saved demonstration", async () => {
  let deletes = 0;
  fixture.api.mockImplementation(async (path: string) => {
    if (path === "/api/skill-burgers/record/start") return { recording: { botId: "scout", threadId: "t1", startedAt: 1 } };
    if (path === "/api/skill-burgers/record/stop") return { recording };
    if (path === "/api/skill-burgers/record/compile") return { draft };
    if (path === "/api/skill-burgers/record/scout/rec-1") {
      deletes += 1;
      if (deletes === 1) throw new Error("The recording could not be removed.");
      return { removed: true };
    }
    throw new Error(`unexpected ${path}`);
  });
  await render();
  await act(async () => { byText("Stop")!.click(); await settle(); });
  await act(async () => { byText("Discard")!.click(); await settle(); });
  expect(phase()).toBe("preview");
  expect(host.textContent).toContain("The recording could not be removed.");
  expect(fixture.closed).not.toHaveBeenCalled();

  await act(async () => { byText("Discard")!.click(); await settle(); });
  expect(deletes).toBe(2);
  expect(fixture.closed).toHaveBeenCalledTimes(1);
  expect(phase()).toBeUndefined();
});

it("deletes the demonstration Stop answers with after the panel is gone", async () => {
  let release: (value: unknown) => void = () => {};
  fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === "/api/skill-burgers/record/start") return { recording: { botId: "scout", threadId: "t1", startedAt: 1 } };
    if (path === "/api/skill-burgers/record/stop") {
      if (JSON.parse(String(init?.body ?? "{}")).discard) return { cancelled: true };
      return new Promise((resolve) => { release = resolve; });
    }
    if (path === "/api/skill-burgers/record/scout/rec-1") return { removed: true };
    throw new Error(`unexpected ${path}`);
  });
  await render();
  await act(async () => { byText("Stop")!.click(); await settle(); });
  expect(phase()).toBe("reading");
  await act(async () => { root.unmount(); await settle(); });
  root = createRoot(host);
  await act(async () => { release({ recording }); await settle(); });
  expect(fixture.api).toHaveBeenCalledWith("/api/skill-burgers/record/scout/rec-1", { method: "DELETE" });
  expect(fixture.api).not.toHaveBeenCalledWith("/api/skill-burgers/record/compile", expect.anything());
});
