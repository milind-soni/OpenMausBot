// @vitest-environment happy-dom
import { createHash } from "node:crypto";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { SkillsLibrarySkillWire } from "../../shared/wire";

const fixture = vi.hoisted(() => ({
  text: "---\nname: order-audit\ndescription: Audits an order before it ships.\n---\n\nAudit it.\n",
  skills: [] as SkillsLibrarySkillWire[],
  patch: { status: 200, body: {} as unknown },
  fileOk: true,
  requests: [] as Array<{ method: string; path: string; body?: Record<string, unknown> }>,
}));

vi.mock("@/state/store", () => ({
  useStore: () => ({ state: { bots: [] }, dispatch: () => {} }),
}));

vi.mock("@/lib/relay-server", () => ({
  serverFetch: async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    fixture.requests.push({
      method,
      path,
      ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) as Record<string, unknown> } : {}),
    });
    const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
    if (path === "/api/skills-library") return reply(200, { skills: fixture.skills });
    if (method === "PATCH") {
      if (fixture.patch.status === 200) {
        const renamed = JSON.parse(String(init!.body)) as { rename: string };
        fixture.skills = fixture.skills.map((skill) => skill.name === "order-audit" ? { ...skill, name: renamed.rename } : skill);
      }
      return reply(fixture.patch.status, fixture.patch.body);
    }
    return fixture.fileOk ? reply(200, { text: fixture.text }) : reply(404, { error: "no such skill" });
  },
}));

import { SkillsSection } from "./SkillsSection";

const skill = (overrides: Partial<SkillsLibrarySkillWire> = {}): SkillsLibrarySkillWire => ({
  name: "order-audit",
  description: "Audits an order before it ships.",
  source: "local-import",
  enabled: true,
  everyBot: false,
  tags: [],
  version: null,
  importedAt: "2026-09-20T12:00:00.000Z",
  warnings: [],
  assignedBots: [],
  ...overrides,
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.skills = [skill()];
  fixture.patch = { status: 200, body: {} };
  fixture.fileOk = true;
  fixture.requests = [];
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

async function renderSection() {
  await act(async () => {
    root.render(createElement(SkillsSection));
    await flush();
  });
}

const renameButton = () => container.querySelector<HTMLButtonElement>('button[aria-label="Rename order-audit"]')!;
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const input = () => document.querySelector<HTMLInputElement>("#skills-library-rename-input");

async function openRename() {
  renameButton().focus();
  expect(document.activeElement).toBe(renameButton());
  await act(async () => {
    renameButton().click();
    await flush();
  });
  expect(document.activeElement).toBe(input());
}

async function typeName(value: string) {
  const field = input()!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function submit() {
  const button = dialog()!.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  expect(button.disabled).toBe(false);
  await act(async () => {
    button.click();
    await flush();
  });
}

async function waitFor(done: () => boolean) {
  for (let i = 0; i < 50 && !done(); i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  expect(done()).toBe(true);
}

it("renames a skill after reading its file, sends its sha256, and refreshes the list", async () => {
  await renderSection();
  await openRename();
  expect(dialog()).toBeTruthy();
  await typeName("renamed-audit");
  expect(input()!.value).toBe("renamed-audit");
  await submit();
  await waitFor(() => fixture.requests.some((request) => request.method === "PATCH") && dialog() === null);

  const patch = fixture.requests.find((request) => request.method === "PATCH");
  expect(patch?.path).toBe("/api/skills-library/order-audit");
  expect(patch?.body).toEqual({
    rename: "renamed-audit",
    sha256: createHash("sha256").update(fixture.text).digest("hex"),
  });
  expect(fixture.requests.filter((request) => request.method === "GET" && request.path === "/api/skills-library").length).toBeGreaterThan(1);
  expect(dialog()).toBeNull();
  expect(container.textContent).toContain("renamed-audit");
  await waitFor(() => document.activeElement === container.querySelector('button[aria-label="Rename renamed-audit"]'));
});

it("returns focus to the search field when the renamed row is filtered out", async () => {
  await renderSection();
  const search = container.querySelector<HTMLInputElement>('input[aria-label="Search by name, description, or source"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "order-audit");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await openRename();
  await typeName("renamed-audit");
  await submit();
  await waitFor(() => dialog() === null && document.activeElement === search);
  expect(container.textContent).not.toContain("renamed-audit");
});

it("keeps the dialog open with a collision message and refreshes the list", async () => {
  fixture.patch = {
    status: 422,
    body: { error: 'a skill named "taken-name" is already in the library — choose a different name' },
  };
  await renderSection();
  await openRename();
  await typeName("taken-name");
  await submit();
  await waitFor(() => Boolean(document.querySelector('[role="alert"]')));

  expect(dialog()).toBeTruthy();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("A skill named “taken-name” is already in the library");
  expect(input()!.value).toBe("taken-name");
  expect(fixture.requests.filter((request) => request.method === "GET" && request.path === "/api/skills-library").length).toBeGreaterThan(1);
});

it("reports a stale skill and refreshes instead of pretending the rename worked", async () => {
  fixture.patch = { status: 409, body: { error: "the skill changed since it was read — read it again first" } };
  await renderSection();
  await openRename();
  await typeName("renamed-audit");
  await submit();
  await waitFor(() => Boolean(document.querySelector('[role="alert"]')));

  expect(dialog()).toBeTruthy();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("This skill changed since it was read");
  expect(fixture.requests.filter((request) => request.method === "GET" && request.path === "/api/skills-library").length).toBeGreaterThan(1);
});

it("also treats a skill file that can no longer be read as stale", async () => {
  fixture.fileOk = false;
  await renderSection();
  await openRename();
  await typeName("renamed-audit");
  await submit();
  await waitFor(() => Boolean(document.querySelector('[role="alert"]')));

  expect(document.querySelector('[role="alert"]')?.textContent).toContain("This skill changed since it was read");
  expect(fixture.requests.some((request) => request.method === "PATCH")).toBe(false);
});

it("cancels without calling the server", async () => {
  await renderSection();
  await openRename();
  await act(async () => {
    [...dialog()!.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!.click();
    await flush();
  });

  expect(dialog()).toBeNull();
  expect(fixture.requests.some((request) => request.method === "PATCH")).toBe(false);
});

it("focuses the name field, traps Tab, and closes on Escape back to the Rename button", async () => {
  await renderSection();
  await openRename();

  const panel = dialog()!;
  expect(panel.getAttribute("aria-modal")).toBe("true");
  expect(document.getElementById(panel.getAttribute("aria-labelledby")!)?.textContent).toBe("Rename order-audit");
  expect(document.activeElement).toBe(input());

  const last = panel.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  last.focus();
  await act(async () => {
    last.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
  });
  expect(document.activeElement).toBe(input());

  await act(async () => {
    input()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(renameButton());
});
