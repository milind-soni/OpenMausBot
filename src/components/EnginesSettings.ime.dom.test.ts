// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo } from "@/state/store";
import { setLocale, t } from "@/lib/i18n";

const fixture = vi.hoisted(() => ({
  state: { instances: [] as InstanceInfo[], bots: [] as Bot[], config: {} as Record<string, unknown> },
  api: vi.fn(async (path: string) => (path.startsWith("/api/cli-candidates") ? { candidates: [] } : {})),
}));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: fixture.state, dispatch: () => {}, refreshInstances: async () => {}, refreshModels: async () => {} }),
  api: (...args: unknown[]) => fixture.api(...args),
}));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/companion-bridge", () => ({ pageIsThisComputer: () => true }));
import { EnginesSettings } from "./EnginesSettings";

const claude = {
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", cliDefault: "claude", snapshot: { state: "available", authenticated: false },
  install: { command: { darwin: "x", linux: "x", win32: "x" }, signInCommand: "claude /login" }, authentication: { method: "paste-code" },
  models: { default: "sonnet", options: [] },
} as unknown as InstanceInfo;

let container: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  fixture.api.mockReset();
  fixture.api.mockImplementation(async (path: string) => (path.startsWith("/api/cli-candidates") ? { candidates: [] } : {}));
  fixture.state = { instances: [claude], bots: [], config: { cloudHome: true } };
  Element.prototype.scrollIntoView = vi.fn();
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!;
  descriptor.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function openCliInput(): Promise<HTMLInputElement> {
  await act(async () => { root.render(createElement(EnginesSettings)); });
  const details = container.querySelector("details")!;
  await act(async () => { details.open = true; });
  const button = [...details.querySelectorAll("button")].find((one) => one.textContent === t("engines.setCli"))!;
  await act(async () => { button.click(); });
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="${t("engines.customAria", { name: "Claude" })}"]`);
  expect(input).not.toBeNull();
  return input!;
}

describe("Settings → AI custom CLI path IME guard", () => {
  it("ignores Enter while IME composition is active (isComposing or keyCode 229) and saves on plain Enter", async () => {
    const input = await openCliInput();
    await act(async () => { setInputValue(input, "/usr/local/bin/claude"); });

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }));
    });
    expect(fixture.api).not.toHaveBeenCalledWith("/api/cli-test", expect.anything());

    await act(async () => {
      const webkitImeEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true });
      Object.defineProperty(webkitImeEnter, "keyCode", { value: 229 });
      input.dispatchEvent(webkitImeEnter);
    });
    expect(fixture.api).not.toHaveBeenCalledWith("/api/cli-test", expect.anything());

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(fixture.api).toHaveBeenCalledWith("/api/cli-test", expect.anything());
  });
});
