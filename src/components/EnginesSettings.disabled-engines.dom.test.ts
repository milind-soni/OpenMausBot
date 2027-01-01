// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, ConfigStatus, InstanceInfo } from "@/state/store";
import { setLocale, t } from "@/lib/i18n";
import { keyHidden } from "@/components/keys/key-catalog";
import { configStatusFromFrame, type ConfigStatusFrame } from "@/lib/config-status-frame";

const server = vi.hoisted(() => ({
  all: [] as InstanceInfo[],
  disabled: new Set<string>(),
  disabledEnv: new Set<string>(),
  calls: [] as Array<{ method: string; path: string; body?: unknown }>,
}));
const fixture = vi.hoisted(() => ({
  state: { instances: [] as InstanceInfo[], bots: [] as Bot[], config: {} as Record<string, unknown> },
}));

vi.mock("@/state/store", async (original) => {
  const visible = () => server.all.filter((instance) => !server.disabled.has(instance.driverKind));
  const configPayload = () => ({
    ...fixture.state.config,
    disabledEngines: [...new Set([...server.disabled, ...server.disabledEnv])].sort(),
    disabledEnginesEnv: [...server.disabledEnv].sort(),
  });
  const refresh = async () => {
    fixture.state = { ...fixture.state, instances: visible() };
  };
  return {
    ...await original<typeof import("@/state/store")>(),
    useStore: () => ({
      state: fixture.state,
      dispatch: (action: { type: string; instances?: InstanceInfo[]; config?: Record<string, unknown> }) => {
        if (action.type === "instances" && action.instances) fixture.state = { ...fixture.state, instances: action.instances };
        if (action.type === "configStatus" && action.config) fixture.state = { ...fixture.state, config: action.config };
      },
      refreshInstances: refresh,
      refreshModels: async () => {},
    }),
    api: async (path: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      const parsed = init?.body ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      server.calls.push({ method, path, ...(parsed ? { body: parsed } : {}) });
      if (path === "/api/instances/hidden") return { instances: [] };
      if (path === "/api/config" && method === "PATCH" && parsed && Array.isArray(parsed.disabledEngines)) {
        server.disabled = new Set(parsed.disabledEngines as string[]);
        return configPayload();
      }
      return {};
    },
  };
});

const { EnginesSettings } = await import("./EnginesSettings");
const { ClaudeCodeSwitches } = await import("./ClaudeCodeSwitches");
const { useCloudEngineChoices } = await import("./CloudEngineSignIn");

const kimi: InstanceInfo = {
  instanceId: "kimi", driverKind: "kimiAgent", displayName: "Kimi", cliDefault: "kimi",
  snapshot: { state: "available", authenticated: true, version: "kimi 2.5.2" }, models: { default: "kimi-for-coding", options: [] },
  authentication: { method: "device-code", signOut: true },
};
const codex: InstanceInfo = {
  instanceId: "codex", driverKind: "codex", displayName: "Codex", cliDefault: "codex",
  snapshot: { state: "available", authenticated: true }, models: { default: "gpt", options: [] },
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  server.all = [codex, kimi];
  server.disabled = new Set();
  server.disabledEnv = new Set();
  server.calls = [];
  fixture.state = { instances: [...server.all], bots: [], config: { disabledEngines: [], disabledEnginesEnv: [] } };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const renderSimple = async (open = true) => {
  await act(async () => {
    root.render(createElement(EnginesSettings, { simple: true, more: { id: "ai-more", open, onToggle: () => {} } }));
  });
  await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
};

const click = async (target: Element | null | undefined) => {
  expect(target).toBeTruthy();
  await act(async () => { (target as HTMLElement).click(); });
  await renderSimple();
};

describe("Settings → AI: disabling and re-enabling engines", () => {
  it("disables a provider from its card, lists it under Disabled, and re-enables it cleanly", async () => {
    await renderSimple();
    await click(container.querySelector('[data-simple-engine="kimi"] button'));
    await click(container.querySelector('[data-disable-engine="kimiAgent"]'));

    expect(server.calls).toContainEqual({ method: "PATCH", path: "/api/config", body: { disabledEngines: ["kimiAgent"] } });
    expect(container.querySelector('[data-simple-engine="kimi"]')).toBeNull();
    const disabledRow = container.querySelector('[data-disabled-engine="kimiAgent"]');
    expect(disabledRow?.textContent).toContain("Kimi");
    expect(disabledRow?.textContent).toContain(t("settings.ai.disabledStatus"));

    await click(disabledRow?.querySelector('[data-enable-engine="kimiAgent"]'));
    expect(server.calls).toContainEqual({ method: "PATCH", path: "/api/config", body: { disabledEngines: [] } });
    expect(container.querySelector('[data-simple-engine="kimi"]')).toBeTruthy();
    expect(container.querySelector('[data-disabled-engine="kimiAgent"]')).toBeNull();
  });

  it("shows an env-locked disabled engine without an Enable button and hides orphan Claude endpoints", async () => {
    server.disabled = new Set(["claudeAgent"]);
    server.disabledEnv = new Set(["claudeAgent"]);
    fixture.state = {
      instances: [codex],
      bots: [],
      config: { disabledEngines: ["claudeAgent"], disabledEnginesEnv: ["claudeAgent"] },
    };
    await renderSimple();
    const row = container.querySelector('[data-disabled-engine="claudeAgent"]');
    expect(row?.textContent).toContain("Claude");
    expect(row?.textContent).toContain(t("settings.ai.disabledEnvStatus"));
    expect(row?.querySelector('[data-disabled-env-lock="claudeAgent"]')).toBeTruthy();
    expect(row?.querySelector('[data-enable-engine="claudeAgent"]')).toBeNull();
    // Orphan Claude endpoints must not render when Claude is disabled.
    expect(container.textContent).not.toContain(t("claudeEndpoints.title"));
    expect(container.textContent).not.toContain(t("claudeBedrock.title"));
  });

  it("hides disabled engines from key catalog, Claude switches, Cloud sign-in choices and preserves config frames", async () => {
    const cfg = { disabledEngines: ["claudeAgent", "opencodeGo", "openai-compat"], disabledEnginesEnv: ["claudeAgent"] } as unknown as ConfigStatus;
    expect(keyHidden("anthropic", cfg)).toBe(true);
    expect(keyHidden("opencodeGo", cfg)).toBe(true);
    expect(keyHidden("opencodeProviders", cfg)).toBe(true);
    expect(keyHidden("openai", cfg)).toBe(false);
    expect(keyHidden("ollama", cfg)).toBe(true);
    expect(keyHidden("xai", cfg)).toBe(false);
    expect(keyHidden("deepseek", { disabledEngines: ["deepseekAgent"] } as unknown as ConfigStatus)).toBe(false);

    fixture.state = { instances: [codex], bots: [], config: cfg as unknown as Record<string, unknown> };
    await act(async () => { root.render(createElement(ClaudeCodeSwitches)); });
    expect(container.innerHTML).toBe("");

    let observedChoices: string[] = [];
    function CloudProbe() {
      observedChoices = useCloudEngineChoices().choices.map((c) => c.driverKind);
      return null;
    }
    await act(async () => { root.render(createElement(CloudProbe)); });
    expect(observedChoices).not.toContain("claudeAgent");
    expect(observedChoices).toContain("codex");

    const framed = configStatusFromFrame(
      { disabledEngines: ["claudeAgent"], disabledEnginesEnv: ["claudeAgent"] } as unknown as ConfigStatusFrame,
      null,
    );
    expect(framed.disabledEngines).toEqual(["claudeAgent"]);
    expect(framed.disabledEnginesEnv).toEqual(["claudeAgent"]);
  });
});
