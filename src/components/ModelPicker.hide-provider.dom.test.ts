// @vitest-environment happy-dom
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { BotEditorStore, initialState, reducer, type AppState, type Bot, type InstanceInfo } from "@/state/store";

const fixture = vi.hoisted(() => ({ owner: true }));

const server = vi.hoisted(() => ({
  instances: [] as InstanceInfo[],
  hidden: new Set<string>(),
  calls: [] as Array<{ method: string; path: string; body?: unknown }>,
  gates: {} as Record<string, Promise<"ok" | "fail">>,
}));

vi.mock("@/state/store", async (original) => {
  const visible = () => server.instances.filter((instance) => !server.hidden.has(instance.instanceId));
  return {
    ...await original<typeof import("@/state/store")>(),
    api: async (path: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      server.calls.push({ method, path, ...(init?.body ? { body: JSON.parse(init.body) } : {}) });
      if (path === "/api/instances/hidden") {
        return {
          instances: server.instances
            .filter((instance) => server.hidden.has(instance.instanceId))
            .map(({ instanceId, driverKind, displayName }) => ({ instanceId, driverKind, displayName })),
        };
      }
      const patch = /^\/api\/instances\/([\w.-]+)$/.exec(path);
      if (patch && method === "PATCH") {
        const gate = server.gates[patch[1]!];
        if (gate && (await gate) === "fail") throw new Error("Provider refused");
        const body = JSON.parse(init!.body!) as { hidden?: boolean };
        if (body.hidden) server.hidden.add(patch[1]!);
        return { instances: visible() };
      }
      return {};
    },
  };
});
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => true, setAdvancedMode: () => {} }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.owner }));

const { ModelPicker } = await import("./ModelPicker");

const claude: InstanceInfo = {
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", access: "subscription",
  snapshot: { state: "available", authenticated: true },
  models: { default: "sonnet", options: [{ id: "sonnet", label: "Sonnet" }] },
};
const codex: InstanceInfo = {
  instanceId: "codex", driverKind: "codex", displayName: "Codex", access: "subscription",
  snapshot: { state: "available", authenticated: false },
  models: { default: "gpt-5", options: [{ id: "gpt-5", label: "GPT-5" }] },
};
const bot: Bot = {
  id: "scout", threadId: "scout-main", name: "Scout", title: "", description: "", color: "green", notifications: true,
  unread: false, messages: [], modelSelection: { instanceId: "codex", model: "gpt-5" },
};

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function Fixture({ instances, bots = [bot] }: { instances: InstanceInfo[]; bots?: Bot[] }) {
  const [state, setState] = useState<AppState>({ ...initialState, bots, instances, selectedId: bot.id });
  const dispatch = (action: Parameters<typeof reducer>[1]) => {
    setState((previous) => reducer(previous, action));
  };
  return createElement(BotEditorStore, {
    value: { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} },
    children: createElement(ModelPicker, { bot: state.bots[0]! }),
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.owner = true;
  server.hidden.clear();
  server.calls = [];
  server.gates = {};
  server.instances = [claude, codex];
  setLocale("en");
  document.documentElement.dataset.reducedMotion = "true";
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  delete document.documentElement.dataset.reducedMotion;
  vi.unstubAllGlobals();
});

async function openMenu(instances: InstanceInfo[] = server.instances, bots = [bot]) {
  await act(async () => root.render(createElement(Fixture, { instances, bots })));
  await act(async () => host.querySelector<HTMLButtonElement>('[data-tour="model"]')!.click());
  return document.querySelector<HTMLElement>("[data-model-picker-content]")!;
}

describe("hide provider in model picker", () => {
  it("hides the open provider and leaves the picker open", async () => {
    const onClaude = { ...bot, modelSelection: { instanceId: "claude", model: "sonnet" } };
    const menu = await openMenu(server.instances, [onClaude]);
    const codexRail = [...menu.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.title?.startsWith("OpenAI"));
    await act(async () => codexRail!.click());
    expect(menu.querySelector('[data-hide-provider="codex"]')).toBeTruthy();
    await act(async () => menu.querySelector<HTMLButtonElement>('[data-hide-provider="codex"]')!.click());
    expect(server.calls).toContainEqual({ method: "PATCH", path: "/api/instances/codex", body: { hidden: true } });
    await act(async () => {});
    expect(menu.querySelector('[data-hide-provider="codex"]')).toBeFalsy();
    expect(menu.isConnected).toBe(true);
  });

  it("refuses hide while a bot uses the provider", async () => {
    const menu = await openMenu();
    const hide = menu.querySelector<HTMLButtonElement>('[data-hide-provider="codex"]')!;
    expect(hide.disabled).toBe(true);
    expect(hide.title).toContain("1 bot");
  });

  it("omits hide for read-only providers", async () => {
    const onClaude = { ...bot, modelSelection: { instanceId: "claude", model: "sonnet" } };
    const menu = await openMenu([{ ...codex, readOnly: true }, claude], [onClaude]);
    const openaiRail = [...menu.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.title?.startsWith("OpenAI"));
    await act(async () => openaiRail!.click());
    expect(menu.querySelector('[data-hide-provider="codex"]')).toBeFalsy();
  });

  it("omits hide for non-owners", async () => {
    fixture.owner = false;
    const onClaude = { ...bot, modelSelection: { instanceId: "claude", model: "sonnet" } };
    const menu = await openMenu([codex, claude], [onClaude]);
    const openaiRail = [...menu.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.title?.startsWith("OpenAI"));
    await act(async () => openaiRail!.click());
    expect(menu.querySelector('[data-hide-provider="codex"]')).toBeFalsy();
  });

  describe("switching providers while a hide is pending", () => {
    const opencode: InstanceInfo = {
      instanceId: "opencode", driverKind: "opencodeGo", displayName: "OpenCode", access: "custom",
      snapshot: { state: "available", authenticated: true },
      models: { default: "go", options: [{ id: "go", label: "Go" }] },
    };
    const onClaude = { ...bot, modelSelection: { instanceId: "claude", model: "sonnet" } };
    const flush = async () => { await act(async () => {}); await act(async () => {}); };
    const gate = () => {
      let open!: (outcome: "ok" | "fail") => void;
      const promise = new Promise<"ok" | "fail">((resolve) => { open = resolve; });
      return { promise, open };
    };
    const rail = async (menu: HTMLElement, prefix: string) => {
      const button = [...menu.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.title?.startsWith(prefix));
      await act(async () => button!.click());
    };
    const hideButton = (menu: HTMLElement, id: string) => menu.querySelector<HTMLButtonElement>(`[data-hide-provider="${id}"]`)!;

    it("does not carry A's pending state onto B, and keeps A's busy state when returning to A", async () => {
      server.instances = [claude, codex, opencode];
      const menu = await openMenu(server.instances, [onClaude]);
      const pending = gate();
      server.gates.codex = pending.promise;
      await rail(menu, "OpenAI");
      await act(async () => hideButton(menu, "codex").click());
      expect(hideButton(menu, "codex").disabled).toBe(true);

      await rail(menu, "OpenCode");
      expect(hideButton(menu, "opencode").disabled).toBe(false);
      expect(hideButton(menu, "opencode").querySelector(".animate-spin")).toBeNull();

      await rail(menu, "OpenAI");
      expect(hideButton(menu, "codex").disabled).toBe(true);
      await act(async () => hideButton(menu, "codex").click());
      expect(server.calls.filter((call) => call.path === "/api/instances/codex")).toHaveLength(1);

      pending.open("ok");
      await flush();
      expect(menu.querySelector('[data-hide-provider="codex"]')).toBeFalsy();
    });

    it("shows a late hide failure only on the provider that failed", async () => {
      server.instances = [claude, codex, opencode];
      const menu = await openMenu(server.instances, [onClaude]);
      const pending = gate();
      server.gates.codex = pending.promise;
      await rail(menu, "OpenAI");
      await act(async () => hideButton(menu, "codex").click());

      await rail(menu, "OpenCode");
      pending.open("fail");
      await flush();
      expect(menu.textContent).not.toContain("Provider refused");
      expect(hideButton(menu, "opencode").disabled).toBe(false);

      await rail(menu, "OpenAI");
      expect(menu.textContent).toContain("Provider refused");
      expect(hideButton(menu, "codex").disabled).toBe(false);
    });
  });
});
