// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppState, InstanceInfo } from "@/state/store";
import { StoreSourceContext, type StoreSource } from "@/state/store-context";
import { StoreRefContext } from "@/state/store-ref-context";

const fixture = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), api: fixture.api }));
vi.mock("@/lib/app-links", () => ({ openExternalLink: async () => {} }));
const { CloudEngineSignIn } = await import("./CloudEngineSignIn");

const engine = (extra: Partial<InstanceInfo>): InstanceInfo => ({
  access: "subscription", snapshot: { state: "available", authenticated: false }, models: { default: "", options: [] }, install: { docsUrl: "https://example.test/guide" }, ...extra,
} as InstanceInfo);
const claude = engine({ instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", authentication: { method: "paste-code" } });
const chatgpt = engine({ instanceId: "codex", driverKind: "codex", displayName: "ChatGPT plan", authentication: { method: "device-code" } });
const missing = engine({ ...chatgpt, snapshot: { state: "unavailable", reason: "`codex` CLI not found" },
  install: { docsUrl: "https://example.test/guide", command: { linux: "npm install -g codex-fixture" }, server: { package: "codex-fixture", standalone: { version: "1", downloadBytes: 90_000_000 } } } });

let root: Root, container: HTMLElement, state: Partial<AppState>;
const dispatch = vi.fn(), refreshInstances = vi.fn(async () => {});
const source: StoreSource = { getState: () => state as AppState, subscribe: () => () => {}, dispatch, refreshInstances, refreshModels: async () => {}, flushBotPatches: async () => null };

/** Every line of words on the page, or in its opened steps. */
const lines = (within: Element | null = container): string[] => [...(within?.childNodes ?? [])].flatMap((node) =>
  node instanceof Element ? lines(node) : [node.textContent?.trim() ?? ""]).filter(Boolean);
const steps = () => lines(container.querySelector("#cloud-sign-in-panel"));
const press = (label: string) => act(async () => [...container.querySelectorAll<HTMLElement>("button")].find((button) => button.textContent!.startsWith(label))!.click());
const open = async (...instances: InstanceInfo[]) => {
  state = { instances, config: { cloudHome: true, team: { id: "team", name: "Acme" }, features: { teamLayout: true } } as unknown as AppState["config"] };
  await act(async () => root.render(createElement(StoreRefContext.Provider, { value: { dispatch, state: () => state as AppState } },
    createElement(StoreSourceContext.Provider, { value: source }, createElement(CloudEngineSignIn)))));
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.setItem("omb-advanced-mode", "0");
  fixture.api.mockReset();
  dispatch.mockClear();
  refreshInstances.mockClear();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("asks for the team's AI by the team's name, with the choices and one way to a key", async () => {
  await open(claude, chatgpt);
  expect(lines()).toEqual([
    "Connect an AI for Acme", "Everyone's bots here will use it.",
    "Claude", "Use your Claude subscription.", "ChatGPT", "Use your ChatGPT plan with Codex.",
    "Use an API key",
  ]);
  await press("Use an API key");
  expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "toggleAppSettings", open: true, section: "connections" });
});

it("leaves out an AI this team has no way to run", async () => {
  await open(claude);
  expect(container.querySelectorAll("[data-cloud-choice]")).toHaveLength(1);
});

it("signs Claude in with nothing but its steps, and checks again when asked", async () => {
  await open(claude, chatgpt);
  await press("Claude");
  expect(steps()).toEqual(["Open Claude sign-in", "Check again"]);
  fixture.api.mockResolvedValueOnce({ auth: { phase: "waiting", flowId: "flow", authorizationUrl: "https://claude.ai/oauth/authorize", expiresAt: null, output: ["Opening browser"] } });
  await press("Open Claude sign-in");
  expect(steps()).toEqual(["Open Claude sign-in", "Cancel", "Paste the code Claude shows", "Finish sign-in", "Check again"]);
  await press("Check again");
  expect(refreshInstances).toHaveBeenCalledOnce();
});

it("sets ChatGPT up with one button, then shows its code without the small print", async () => {
  await open(claude, missing);
  await press("ChatGPT");
  expect(steps()).toEqual(["Set up ChatGPT plan", "Check again"]);
  await open(claude, chatgpt);
  expect(steps()).toEqual(["Connect ChatGPT", "Check again"]);
  fixture.api.mockResolvedValueOnce({ auth: { phase: "waiting", flowId: "flow", authorizationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-12345", expiresAt: null } });
  await press("Connect ChatGPT");
  expect(steps()).toContain("ABCD-12345");
  expect(steps().join(" ")).not.toContain("Only enter a code you requested here");
});
